import { onRequest } from "firebase-functions/v2/https";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { logger } from "firebase-functions/v2";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import type Stripe from "stripe";
import { STRIPE_EVENTS } from "../services/billing";
import { STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, stripe, syncCustomer, uidForCustomer } from "../services/stripeBilling";

/** Events we act on. Configure the same list on the Stripe webhook endpoint. */
export const HANDLED_EVENTS: readonly string[] = [
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "invoice.paid",
  "invoice.payment_failed",
];

/** The Stripe customer id an event is about, or null. */
export function customerOf(event: Pick<Stripe.Event, "data">): string | null {
  const obj = event.data?.object as { customer?: unknown } | undefined;
  const c = obj?.customer;
  if (typeof c === "string") return c;
  if (c && typeof c === "object" && typeof (c as { id?: unknown }).id === "string") return (c as { id: string }).id;
  return null;
}

/**
 * stripeWebhook: POST endpoint Stripe calls. Verifies the signature against
 * the raw body, then re-syncs the customer's subscriptions from Stripe (state
 * is always re-read, so retries and out-of-order events are safe). Returns 500
 * on processing errors so Stripe retries.
 *
 * URL after deploy: https://us-central1-<project>.cloudfunctions.net/stripeWebhook
 */
export const stripeWebhook = onRequest(
  { region: "us-central1", invoker: "public", secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET], concurrency: 20 },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).send("Method not allowed");
      return;
    }
    const sig = req.get("stripe-signature");
    if (!sig || !req.rawBody) {
      res.status(400).send("Missing signature");
      return;
    }
    let event: Stripe.Event;
    try {
      event = stripe().webhooks.constructEvent(req.rawBody, sig, STRIPE_WEBHOOK_SECRET.value());
    } catch (err) {
      logger.warn("stripeWebhook: bad signature", { message: (err as Error).message });
      res.status(400).send("Bad signature");
      return;
    }
    if (!HANDLED_EVENTS.includes(event.type)) {
      res.status(200).json({ received: true, ignored: true });
      return;
    }
    const db = getFirestore();
    const seenRef = db.collection(STRIPE_EVENTS).doc(event.id);
    try {
      if ((await seenRef.get()).exists) {
        res.status(200).json({ received: true, duplicate: true });
        return;
      }
      const customerId = customerOf(event);
      if (!customerId) {
        res.status(200).json({ received: true, noCustomer: true });
        return;
      }
      const uid = await uidForCustomer(db, customerId);
      if (!uid) {
        logger.warn("stripeWebhook: customer has no TournMate user", { customerId, type: event.type });
        res.status(200).json({ received: true, unknownCustomer: true });
        return;
      }
      const keys = await syncCustomer(db, uid, customerId);
      await seenRef.set({
        type: event.type,
        uid,
        processedAt: FieldValue.serverTimestamp(),
        deleteAt: Timestamp.fromMillis(Date.now() + 30 * 24 * 3600 * 1000),
      });
      logger.info("stripeWebhook: synced", { type: event.type, uid, keys });
      res.status(200).json({ received: true });
    } catch (err) {
      logger.error("stripeWebhook: processing failed", { id: event.id, type: event.type, err });
      res.status(500).send("Processing failed");
    }
  },
);

/**
 * After account deletion, cancels the deleted user's Stripe subscriptions at
 * once (no further charges) and marks the queue doc done.
 */
export const onBillingCleanupQueued = onDocumentCreated(
  { document: "billingCleanup/{uid}", region: "us-central1", secrets: [STRIPE_SECRET_KEY] },
  async (event) => {
    const customerId = event.data?.get("stripeCustomerId");
    if (typeof customerId !== "string" || !customerId) return;
    const client = stripe();
    const subs = await client.subscriptions.list({ customer: customerId, status: "all", limit: 20 });
    let cancelled = 0;
    for (const s of subs.data) {
      if (["canceled", "incomplete_expired"].includes(s.status)) continue;
      await client.subscriptions.cancel(s.id);
      cancelled++;
    }
    await event.data?.ref.update({ cancelled, doneAt: FieldValue.serverTimestamp() });
    logger.info("billing cleanup: subscriptions cancelled", { uid: event.params.uid, cancelled });
  },
);
