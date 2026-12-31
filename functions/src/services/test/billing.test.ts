/*
 * Unit tests for billing config, entitlement keys and gates. No network, no
 * emulator, no Stripe keys.
 *   npm run test:billing
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseBillingConfig, keysForPriceIds, effectiveKeys, canAccessWith, billingLiveFor, isValidKey, planById,
  expandKeys, usageLimitFor,
  SubscriptionSummary,
} from "../billing";
import { summarizeSubscription } from "../stripeBilling";
import { customerOf, HANDLED_EVENTS } from "../../triggers/stripeWebhook";

const RAW = {
  enabled: true,
  pilotUids: ["pilot"],
  webCheckout: { ios: true },
  plans: {
    premium_yearly: { stripePriceId: "price_Y", entitlements: ["premium"], label: "Yearly", interval: "year", sort: 2 },
    premium_monthly: { stripePriceId: "price_M", entitlements: ["premium"], label: "Monthly", interval: "month", sort: 1 },
    tennis_pass: { stripePriceId: "price_T", entitlements: ["sport:tennis"], active: false },
    broken: { stripePriceId: "not-a-price", entitlements: ["premium"] },
    bad_keys: { stripePriceId: "price_B", entitlements: ["Premium!!", "feature:partner_search"] },
  },
  gates: {
    "feature:partner_search": { enabled: true, anyOf: ["premium", "feature:partner_search"] },
    "sport:tennis": { enabled: true },
    "sport:badminton": { enabled: false },
    "NOT VALID": { enabled: true },
  },
};
const now = Date.UTC(2027, 0, 15);
const sub = (over: Partial<SubscriptionSummary>): SubscriptionSummary => ({
  id: "sub_1", status: "active", priceIds: ["price_M"], currentPeriodEnd: now + 86400000, cancelAtPeriodEnd: false, ...over,
});

test("missing or empty config means everything is off and free", () => {
  for (const raw of [null, undefined, {}, { enabled: "yes" }]) {
    const cfg = parseBillingConfig(raw as never);
    assert.equal(cfg.enabled, false);
    assert.deepEqual(cfg.plans, []);
    assert.equal(cfg.webCheckout.ios, false);
    assert.equal(cfg.webCheckout.android, false);
    assert.equal(canAccessWith(cfg, "u1", [], "feature:partner_search"), true);
  }
});

test("plans parse, sort, drop invalid prices and keys", () => {
  const cfg = parseBillingConfig(RAW);
  assert.deepEqual(cfg.plans.map((p) => p.id), ["bad_keys", "tennis_pass", "premium_monthly", "premium_yearly"].sort((a, b) => {
    const order: Record<string, number> = { bad_keys: 0, tennis_pass: 0, premium_monthly: 1, premium_yearly: 2 };
    return order[a] - order[b] || a.localeCompare(b);
  }));
  assert.equal(planById(cfg, "broken"), undefined);
  assert.deepEqual(planById(cfg, "bad_keys")?.entitlements, ["feature:partner_search"]);
  assert.equal(planById(cfg, "tennis_pass")?.active, false);
  assert.equal(cfg.webCheckout.ios, true);
  assert.equal(cfg.webCheckout.android, false);
});

test("gates default anyOf to their own key and skip invalid keys", () => {
  const cfg = parseBillingConfig(RAW);
  assert.deepEqual(cfg.gates["sport:tennis"].anyOf, ["sport:tennis"]);
  assert.equal(cfg.gates["NOT VALID"], undefined);
});

test("monthly and yearly prices grant the same keys", () => {
  const cfg = parseBillingConfig(RAW);
  assert.deepEqual(keysForPriceIds(cfg, ["price_M"]), ["premium"]);
  assert.deepEqual(keysForPriceIds(cfg, ["price_Y"]), ["premium"]);
  assert.deepEqual(keysForPriceIds(cfg, ["price_unknown"]), []);
});

test("only active-ish, unexpired subscriptions count; manual grants always count", () => {
  const cfg = parseBillingConfig(RAW);
  assert.deepEqual(effectiveKeys(cfg, [sub({})], [], now), ["premium"]);
  assert.deepEqual(effectiveKeys(cfg, [sub({ status: "past_due" })], [], now), ["premium"]);
  assert.deepEqual(effectiveKeys(cfg, [sub({ status: "canceled" })], [], now), []);
  assert.deepEqual(effectiveKeys(cfg, [sub({ status: "incomplete" })], [], now), []);
  assert.deepEqual(effectiveKeys(cfg, [sub({ currentPeriodEnd: now - 10 * 86400000 })], [], now), []);
  assert.deepEqual(effectiveKeys(cfg, [], ["sport:tennis", "bad key"], now), ["sport:tennis"]);
});

test("gates: off when billing is off for the user, open with a matching key", () => {
  const off = parseBillingConfig({ ...RAW, enabled: false });
  assert.equal(billingLiveFor(off, "u1"), false);
  assert.equal(billingLiveFor(off, "pilot"), true);
  assert.equal(canAccessWith(off, "u1", [], "feature:partner_search"), true);
  assert.equal(canAccessWith(off, "pilot", [], "feature:partner_search"), false);

  const cfg = parseBillingConfig(RAW);
  assert.equal(canAccessWith(cfg, "u1", [], "feature:partner_search"), false);
  assert.equal(canAccessWith(cfg, "u1", ["premium"], "feature:partner_search"), true);
  assert.equal(canAccessWith(cfg, "u1", ["feature:partner_search"], "feature:partner_search"), true);
  assert.equal(canAccessWith(cfg, "u1", ["premium"], "sport:tennis"), false);
  assert.equal(canAccessWith(cfg, "u1", ["sport:tennis"], "sport:tennis"), true);
  assert.equal(canAccessWith(cfg, "u1", [], "sport:badminton"), true);
  assert.equal(canAccessWith(cfg, "u1", [], "feature:not_configured"), true);
});

test("key format", () => {
  for (const k of ["premium", "feature:partner_search", "sport:tennis", "sport:table-tennis"]) assert.ok(isValidKey(k), k);
  for (const k of ["", "Premium", "a b", "x:y:z", 5]) assert.ok(!isValidKey(k), String(k));
});

test("subscription summary reads period end from items", () => {
  const s = summarizeSubscription({
    id: "sub_9", status: "active", cancel_at_period_end: true,
    items: { data: [{ current_period_end: 1800000000, price: { id: "price_M" } }, { current_period_end: 1700000000, price: { id: "price_X" } }] },
  } as never);
  assert.deepEqual(s, { id: "sub_9", status: "active", priceIds: ["price_M", "price_X"], currentPeriodEnd: 1700000000000, cancelAtPeriodEnd: true });
});

test("webhook helpers", () => {
  assert.equal(customerOf({ data: { object: { customer: "cus_1" } } } as never), "cus_1");
  assert.equal(customerOf({ data: { object: { customer: { id: "cus_2" } } } } as never), "cus_2");
  assert.equal(customerOf({ data: { object: {} } } as never), null);
  assert.ok(HANDLED_EVENTS.includes("checkout.session.completed"));
  assert.ok(HANDLED_EVENTS.includes("customer.subscription.deleted"));
});

const USER_TYPES = {
  enabled: true,
  plans: {
    organizer_pro_monthly: { stripePriceId: "price_O", entitlements: ["plan:organizer_pro"] },
    family_plus_monthly: { stripePriceId: "price_F", entitlements: ["plan:family_plus"] },
    player_plus_monthly: { stripePriceId: "price_P", entitlements: ["plan:player_plus"] },
    premium_all: { stripePriceId: "price_ALL", entitlements: ["premium"] },
  },
  bundles: {
    "plan:organizer_pro": ["feature:recurring_sessions", "feature:tournament_pro"],
    "plan:family_plus": ["feature:family_history"],
    "plan:player_plus": ["feature:partner_search_boost", "feature:stats_history"],
    "premium": ["plan:organizer_pro", "plan:family_plus", "plan:player_plus"],
    "loop_a": ["loop_b"],
    "loop_b": ["loop_a"],
  },
  limits: {
    tournaments_hosted: { enabled: true, period: "month", free: 2, byKey: { "plan:organizer_pro": null } },
    open_play_hosted: { enabled: true, period: "week", free: 3, byKey: { "plan:player_plus": 10 } },
    off_limit: { enabled: false, free: 0 },
    no_free: { enabled: true, byKey: {} },
  },
  gates: {
    "feature:recurring_sessions": { enabled: true },
    "feature:stats_history": { enabled: true },
  },
};

test("user-type bundles expand to their features (nested, cycle-safe)", () => {
  const cfg = parseBillingConfig(USER_TYPES);
  assert.deepEqual(effectiveKeys(cfg, [sub({ priceIds: ["price_O"] })], [], now),
    ["feature:recurring_sessions", "feature:tournament_pro", "plan:organizer_pro"]);
  assert.deepEqual(effectiveKeys(cfg, [sub({ priceIds: ["price_P"] })], [], now),
    ["feature:partner_search_boost", "feature:stats_history", "plan:player_plus"]);
  const all = effectiveKeys(cfg, [sub({ priceIds: ["price_ALL"] })], [], now);
  for (const k of ["premium", "plan:family_plus", "feature:family_history", "feature:tournament_pro", "feature:stats_history"]) {
    assert.ok(all.includes(k), k);
  }
  assert.deepEqual(expandKeys(cfg, ["loop_a"]), ["loop_a", "loop_b"]);
  // An organizer plan opens organizer gates only.
  const org = effectiveKeys(cfg, [sub({ priceIds: ["price_O"] })], [], now);
  assert.equal(canAccessWith(cfg, "u", org, "feature:recurring_sessions"), true);
  assert.equal(canAccessWith(cfg, "u", org, "feature:stats_history"), false);
});

test("usage limits: free quota, bigger or unlimited with a key, off = unlimited", () => {
  const cfg = parseBillingConfig(USER_TYPES);
  const org = effectiveKeys(cfg, [sub({ priceIds: ["price_O"] })], [], now);
  const player = effectiveKeys(cfg, [sub({ priceIds: ["price_P"] })], [], now);
  assert.equal(usageLimitFor(cfg, "u", [], "tournaments_hosted"), 2);
  assert.equal(usageLimitFor(cfg, "u", org, "tournaments_hosted"), null);
  assert.equal(usageLimitFor(cfg, "u", [], "open_play_hosted"), 3);
  assert.equal(usageLimitFor(cfg, "u", player, "open_play_hosted"), 10);
  assert.equal(cfg.limits.open_play_hosted.period, "week");
  assert.equal(usageLimitFor(cfg, "u", [], "off_limit"), null);
  assert.equal(cfg.limits.no_free, undefined);
  assert.equal(usageLimitFor(cfg, "u", [], "unknown"), null);
  const off = parseBillingConfig({ ...USER_TYPES, enabled: false });
  assert.equal(usageLimitFor(off, "u", [], "tournaments_hosted"), null);
});
