import Stripe from "stripe";
import { defineSecret, defineString } from "firebase-functions/params";
import { Firestore, FieldValue } from "firebase-admin/firestore";
import {
  BILLING_CUSTOMERS, BillingConfig, SubscriptionSummary, loadBillingConfig, writeEntitlements,
} from "./billing";

/*
 * Stripe access for billing. Secrets live in Google Secret Manager only:
 *   firebase functions:secrets:set STRIPE_SECRET_KEY --project tournmate-dev
 *   firebase functions:secrets:set STRIPE_WEBHOOK_SECRET --project tournmate-dev
 * Use test-mode keys (sk_test_...) in dev. Never put a key in code or .env files.
 */
export const STRIPE_SECRET_KEY = defineSecret("STRIPE_SECRET_KEY");
export const STRIPE_WEBHOOK_SECRET = defineSecret("STRIPE_WEBHOOK_SECRET");
/** Website the checkout returns to (no trailing slash). Dev: https://tournmate-dev.web.app */
export const BILLING_WEB_BASE_URL = defineString("BILLING_WEB_BASE_URL", { default: "https://www.tournmate.com" });

/** The slice of the Stripe client billing uses (so tests can fake it). */
export type StripeLike = Pick<Stripe, "customers" | "subscriptions" | "checkout" | "billingPortal" | "webhooks">;

let injected: StripeLike | null = null;
let cached: { key: string; client: Stripe } | null = null;

/** Tests only. Pass null to reset. */
export function setStripeForTests(client: StripeLike | null): void {
  injected = client;
}

export function stripe(): StripeLike {
  if (injected) return injected;
  const key = STRIPE_SECRET_KEY.value();
  if (!key) throw new Error("STRIPE_SECRET_KEY is not set");
  if (!cached || cached.key !== key) {
    cached = { key, client: new Stripe(key, { appInfo: { name: "TournMate" }, maxNetworkRetries: 2 }) };
  }
  return cached.client;
}

export function webBase(): string {
  return (BILLING_WEB_BASE_URL.value() || "https://www.tournmate.com").replace(/\/+$/, "");
}

/** The user's Stripe customer id, creating the customer once (idempotent per uid). */
export async function getOrCreateCustomer(db: Firestore, uid: string, email: string | undefined): Promise<string> {
  const ref = db.collection(BILLING_CUSTOMERS).doc(uid);
  const snap = await ref.get();
  const existing = snap.exists ? snap.get("stripeCustomerId") : null;
  if (typeof existing === "string" && existing) return existing;
  const customer = await stripe().customers.create(
    { ...(email ? { email } : {}), metadata: { firebaseUid: uid } },
    { idempotencyKey: `tm-customer-${uid}` },
  );
  // If two requests raced, keep whichever landed first.
  return db.runTransaction(async (tx) => {
    const again = await tx.get(ref);
    const id = again.exists ? again.get("stripeCustomerId") : null;
    if (typeof id === "string" && id) return id;
    tx.set(ref, { stripeCustomerId: customer.id, createdAt: FieldValue.serverTimestamp() });
    return customer.id;
  });
}

export async function customerIdFor(db: Firestore, uid: string): Promise<string | null> {
  const snap = await db.collection(BILLING_CUSTOMERS).doc(uid).get();
  const id = snap.exists ? snap.get("stripeCustomerId") : null;
  return typeof id === "string" && id ? id : null;
}

/** Reduces a Stripe subscription to what we store. Period end lives on the items in current API versions. */
export function summarizeSubscription(sub: Stripe.Subscription): SubscriptionSummary {
  const items = sub.items?.data ?? [];
  const ends = items.map((i) => i.current_period_end).filter((n): n is number => typeof n === "number");
  return {
    id: sub.id,
    status: sub.status,
    priceIds: items.map((i) => i.price?.id).filter((x): x is string => typeof x === "string"),
    currentPeriodEnd: ends.length ? Math.min(...ends) * 1000 : null,
    cancelAtPeriodEnd: sub.cancel_at_period_end === true,
  };
}

/**
 * Re-reads every subscription of the customer from Stripe and rewrites the
 * user's entitlements. Always reads current state, so duplicate or
 * out-of-order webhooks are harmless.
 */
export async function syncCustomer(db: Firestore, uid: string, customerId: string, cfg?: BillingConfig): Promise<string[]> {
  const config = cfg ?? await loadBillingConfig(db);
  const list = await stripe().subscriptions.list({ customer: customerId, status: "all", limit: 20 });
  const subs = list.data
    .filter((s) => s.status !== "incomplete_expired")
    .map(summarizeSubscription);
  return writeEntitlements(db, uid, subs, config, customerId);
}

/** Firebase uid for a Stripe customer: our reverse map first, then the customer's metadata. */
export async function uidForCustomer(db: Firestore, customerId: string): Promise<string | null> {
  const q = await db.collection(BILLING_CUSTOMERS).where("stripeCustomerId", "==", customerId).limit(1).get();
  if (!q.empty) return q.docs[0].id;
  const c = await stripe().customers.retrieve(customerId);
  if ((c as Stripe.DeletedCustomer).deleted) return null;
  const uid = (c as Stripe.Customer).metadata?.firebaseUid;
  return typeof uid === "string" && uid ? uid : null;
}
