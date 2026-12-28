import { DocumentData, Firestore, Timestamp } from "firebase-admin/firestore";
import { fail } from "../callables/errors";
import { normalizeInviteCode } from "./privateSessions";

/*
 * My Family slice 4: coach notes by link (slice4-coach-notes-spec.md).
 *
 *   coachLinks/{code}                         server only: kidId, parentUid, sport,
 *     label?, coachName?, notesSent, createdAt, expiresAt, revokedAt?
 *   familyMembers/{kidId}/coachNotes/{id}     parent read only: text, coachName,
 *     sport, linkCode, status "pending" | "shown", createdAt, reviewedAt?
 *
 * A coach opens https://www.tournmate.com/coach/{code} signed out and sends
 * up to MAX_NOTES notes in LINK_DAYS days. Notes stay hidden until the
 * parent shows them. Nobody but the parent ever reads a note.
 */

export const COACH_LINKS = "coachLinks";
export const COACH_NOTES = "coachNotes";
export const LINK_DAYS = 7;
export const LINK_TTL_MS = LINK_DAYS * 24 * 3600_000;
/** Link docs stay this long past expiresAt (Firestore TTL policy on `deleteAt`). */
export const LINK_KEEP_MS = 30 * 24 * 3600_000;
export const MAX_NOTES = 5;
export const MAX_ACTIVE_LINKS = 3;
export const LINKS_PER_DAY = 10;
export const NOTE_MAX = 500;
export const COACH_NAME_MIN = 2;
export const COACH_NAME_MAX = 40;
export const LABEL_MAX = 40;
/** Minimum gap between two notes on one link. */
export const NOTE_GAP_MS = 30_000;
/** listCoachLinks shows links that ended at most this long ago. */
export const LIST_LOOKBACK_MS = 30 * 24 * 3600_000;
export const WEB_BASE = "https://www.tournmate.com/coach/";

const COACH_NAME_PATTERN = /^[\p{L}][\p{L} .'\u2019-]*$/u;

export type LinkState = "active" | "expired" | "full" | "stopped";

export function coachLinkUrl(code: string): string {
  return WEB_BASE + code;
}

/** A bare code or a /coach/ link (any case, spaces, dashes), else null. */
export function normalizeCoachCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > 300) return null;
  const link = s.match(/coach\/([^/?#\s]+)/i);
  return normalizeInviteCode(link ? link[1] : s);
}

export function linkState(d: DocumentData, now = Date.now()): LinkState {
  if (d.revokedAt) return "stopped";
  const exp = d.expiresAt instanceof Timestamp ? d.expiresAt.toMillis() : 0;
  if (exp <= now) return "expired";
  if ((d.notesSent ?? 0) >= MAX_NOTES) return "full";
  return "active";
}

/** The reason a coach can't use this link right now, or null. */
export function failForState(state: LinkState): never | void {
  if (state === "stopped") fail("failed-precondition", "COACH_LINK_STOPPED", "This link was turned off by the parent.");
  if (state === "expired") fail("failed-precondition", "COACH_LINK_EXPIRED", "This link has expired. Ask the parent for a new one.");
  if (state === "full") fail("failed-precondition", "COACH_LINK_FULL", "This link has already been used for 5 notes.");
}

export function cleanCoachName(raw: unknown): string {
  if (typeof raw !== "string") fail("invalid-argument", "INVALID_NAME", "Add your name.");
  const s = raw.trim().replace(/\s+/g, " ");
  if (s.length < COACH_NAME_MIN) fail("invalid-argument", "INVALID_NAME", "Add your name.");
  if (s.length > COACH_NAME_MAX) fail("invalid-argument", "INVALID_NAME", `Keep your name to ${COACH_NAME_MAX} characters.`);
  if (!COACH_NAME_PATTERN.test(s)) fail("invalid-argument", "INVALID_NAME", "Use letters only for your name.");
  return s;
}

export function sameCoachName(a: string, b: string): boolean {
  const k = (s: string) => s.toLowerCase().replace(/[\s.]/g, "");
  return k(a) === k(b);
}

export function cleanNoteText(raw: unknown): string {
  if (typeof raw !== "string") fail("invalid-argument", "INVALID_ARGUMENT", "Write a note.");
  const s = raw.trim().replace(/\n{3,}/g, "\n\n");
  if (!s) fail("invalid-argument", "INVALID_ARGUMENT", "Write a note.");
  if (s.length > NOTE_MAX) fail("invalid-argument", "INVALID_ARGUMENT", `Keep the note to ${NOTE_MAX} characters.`);
  return s;
}

export function cleanLabel(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") fail("invalid-argument", "INVALID_ARGUMENT", "Unknown label.");
  const s = raw.trim().replace(/\s+/g, " ");
  if (!s) return null;
  if (s.length > LABEL_MAX) fail("invalid-argument", "INVALID_ARGUMENT", `Keep the label to ${LABEL_MAX} characters.`);
  return s;
}

/** Deletes a kid's coach notes and every coach link made for them. */
export async function deleteCoachDataFor(db: Firestore, kidId: string): Promise<void> {
  const notes = await db.collection("familyMembers").doc(kidId).collection(COACH_NOTES).get();
  const links = await db.collection(COACH_LINKS).where("kidId", "==", kidId).get();
  const refs = [...notes.docs, ...links.docs].map((d) => d.ref);
  for (let i = 0; i < refs.length; i += 400) {
    const batch = db.batch();
    for (const r of refs.slice(i, i + 400)) batch.delete(r);
    await batch.commit();
  }
}
