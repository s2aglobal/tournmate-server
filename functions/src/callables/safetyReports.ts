import { onCall } from "firebase-functions/v2/https";
import { DocumentData, FieldValue, Timestamp, getFirestore } from "firebase-admin/firestore";
import { fail } from "./errors";
import { CALLABLE_OPTS, dataOf, optionalString, requirePlayer, requireString, requireUid } from "./shared";
import { isJuniorGroup } from "./registrations";
import { FAMILY_MEMBERS } from "../services/family";
import { locateSession } from "../services/openPlay";
import {
  SAFETY_DAILY_LIMIT, SAFETY_KEEP_MS, SAFETY_NOTE_MAX, SAFETY_REASONS, SAFETY_REPORTS, SAFETY_TARGETS, SafetyReason,
  SafetyTarget, sessionInvolvesKids,
} from "../services/safetyReports";
import { AgeGroup } from "../types";
import { isPartnerTarget, maybePauseCard, partnerReportTarget } from "../services/partnerReports";

/*
 * reportSafetyConcern({ targetType: "session" | "tournament" | partner targets (services/partnerReports.ts), targetId, reason, note?, platform?, appVersion? })
 *   -> { status: "reported" | "already_reported" }
 *
 * Any signed-in player (no family flag needed: reports are always welcome).
 * reason: unsafe_play | inappropriate_contact | bullying | wrong_age_group | other (note required for other).
 * Private sessions: only the host, attendees, waitlist, invitees or a parent of a kid in it;
 * anyone else gets NOT_FOUND (no existence leak). Same reporter + target + reason within
 * 24 h returns already_reported without a second email. Max 5 reports per day.
 */

const DAY_MS = 24 * 3600_000;
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export const reportSafetyConcern = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const targetType = d.targetType;
  if (typeof targetType !== "string" || !SAFETY_TARGETS.includes(targetType as SafetyTarget)) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Choose what you're reporting.");
  }
  const targetId = requireString(d, "targetId", 128);
  if (!/^[A-Za-z0-9_-]+$/.test(targetId)) fail("not-found", "NOT_FOUND", "We couldn't find that event.");
  const reason = d.reason;
  if (typeof reason !== "string" || !SAFETY_REASONS.includes(reason as SafetyReason)) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Choose what happened.");
  }
  const note = (optionalString(d, "note", SAFETY_NOTE_MAX) ?? "").trim();
  if (reason === "other" && note.length < 5) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Tell us a little about what happened.");
  }
  const platform = d.platform === "ios" || d.platform === "android" ? d.platform : null;
  const appVersion = optionalString(d, "appVersion", 40)?.trim() || null;

  const db = getFirestore();
  const me = await requirePlayer(db, uid);
  const myKidIds = new Set(
    (await db.collection(FAMILY_MEMBERS).where("managedByUid", "==", uid).get()).docs.map((k) => k.id.toLowerCase()));

  let doc: DocumentData;
  let storedId: string;
  let isPrivate = false;
  let involvesKids: boolean;
  let hostUid: string | null;
  let people: string[];
  if (targetType === "session") {
    const loc = await locateSession(db, targetId);
    const snap = await loc.ref.get();
    if (!snap.exists) fail("not-found", "NOT_FOUND", "We couldn't find that session.");
    doc = snap.data()!;
    storedId = snap.id;
    isPrivate = loc.isPrivate;
    involvesKids = sessionInvolvesKids(doc);
    hostUid = typeof doc.hostId === "string" ? doc.hostId : null;
    people = [...ids(doc.attendeeIds), ...ids(doc.waitlistIds)];
    if (isPrivate) {
      const mine = [me.id, me.docId].filter(Boolean) as string[];
      const allowed = hostUid === uid
        || ids(doc.invitedUids).includes(uid)
        || [...people, ...ids(doc.invitedPlayerIds)].some((p) => mine.some((m) => same(p, m)) || myKidIds.has(p.toLowerCase()));
      if (!allowed) fail("not-found", "NOT_FOUND", "We couldn't find that session.");
    }
  } else if (isPartnerTarget(targetType)) {
    const t = await partnerReportTarget(db, uid, targetType, targetId);
    doc = { title: t.title };
    storedId = t.id;
    involvesKids = t.involvesKids;
    hostUid = t.otherUid;
    people = t.kidIds;
  } else {
    let snap = await db.collection("tournaments").doc(targetId).get();
    if (!snap.exists && targetId !== targetId.toUpperCase()) snap = await db.collection("tournaments").doc(targetId.toUpperCase()).get();
    if (!snap.exists && targetId !== targetId.toLowerCase()) snap = await db.collection("tournaments").doc(targetId.toLowerCase()).get();
    if (!snap.exists) fail("not-found", "NOT_FOUND", "We couldn't find that tournament.");
    doc = snap.data()!;
    storedId = snap.id;
    involvesKids = isJuniorGroup((doc.ageGroupRaw || "open") as AgeGroup);
    hostUid = typeof doc.createdBy === "string" ? doc.createdBy : null;
    const regs = await db.collection("registrations").where("tournamentId", "==", storedId).get();
    people = regs.docs.flatMap((r) => [r.get("playerId"), r.get("partnerId")]).filter((x): x is string => typeof x === "string");
  }
  const kidIdsThere = await juniorIdsAmong(db, people);
  const kidCount = kidIdsThere.length;
  if (kidCount > 0) involvesKids = true;
  const reporterHasKidThere = kidIdsThere.some((k) => myKidIds.has(k.toLowerCase()));

  const since = Timestamp.fromMillis(Date.now() - DAY_MS);
  const recent = await db.collection(SAFETY_REPORTS).where("reporterUid", "==", uid).where("createdAt", ">=", since).get();
  if (recent.docs.some((r) => r.get("targetId") === storedId && r.get("reason") === reason)) {
    return { status: "already_reported" as const };
  }
  if (recent.size >= SAFETY_DAILY_LIMIT) {
    fail("resource-exhausted", "RATE_LIMITED", "You've sent a lot of reports today. If someone is in danger, contact local emergency services.");
  }

  const now = Timestamp.now();
  await db.collection(SAFETY_REPORTS).add({
    reporterUid: uid,
    reporterPlayerId: me.id,
    reporterName: typeof me.data.name === "string" ? me.data.name : null,
    reporterHasKidThere,
    targetType,
    targetId: storedId,
    targetTitle: typeof doc.title === "string" ? doc.title.slice(0, 120) : null,
    isPrivate,
    hostUid,
    involvesKids,
    kidCount,
    reason,
    note: note || null,
    appPlatform: platform,
    appVersion,
    createdAt: FieldValue.serverTimestamp(),
    deleteAt: Timestamp.fromMillis(now.toMillis() + SAFETY_KEEP_MS),
  });
  if (targetType === "partner_card") await maybePauseCard(db, storedId);
  return { status: "reported" as const };
});

/** Which of these player ids are junior stubs (kids). */
async function juniorIdsAmong(db: FirebaseFirestore.Firestore, playerIds: string[]): Promise<string[]> {
  const unique = [...new Set(playerIds.filter(Boolean))].slice(0, 200);
  if (unique.length === 0) return [];
  const refs = unique.map((id) => db.collection("players").doc(id));
  const snaps = await db.getAll(...refs);
  return snaps.filter((s) => s.exists && s.get("playerKind") === "junior").map((s) => s.id);
}
