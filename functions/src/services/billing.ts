import { Firestore, FieldValue, Timestamp, Transaction } from "firebase-admin/firestore";

/*
 * Monetization core: plans, entitlements and paywall gates.
 *
 * Nothing here charges anyone or hides any feature on its own. Everything is
 * driven by the `config/billing` doc (Firebase console), and every switch is
 * OFF when the doc or a field is missing:
 *
 *   config/billing {
 *     enabled: false,                 // master switch: checkout + every gate
 *     pilotUids: ["uid1"],            // these users see billing even when enabled is false
 *     webCheckout: { ios: false, android: false },  // show "Get Premium on tournmate.com" in the apps
 *     plans: {                        // add/change prices here, no code change
 *       premium_monthly: { stripePriceId: "price_...", entitlements: ["premium"],
 *                          label: "Premium", interval: "month", active: true, sort: 1 },
 *       premium_yearly:  { stripePriceId: "price_...", entitlements: ["premium"],
 *                          label: "Premium (yearly)", interval: "year", active: true, sort: 2 },
 *     },
 *     bundles: {                      // a key that stands for several keys (per user type)
 *       "plan:organizer_pro": ["feature:recurring_sessions", "feature:tournament_pro"],
 *       "plan:family_plus":   ["feature:family_history"],
 *       "plan:player_plus":   ["feature:partner_search_boost", "feature:stats_history"],
 *       "premium":            ["plan:organizer_pro", "plan:family_plus", "plan:player_plus"],
 *     },
 *     limits: {                       // usage limits for free users; all off
 *       "tournaments_hosted": { enabled: false, period: "month", free: 2,
 *                               byKey: { "plan:organizer_pro": null } },  // null = unlimited
 *     },
 *     gates: {                        // what is paywalled; all off until you flip `enabled`
 *       "feature:partner_search": { enabled: false, anyOf: ["premium", "feature:partner_search"] },
 *       "sport:tennis":           { enabled: false, anyOf: ["premium", "sport:tennis"] },
 *     },
 *   }
 *
 * Entitlement keys are plain strings: "premium", "plan:<id>", "feature:<id>", "sport:<id>".
 * A plan (Stripe price) grants a list of keys; bundles expand a key into more
 * keys (nested bundles allowed, cycles ignored); a gate lists the keys that
 * open it; a limit gives free users a quota and entitled users a bigger or
 * no quota. Counting usage is up to each feature (see `usageLimitFor`).
 *
 * Per user (server-written, owner-readable):
 *   entitlements/{uid} { keys, subscriptions[], grantedKeys[], source, updatedAt }
 *     - `subscriptions` mirrors the user's Stripe subscriptions (price + status)
 *     - `grantedKeys` are manual comps you can add in the console (e.g. a club partner)
 *     - `keys` is what the apps read; the server recomputes from price ids + live config
 * Server-only:
 *   billingCustomers/{uid} { stripeCustomerId }
 *   stripeEvents/{eventId}  processed webhook ids (TTL on `deleteAt`)
 *   billingCleanup/{uid}    queued Stripe cancellation after account deletion
 */

export const BILLING_CONFIG_DOC = "billing";
export const ENTITLEMENTS = "entitlements";
export const BILLING_CUSTOMERS = "billingCustomers";
export const STRIPE_EVENTS = "stripeEvents";
export const BILLING_CLEANUP = "billingCleanup";

/** Subscription statuses that still grant access. past_due keeps access while Stripe retries the card. */
export const ACTIVE_STATUSES: readonly string[] = ["active", "trialing", "past_due"];

const KEY_PATTERN = /^[a-z0-9_]+(:[a-z0-9_\-]+)?$/;

export interface Plan {
  id: string;
  stripePriceId: string;
  entitlements: string[];
  label: string;
  interval: string | null;
  active: boolean;
  sort: number;
}

export interface Gate {
  enabled: boolean;
  anyOf: string[];
}

export interface UsageLimit {
  enabled: boolean;
  /** "day" | "week" | "month" | "year" | "lifetime" — the window a feature counts usage over. */
  period: string;
  /** Allowance with no matching key. null = unlimited. */
  free: number | null;
  /** Allowance per entitlement key. null = unlimited. The most generous matching value wins. */
  byKey: Record<string, number | null>;
}

export interface BillingConfig {
  enabled: boolean;
  pilotUids: string[];
  webCheckout: { ios: boolean; android: boolean };
  plans: Plan[];
  bundles: Record<string, string[]>;
  limits: Record<string, UsageLimit>;
  gates: Record<string, Gate>;
}

const LIMIT_PERIODS = ["day", "week", "month", "year", "lifetime"];
const LIMIT_ID = /^[a-z0-9_]{1,60}$/;

function allowance(v: unknown): number | null | undefined {
  if (v === null) return null;
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.floor(v);
  return undefined;
}

export interface SubscriptionSummary {
  id: string;
  status: string;
  priceIds: string[];
  currentPeriodEnd: number | null; // epoch ms
  cancelAtPeriodEnd: boolean;
}

export function isValidKey(key: unknown): key is string {
  return typeof key === "string" && key.length <= 80 && KEY_PATTERN.test(key);
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** Parses `config/billing` defensively. Missing or malformed = everything off. */
export function parseBillingConfig(raw: Record<string, unknown> | undefined | null): BillingConfig {
  const d = raw ?? {};
  const wc = (d.webCheckout ?? {}) as Record<string, unknown>;
  const plansRaw = (d.plans && typeof d.plans === "object" && !Array.isArray(d.plans)) ? d.plans as Record<string, unknown> : {};
  const plans: Plan[] = [];
  for (const [id, v] of Object.entries(plansRaw)) {
    if (!v || typeof v !== "object") continue;
    const p = v as Record<string, unknown>;
    if (typeof p.stripePriceId !== "string" || !p.stripePriceId.startsWith("price_")) continue;
    plans.push({
      id,
      stripePriceId: p.stripePriceId,
      entitlements: strings(p.entitlements).filter(isValidKey),
      label: typeof p.label === "string" ? p.label : id,
      interval: typeof p.interval === "string" ? p.interval : null,
      active: p.active !== false,
      sort: typeof p.sort === "number" ? p.sort : 0,
    });
  }
  plans.sort((a, b) => a.sort - b.sort || a.id.localeCompare(b.id));
  const gatesRaw = (d.gates && typeof d.gates === "object" && !Array.isArray(d.gates)) ? d.gates as Record<string, unknown> : {};
  const gates: Record<string, Gate> = {};
  for (const [key, v] of Object.entries(gatesRaw)) {
    if (!isValidKey(key) || !v || typeof v !== "object") continue;
    const g = v as Record<string, unknown>;
    const anyOf = strings(g.anyOf).filter(isValidKey);
    gates[key] = { enabled: g.enabled === true, anyOf: anyOf.length ? anyOf : [key] };
  }
  const bundlesRaw = (d.bundles && typeof d.bundles === "object" && !Array.isArray(d.bundles)) ? d.bundles as Record<string, unknown> : {};
  const bundles: Record<string, string[]> = {};
  for (const [key, v] of Object.entries(bundlesRaw)) {
    if (!isValidKey(key)) continue;
    bundles[key] = strings(v).filter(isValidKey);
  }
  const limitsRaw = (d.limits && typeof d.limits === "object" && !Array.isArray(d.limits)) ? d.limits as Record<string, unknown> : {};
  const limits: Record<string, UsageLimit> = {};
  for (const [id, v] of Object.entries(limitsRaw)) {
    if (!LIMIT_ID.test(id) || !v || typeof v !== "object") continue;
    const l = v as Record<string, unknown>;
    const free = allowance(l.free);
    if (free === undefined) continue; // a limit needs an explicit free allowance
    const byKey: Record<string, number | null> = {};
    const byKeyRaw = (l.byKey && typeof l.byKey === "object") ? l.byKey as Record<string, unknown> : {};
    for (const [k, a] of Object.entries(byKeyRaw)) {
      const n = allowance(a);
      if (isValidKey(k) && n !== undefined) byKey[k] = n;
    }
    limits[id] = {
      enabled: l.enabled === true,
      period: typeof l.period === "string" && LIMIT_PERIODS.includes(l.period) ? l.period : "month",
      free,
      byKey,
    };
  }
  return {
    enabled: d.enabled === true,
    pilotUids: strings(d.pilotUids),
    webCheckout: { ios: wc.ios === true, android: wc.android === true },
    plans,
    bundles,
    limits,
    gates,
  };
}

export async function loadBillingConfig(db: Firestore, tx?: Transaction): Promise<BillingConfig> {
  const ref = db.collection("config").doc(BILLING_CONFIG_DOC);
  const snap = tx ? await tx.get(ref) : await ref.get();
  return parseBillingConfig(snap.exists ? snap.data() : null);
}

/** Billing (checkout, paywalls) applies to this user: master switch on, or a pilot user. */
export function billingLiveFor(cfg: BillingConfig, uid: string | null): boolean {
  return cfg.enabled || (!!uid && cfg.pilotUids.includes(uid));
}

export function planById(cfg: BillingConfig, planId: string): Plan | undefined {
  return cfg.plans.find((p) => p.id === planId);
}

/** Adds every key the bundles imply (nested bundles allowed; cycles are ignored). */
export function expandKeys(cfg: BillingConfig, keys: string[]): string[] {
  const out = new Set<string>();
  const stack = [...keys];
  while (stack.length) {
    const k = stack.pop()!;
    if (out.has(k)) continue;
    out.add(k);
    for (const child of cfg.bundles[k] ?? []) if (!out.has(child)) stack.push(child);
  }
  return [...out].sort();
}

/**
 * How many uses of `limitId` the user gets per its period: a number, or null
 * for unlimited. Unlimited when billing isn't live for them, the limit is
 * missing or off. Otherwise the most generous of `free` and any `byKey` entry
 * the user holds. The feature counts usage itself and compares, e.g.:
 *   const max = usageLimitFor(cfg, uid, keys, "tournaments_hosted");
 *   if (max !== null && hostedThisMonth >= max) fail(...ENTITLEMENT_REQUIRED...)
 */
export function usageLimitFor(cfg: BillingConfig, uid: string | null, userKeys: string[], limitId: string): number | null {
  if (!billingLiveFor(cfg, uid)) return null;
  const limit = cfg.limits[limitId];
  if (!limit || !limit.enabled) return null;
  let best: number | null = limit.free;
  for (const [key, n] of Object.entries(limit.byKey)) {
    if (!userKeys.includes(key)) continue;
    if (n === null) return null;
    if (best !== null && n > best) best = n;
  }
  return best;
}

/** Server-authoritative usage allowance for a user (see usageLimitFor). */
export async function usageLimit(db: Firestore, uid: string, limitId: string): Promise<number | null> {
  const cfg = await loadBillingConfig(db);
  if (!billingLiveFor(cfg, uid) || !cfg.limits[limitId]?.enabled) return null;
  return usageLimitFor(cfg, uid, await entitlementKeysFor(db, uid, cfg), limitId);
}

/** Keys granted by the given price ids under the current plan mapping. */
export function keysForPriceIds(cfg: BillingConfig, priceIds: string[]): string[] {
  const out = new Set<string>();
  for (const plan of cfg.plans) {
    if (priceIds.includes(plan.stripePriceId)) plan.entitlements.forEach((k) => out.add(k));
  }
  return [...out].sort();
}

/** Keys from subscriptions that still grant access, plus manual grants. */
export function effectiveKeys(cfg: BillingConfig, subs: SubscriptionSummary[], grantedKeys: string[] = [], now = Date.now()): string[] {
  const priceIds: string[] = [];
  for (const s of subs) {
    if (!ACTIVE_STATUSES.includes(s.status)) continue;
    // Belt and braces: a period that ended more than 3 days ago doesn't count even if a webhook was missed.
    if (s.currentPeriodEnd !== null && s.currentPeriodEnd + 3 * 24 * 3600 * 1000 < now) continue;
    priceIds.push(...s.priceIds);
  }
  return expandKeys(cfg, [...keysForPriceIds(cfg, priceIds), ...grantedKeys.filter(isValidKey)]);
}

/**
 * May a user with `userKeys` use what `key` guards? True when billing isn't
 * live for them, the gate is missing or off, or they hold any key the gate lists.
 */
export function canAccessWith(cfg: BillingConfig, uid: string | null, userKeys: string[], key: string): boolean {
  if (!billingLiveFor(cfg, uid)) return true;
  const gate = cfg.gates[key];
  if (!gate || !gate.enabled) return true;
  return gate.anyOf.some((k) => userKeys.includes(k));
}

/** Server-authoritative keys for a user (recomputed from stored subscriptions + live config). */
export async function entitlementKeysFor(db: Firestore, uid: string, cfg?: BillingConfig): Promise<string[]> {
  const config = cfg ?? await loadBillingConfig(db);
  const snap = await db.collection(ENTITLEMENTS).doc(uid).get();
  if (!snap.exists) return [];
  const subs = (snap.get("subscriptions") ?? []) as SubscriptionSummary[];
  return effectiveKeys(config, Array.isArray(subs) ? subs : [], strings(snap.get("grantedKeys")));
}

/** Does the user hold `key` (bought or granted)? Ignores whether any gate is on. */
export async function hasEntitlement(db: Firestore, uid: string, key: string): Promise<boolean> {
  return (await entitlementKeysFor(db, uid)).includes(key);
}

/**
 * Use this in callables before a paywalled action: true when the user may
 * proceed (gate off, billing off, or entitled).
 *   if (!(await canAccess(db, uid, "feature:partner_search"))) fail(...ENTITLEMENT_REQUIRED...)
 */
export async function canAccess(db: Firestore, uid: string, key: string): Promise<boolean> {
  const cfg = await loadBillingConfig(db);
  if (!billingLiveFor(cfg, uid)) return true;
  const gate = cfg.gates[key];
  if (!gate || !gate.enabled) return true;
  return canAccessWith(cfg, uid, await entitlementKeysFor(db, uid, cfg), key);
}

/** Writes the user's subscription mirror and the keys the apps read. Keeps `grantedKeys`. */
export async function writeEntitlements(
  db: Firestore, uid: string, subs: SubscriptionSummary[], cfg: BillingConfig, customerId: string | null,
): Promise<string[]> {
  const ref = db.collection(ENTITLEMENTS).doc(uid);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const granted = snap.exists ? strings(snap.get("grantedKeys")) : [];
    const keys = effectiveKeys(cfg, subs, granted);
    const active = subs.find((s) => ACTIVE_STATUSES.includes(s.status));
    tx.set(ref, {
      keys,
      grantedKeys: granted,
      subscriptions: subs,
      status: active?.status ?? (subs[0]?.status ?? "none"),
      currentPeriodEnd: active?.currentPeriodEnd ? Timestamp.fromMillis(active.currentPeriodEnd) : null,
      cancelAtPeriodEnd: active?.cancelAtPeriodEnd ?? false,
      hasStripeCustomer: !!customerId,
      source: "stripe",
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    return keys;
  });
}

/**
 * Account deletion: removes the user's billing docs and queues the Stripe
 * cancellation (done by `onBillingCleanupQueued`, which holds the Stripe
 * secret, so deleteAccount itself never needs it). Returns docs removed.
 */
export async function deleteBillingDataForUser(db: Firestore, uid: string): Promise<number> {
  let removed = 0;
  const custRef = db.collection(BILLING_CUSTOMERS).doc(uid);
  const cust = await custRef.get();
  const customerId = cust.exists ? cust.get("stripeCustomerId") : null;
  if (typeof customerId === "string" && customerId) {
    await db.collection(BILLING_CLEANUP).doc(uid).set({
      stripeCustomerId: customerId,
      createdAt: FieldValue.serverTimestamp(),
      deleteAt: Timestamp.fromMillis(Date.now() + 30 * 24 * 3600 * 1000),
    });
  }
  for (const ref of [custRef, db.collection(ENTITLEMENTS).doc(uid)]) {
    if ((await ref.get()).exists) {
      await ref.delete();
      removed++;
    }
  }
  return removed;
}
