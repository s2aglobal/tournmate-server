import { onCall } from "firebase-functions/v2/https";
import { logger } from "firebase-functions/v2";
import { DocumentData, FieldValue, Firestore, Timestamp, getFirestore } from "firebase-admin/firestore";
import { fail } from "./errors";
import { CALLABLE_OPTS, dataOf, requireString, requireUid } from "./shared";
import { FAMILY_MEMBERS, familyEnabled, requireFamilyEnabled, requireOwnKid } from "../services/family";
import { canonicalPlayerId } from "../services/identity";
import {
  BAD_CODES_LIMIT, BAD_CODES_WINDOW_MS, INVITE_CALLS_LIMIT, INVITE_CALLS_WINDOW_MS, countRate, newInviteCode, overRate,
  rateSubject,
} from "../services/privateSessions";
import {
  COACH_LINKS, COACH_NOTES, LINKS_PER_DAY, LINK_KEEP_MS, LINK_TTL_MS, LIST_LOOKBACK_MS, MAX_ACTIVE_LINKS, MAX_NOTES,
  NOTE_GAP_MS, cleanCoachName, cleanLabel, cleanNoteText, coachLinkUrl, failForState, linkState, normalizeCoachCode,
  sameCoachName,
} from "../services/coachNotes";
import { ratingTextProblem, textModerator } from "../services/ratingText";
import { notifyPlayer } from "../services/notifyPlayer";
import { PlayerDoc } from "../types";

/*
 * Coach notes by link (slice4-coach-notes-spec.md). Parent callables need
 * the family flag for the caller; the coach's signed-out calls need it for
 * the link's parent.
 *
 *   createCoachLink({ kidId, sport, label? }) -> { code, url, expiresAt }
 *   listCoachLinks({ kidId }) -> { links }
 *   stopCoachLink({ code }) -> { ok }
 *   previewCoachLink({ code }) -> { kidName, sport, coachName, notesLeft, expiresAt }   signed out OK
 *   sendCoachNote({ code, coachName, text }) -> { notesLeft }                          signed out OK
 *   reviewCoachNote({ kidId, noteId, action: "show" | "delete" }) -> { ok }
 */

const DAY_MS = 24 * 3600_000;
const RATE_MESSAGE = "Too many tries. Wait a few minutes and try again.";
const INVALID_MESSAGE = "This link doesn't work. Check it with the parent who sent it.";
const REJECTED_MESSAGE = "Please remove links, emails, phone numbers or bad words from the note.";

const ms = (v: unknown) => (v instanceof Timestamp ? v.toMillis() : null);

function linkResponse(code: string, d: DocumentData): Record<string, unknown> {
  return {
    code,
    url: coachLinkUrl(code),
    sport: d.sport,
    label: d.label ?? null,
    coachName: d.coachName ?? null,
    notesSent: d.notesSent ?? 0,
    maxNotes: MAX_NOTES,
    createdAt: ms(d.createdAt),
    expiresAt: ms(d.expiresAt),
    state: linkState(d),
  };
}

/** The link for a coach's code, rate-limited like invite codes. Fails COACH_LINK_INVALID when unknown. */
async function resolveLink(db: Firestore, raw: unknown, subject: string): Promise<{ code: string; data: DocumentData }> {
  if (await overRate(db, subject, "badCoachCode", BAD_CODES_LIMIT, BAD_CODES_WINDOW_MS)) {
    fail("resource-exhausted", "RATE_LIMITED", RATE_MESSAGE);
  }
  await countRate(db, subject, "coachCalls", INVITE_CALLS_LIMIT, INVITE_CALLS_WINDOW_MS, RATE_MESSAGE);
  const code = normalizeCoachCode(raw);
  const snap = code ? await db.collection(COACH_LINKS).doc(code).get() : null;
  if (!code || !snap || !snap.exists) {
    await countRate(db, subject, "badCoachCode", BAD_CODES_LIMIT + 1, BAD_CODES_WINDOW_MS, RATE_MESSAGE);
    fail("not-found", "COACH_LINK_INVALID", INVALID_MESSAGE);
  }
  const data = snap.data()!;
  if (!(await familyEnabled(db, data.parentUid as string))) fail("not-found", "COACH_LINK_INVALID", INVALID_MESSAGE);
  return { code, data };
}

/** The kid's public stub when the link's parent still manages the kid, else COACH_LINK_INVALID. */
async function linkKid(db: Firestore, d: DocumentData): Promise<PlayerDoc & { id: string }> {
  const kidId = d.kidId as string;
  const [fam, stub] = await Promise.all([
    db.collection(FAMILY_MEMBERS).doc(kidId).get(),
    db.collection("players").doc(kidId).get(),
  ]);
  if (!fam.exists || fam.get("managedByUid") !== d.parentUid || !stub.exists) {
    fail("not-found", "COACH_LINK_INVALID", INVALID_MESSAGE);
  }
  return { ...(stub.data() as PlayerDoc), id: kidId };
}

export const createCoachLink = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const db = getFirestore();
  await requireFamilyEnabled(db, uid);
  const kid = await requireOwnKid(db, uid, requireString(d, "kidId", 64));
  const sport = requireString(d, "sport", 40);
  if (!(kid.data.sports ?? []).includes(sport)) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Pick one of the kid's sports.");
  }
  const label = cleanLabel(d.label);

  const links = await db.collection(COACH_LINKS).where("kidId", "==", kid.id).get();
  const active = links.docs.filter((l) => l.get("parentUid") === uid && linkState(l.data()) === "active").length;
  if (active >= MAX_ACTIVE_LINKS) {
    fail("resource-exhausted", "COACH_LINK_LIMIT", `You can have ${MAX_ACTIVE_LINKS} open coach links per kid. Stop one first.`);
  }
  await countRate(db, uid, "coachLinks", LINKS_PER_DAY, DAY_MS, "You've made a lot of coach links today. Try again tomorrow.");

  const now = Date.now();
  const expiresAt = Timestamp.fromMillis(now + LINK_TTL_MS);
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = newInviteCode();
    const ref = db.collection(COACH_LINKS).doc(code);
    try {
      await ref.create({
        kidId: kid.id, parentUid: uid, sport, ...(label ? { label } : {}), notesSent: 0,
        createdAt: Timestamp.fromMillis(now), expiresAt, deleteAt: Timestamp.fromMillis(now + LINK_TTL_MS + LINK_KEEP_MS),
      });
      return { code, url: coachLinkUrl(code), expiresAt: expiresAt.toMillis() };
    } catch (e) {
      if ((e as { code?: number }).code !== 6) throw e; // 6 = ALREADY_EXISTS: try another code
    }
  }
  fail("internal", "INVALID_ARGUMENT", "Couldn't make a link. Try again.");
});

export const listCoachLinks = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const kid = await requireOwnKid(db, uid, requireString(dataOf(req), "kidId", 64));
  const since = Date.now() - LIST_LOOKBACK_MS;
  const snap = await db.collection(COACH_LINKS).where("kidId", "==", kid.id).get();
  const links = snap.docs
    .filter((l) => l.get("parentUid") === uid && (ms(l.get("expiresAt")) ?? 0) >= since)
    .map((l) => linkResponse(l.id, l.data()))
    .sort((a, b) => (b.createdAt as number) - (a.createdAt as number));
  return { links };
});

export const stopCoachLink = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const code = normalizeCoachCode(dataOf(req).code);
  const ref = code ? db.collection(COACH_LINKS).doc(code) : null;
  const snap = ref ? await ref.get() : null;
  // Someone else's link and an unknown code look the same.
  if (!ref || !snap?.exists || snap.get("parentUid") !== uid) fail("not-found", "COACH_LINK_INVALID", INVALID_MESSAGE);
  if (!snap.get("revokedAt")) await ref.update({ revokedAt: Timestamp.now() });
  return { ok: true };
});

export const previewCoachLink = onCall(CALLABLE_OPTS, async (req) => {
  const db = getFirestore();
  const subject = rateSubject(req.auth?.uid ?? null, req.rawRequest?.ip);
  const { data } = await resolveLink(db, dataOf(req).code, subject);
  failForState(linkState(data));
  const kid = await linkKid(db, data);
  return {
    kidName: kid.name,
    sport: data.sport,
    coachName: data.coachName ?? null,
    notesLeft: MAX_NOTES - (data.notesSent ?? 0),
    expiresAt: ms(data.expiresAt),
  };
});

export const sendCoachNote = onCall(CALLABLE_OPTS, async (req) => {
  const db = getFirestore();
  const d = dataOf(req);
  const subject = rateSubject(req.auth?.uid ?? null, req.rawRequest?.ip);
  const { code } = await resolveLink(db, d.code, subject);
  const coachName = cleanCoachName(d.coachName);
  const text = cleanNoteText(d.text);

  let verdict: "pass" | "reject";
  try {
    verdict = await textModerator()(text);
  } catch (e) {
    logger.error("coach note text check failed", e);
    fail("unavailable", "RATING_CHECK_FAILED", "We couldn't check your note. Try again in a moment.");
  }
  if (verdict === "reject") {
    const textReason = ratingTextProblem(text);
    fail("invalid-argument", "NOTE_TEXT_REJECTED", REJECTED_MESSAGE, textReason ? { textReason } : undefined);
  }

  const linkRef = db.collection(COACH_LINKS).doc(code);
  const out = await db.runTransaction(async (tx) => {
    const snap = await tx.get(linkRef);
    if (!snap.exists) fail("not-found", "COACH_LINK_INVALID", INVALID_MESSAGE);
    const link = snap.data()!;
    failForState(linkState(link));
    const fam = await tx.get(db.collection(FAMILY_MEMBERS).doc(link.kidId as string));
    if (!fam.exists || fam.get("managedByUid") !== link.parentUid) fail("not-found", "COACH_LINK_INVALID", INVALID_MESSAGE);
    if (link.coachName && !sameCoachName(link.coachName as string, coachName)) {
      fail("failed-precondition", "COACH_NAME_LOCKED", `This link belongs to ${link.coachName}.`);
    }
    const last = ms(link.lastNoteAt);
    if (last !== null && Date.now() - last < NOTE_GAP_MS) {
      fail("resource-exhausted", "RATE_LIMITED", "Wait a moment before sending another note.");
    }
    const now = Timestamp.now();
    const noteRef = fam.ref.collection(COACH_NOTES).doc();
    const name = (link.coachName as string | undefined) ?? coachName;
    tx.set(noteRef, { text, coachName: name, sport: link.sport, linkCode: code, status: "pending", createdAt: now });
    const sent = (link.notesSent ?? 0) + 1;
    tx.update(linkRef, { notesSent: sent, lastNoteAt: now, ...(link.coachName ? {} : { coachName }) });
    return { kidId: link.kidId as string, name, notesLeft: MAX_NOTES - sent, sport: typeof link.sport === "string" ? link.sport : "" };
  });

  const stub = await db.collection("players").doc(out.kidId).get();
  if (stub.exists) {
    const first = String(stub.get("name") ?? "").split(" ")[0] || "your kid";
    await notifyPlayer(db, stub.data() as PlayerDoc, {
      type: "coach_note", title: `${out.name} sent a note`, body: `Review it before it shows on ${first}'s page.`,
      // The apps open the kid's progress page on this sport (they fall back to the kid's first sport).
      ...(out.sport ? { data: { sport: out.sport } } : {}),
    }, out.kidId);
  }
  return { notesLeft: out.notesLeft };
});

export const reviewCoachNote = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const db = getFirestore();
  // No flag check: a parent can always hide what's on their kid's page.
  const kid = await requireOwnKid(db, uid, requireString(d, "kidId", 64));
  const noteId = requireString(d, "noteId", 64);
  const action = d.action;
  if (action !== "show" && action !== "delete") fail("invalid-argument", "INVALID_ARGUMENT", "Unknown action.");
  const ref = db.collection(FAMILY_MEMBERS).doc(canonicalPlayerId(kid.id)).collection(COACH_NOTES).doc(noteId);
  const snap = await ref.get();
  if (!snap.exists) fail("not-found", "NOT_FOUND", "That note is gone.");
  if (action === "delete") await ref.delete();
  else if (snap.get("status") !== "shown") await ref.update({ status: "shown", reviewedAt: FieldValue.serverTimestamp() });
  return { ok: true };
});
