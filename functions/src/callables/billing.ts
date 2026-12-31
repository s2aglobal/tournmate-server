import { onCall } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { logger } from "firebase-functions/v2";
import { CALLABLE_OPTS, dataOf, requirePlayer, requireString, requireUid } from "./shared";
import { fail } from "./errors";
import { ACTIVE_STATUSES, ENTITLEMENTS, billingLiveFor, loadBillingConfig, planById, SubscriptionSummary } from "../services/billing";
import {
  STRIPE_SECRET_KEY, customerIdFor, getOrCreateCustomer, stripe, syncCustomer, webBase,
} from "../services/stripeBilling";
import { countRate } from "../services/privateSessions";

const BILLING_OPTS = { ...CALLABLE_OPTS, secrets: [STRIPE_SECRET_KEY] };
const DISABLED_MESSAGE = "Premium isn't available yet.";
const HOUR_MS = 60 * 60 * 1000;

/**
 * createCheckoutSession({ planId }) -> { url }
 * Starts a Stripe Checkout (subscription) for a plan listed in
 * `config/billing.plans`. The price comes from config, never from the app.
 * The app/website opens `url` in a browser; Stripe sends the user back to
 * tournmate.com/premium/success. Access is granted by the webhook.
 */
export const createCheckoutSession = onCall(BILLING_OPTS, async (req) => {
  const uid = requireUid(req);
  const planId = requireString(dataOf(req), "planId", 60);
  const db = getFirestore();
  const cfg = await loadBillingConfig(db);
  if (!billingLiveFor(cfg, uid)) fail("failed-precondition", "BILLING_DISABLED", DISABLED_MESSAGE);
  const plan = planById(cfg, planId);
  if (!plan || !plan.active) fail("not-found", "PLAN_NOT_FOUND", "That plan isn't available.");
  await requirePlayer(db, uid);
  await countRate(db, uid, "billingCheckout", 10, HOUR_MS, "Too many tries. Please wait a bit and try again.");

  const ent = await db.collection(ENTITLEMENTS).doc(uid).get();
  const subs = (ent.exists ? ent.get("subscriptions") : []) as SubscriptionSummary[] | undefined;
  if (Array.isArray(subs) && subs.some((s) => ACTIVE_STATUSES.includes(s.status))) {
    fail("already-exists", "ALREADY_SUBSCRIBED", "You already have a subscription. Use Manage subscription to change it.");
  }

  let email: string | undefined;
  try {
    email = (await getAuth().getUser(uid)).email ?? undefined;
  } catch {
    email = undefined;
  }
  const customer = await getOrCreateCustomer(db, uid, email);
  const base = webBase();
  const session = await stripe().checkout.sessions.create({
    mode: "subscription",
    customer,
    client_reference_id: uid,
    line_items: [{ price: plan.stripePriceId, quantity: 1 }],
    allow_promotion_codes: true,
    subscription_data: { metadata: { firebaseUid: uid, planId: plan.id } },
    metadata: { firebaseUid: uid, planId: plan.id },
    success_url: `${base}/premium/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${base}/premium/canceled`,
  });
  if (!session.url) fail("internal", "INVALID_ARGUMENT", "Couldn't start checkout. Please try again.");
  logger.info("billing: checkout started", { uid, planId: plan.id });
  return { url: session.url };
});

/**
 * createBillingPortalSession({}) -> { url }
 * Stripe's hosted page to change plan, update the card or cancel.
 */
export const createBillingPortalSession = onCall(BILLING_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const customer = await customerIdFor(db, uid);
  if (!customer) fail("failed-precondition", "NO_SUBSCRIPTION", "You don't have a subscription yet.");
  await countRate(db, uid, "billingPortal", 20, HOUR_MS, "Too many tries. Please wait a bit and try again.");
  const session = await stripe().billingPortal.sessions.create({ customer, return_url: `${webBase()}/premium` });
  return { url: session.url };
});

/**
 * syncMyEntitlements({}) -> { keys }
 * Re-reads the caller's subscriptions from Stripe. The success page calls it
 * so access shows at once even if the webhook is a few seconds behind; also
 * useful after you change the plan mapping in config/billing.
 */
export const syncMyEntitlements = onCall(BILLING_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const customer = await customerIdFor(db, uid);
  if (!customer) return { keys: [] as string[] };
  await countRate(db, uid, "billingSync", 30, HOUR_MS, "Too many tries. Please wait a bit and try again.");
  const keys = await syncCustomer(db, uid, customer);
  return { keys };
});
