import { FieldValue, Firestore } from "firebase-admin/firestore";
import { fail } from "../callables/errors";
import { FAMILY_MEMBERS } from "./family";
import {
  KID_PARTNER_REQUESTS, PARTNER_CARDS, PARTNER_CHATS, PARTNER_POSTS, PARTNER_REQUESTS, kidPartnersEnabled,
} from "./partners";
import { SAFETY_REPORTS } from "./safetyReports";

/*
 * reportSafetyConcern for partner search targets (kid spec §4, adult spec §10).
 * The reporter must be able to see the thing they report, else NOT_FOUND
 * (no existence leak). Two reports from different parents put a kid card
 * into "review" (hidden from search) until the team looks at it.
 */

export const PARTNER_TARGETS = ["partner_post", "partner_request", "partner_card", "kid_partner_request", "partner_chat"] as const;
export const CARD_REVIEW_REPORTS = 2;

export function isPartnerTarget(t: string): boolean {
  return (PARTNER_TARGETS as readonly string[]).includes(t);
}

export interface PartnerTarget { id: string; title: string; involvesKids: boolean; otherUid: string | null; kidIds: string[] }

export async function partnerReportTarget(db: Firestore, uid: string, type: string, id: string): Promise<PartnerTarget> {
  const notFound = (): never => fail("not-found", "NOT_FOUND", "We couldn't find that.");
  if (type === "partner_post") {
    const s = await db.collection(PARTNER_POSTS).doc(id).get();
    if (!s.exists || s.get("isJunior") === true) notFound();
    return { id: s.id, title: `${s.get("divisionLabel")} · ${s.get("sport")}`, involvesKids: false, otherUid: s.get("ownerUid"), kidIds: [] };
  }
  if (type === "partner_request" || type === "kid_partner_request") {
    const s = await db.collection(type === "partner_request" ? PARTNER_REQUESTS : KID_PARTNER_REQUESTS).doc(id).get();
    if (!s.exists || (s.get("fromUid") !== uid && s.get("toUid") !== uid)) notFound();
    const other = s.get("fromUid") === uid ? s.get("toUid") : s.get("fromUid");
    const kids = type === "kid_partner_request" ? [s.get("fromKidId"), s.get("toKidId")].filter(Boolean) : [];
    return { id: s.id, title: String(s.get("eventLabel") ?? s.get("divisionLabel") ?? "Partner request"), involvesKids: kids.length > 0, otherUid: other, kidIds: kids };
  }
  if (type === "partner_chat") {
    const s = await db.collection(PARTNER_CHATS).doc(id).get();
    const members = (s.get("memberUids") as string[] | undefined) ?? [];
    if (!s.exists || !members.includes(uid)) notFound();
    const kids = (s.get("kidIds") as string[] | undefined) ?? [];
    return { id: s.id, title: String(s.get("title") ?? "Partner chat"), involvesKids: s.get("kind") === "kid", otherUid: members.find((m) => m !== uid) ?? null, kidIds: kids };
  }
  // partner_card: only parents who can see cards (kid partners on) and not their own kid.
  if (!(await kidPartnersEnabled(db, uid))) notFound();
  const s = await db.collection(PARTNER_CARDS).doc(id.toUpperCase()).get();
  if (!s.exists || s.get("ownerUid") === uid) notFound();
  return { id: s.id, title: String(s.get("displayName") ?? "Kid card"), involvesKids: true, otherUid: s.get("ownerUid"), kidIds: [s.id] };
}

/** After a partner_card report: two different reporters → card status "review" (hidden, toggles refused). */
export async function maybePauseCard(db: Firestore, kidId: string): Promise<boolean> {
  const reports = await db.collection(SAFETY_REPORTS).where("targetType", "==", "partner_card").where("targetId", "==", kidId).limit(50).get();
  const reporters = new Set(reports.docs.map((r) => r.get("reporterUid")).filter(Boolean));
  if (reporters.size < CARD_REVIEW_REPORTS) return false;
  const ref = db.collection(PARTNER_CARDS).doc(kidId);
  const snap = await ref.get();
  if (!snap.exists || snap.get("status") === "review") return false;
  await ref.update({ status: "review", reviewSince: FieldValue.serverTimestamp(), reportCount: reporters.size });
  return true;
}

/** Whether `uid` manages one of these kids (for reporterHasKidThere). */
export async function managesAny(db: Firestore, uid: string, kidIds: string[]): Promise<boolean> {
  for (const k of kidIds) {
    const s = await db.collection(FAMILY_MEMBERS).doc(String(k).toUpperCase()).get();
    if (s.get("managedByUid") === uid) return true;
  }
  return false;
}
