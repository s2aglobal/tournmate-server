import { randomUUID } from "crypto";
import { DocumentData, Firestore, Timestamp, Transaction } from "firebase-admin/firestore";
import { fail } from "../callables/errors";
import { PlayerRef, canonicalPlayerId, playerById, playerForUid, sameId } from "./identity";
import { dobFor } from "./playerPrivate";
import { deleteProgressFor, validTimeZone } from "./familyProgress";

/*
 * My Family (tournmate-docs/designs/family/family-design.md §8, adjusted by
 * family-spec-review.md). A parent account manages kids who never sign in.
 *
 * Data:
 *   players/{kidId}         public stub: name "Maya R.", avatarId, elo 1200,
 *                           eloRatings {}, streak 0, playerKind "junior",
 *                           email "", phone "", genderRaw (optional), createdAt.
 *                           No firebaseUid, DOB, photo or parent link, so
 *                           sign-in, playerForUid and contact lookup never match it.
 *   familyMembers/{kidId}   private: managedByUid, managedByPlayerId, nickname,
 *                           lastInitial, birthYear, sports, level, genderRaw?,
 *                           avatarId, pinned, consentAt, consentVersion,
 *                           createdAt, updatedAt. Readable by the parent only.
 *
 * Everything is written by the family callables. Gated by
 * `config/app.family === true`, or the caller's uid in `config/app.familyPilotUids`.
 */

export const FAMILY_MEMBERS = "familyMembers";
export const JUNIOR_KIND = "junior";
export const MAX_KIDS = 6;
export const KID_MIN_AGE = 4;
export const KID_MAX_AGE = 17;
export const ADULT_AGE = 18;
export const NICKNAME_MAX = 20;
export const ADD_KID_PER_DAY = 20;
export const CONSENT_VERSION = 1;
export const KID_LEVELS = ["starting", "learning", "matches"] as const;
export type KidLevel = (typeof KID_LEVELS)[number];
export const DISABLED_MESSAGE = "Family profiles aren't available yet.";

/** Letters (any script), spaces, hyphens and apostrophes. No digits or @, so no contact details in names. */
const NAME_PATTERN = /^[\p{L}][\p{L} '\u2019-]*$/u;

export interface FamilyMemberDoc {
  managedByUid: string;
  managedByPlayerId: string;
  nickname: string;
  lastInitial: string;
  birthYear: number;
  sports: string[];
  level: KidLevel;
  genderRaw?: string;
  avatarId: string;
  pinned: boolean;
  consentAt: Timestamp;
  consentVersion: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** `config/app.family === true`, or `uid` in `config/app.familyPilotUids`. */
export async function familyEnabled(db: Firestore, uid: string | null, tx?: Transaction): Promise<boolean> {
  const ref = db.collection("config").doc("app");
  const snap = tx ? await tx.get(ref) : await ref.get();
  if (!snap.exists) return false;
  if (snap.get("family") === true) return true;
  const pilot = snap.get("familyPilotUids");
  return !!uid && Array.isArray(pilot) && pilot.includes(uid);
}

export async function requireFamilyEnabled(db: Firestore, uid: string, tx?: Transaction): Promise<void> {
  if (!(await familyEnabled(db, uid, tx))) fail("failed-precondition", "FAMILY_DISABLED", DISABLED_MESSAGE);
}

export function isJunior(player: DocumentData | null | undefined): boolean {
  return player?.playerKind === JUNIOR_KIND;
}

/** Age this year: the age a kid reaches during `year` (junior divisions go by birth year). */
export function ageThisYear(birthYear: number, year = new Date().getUTCFullYear()): number {
  return year - birthYear;
}

/**
 * The current calendar year in the caller's IANA `timeZone` (the apps send
 * it), so the server and the apps agree on "this year" around New Year.
 * Missing or unknown time zone → UTC.
 */
export function yearIn(timeZone: unknown, now = new Date()): number {
  if (!validTimeZone(timeZone)) return now.getUTCFullYear();
  const y = Number(new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric" }).format(now));
  return Number.isInteger(y) ? y : now.getUTCFullYear();
}

/** Whole years between `birth` and `on`. */
export function ageOn(birth: Date, on = new Date()): number {
  let age = on.getUTCFullYear() - birth.getUTCFullYear();
  const beforeBirthday = on.getUTCMonth() < birth.getUTCMonth() ||
    (on.getUTCMonth() === birth.getUTCMonth() && on.getUTCDate() < birth.getUTCDate());
  if (beforeBirthday) age--;
  return age;
}

/** The caller must have a DOB showing 18+ (ADULT_REQUIRED otherwise). */
export async function requireAdult(
  db: Firestore, me: PlayerRef, tx?: Transaction,
  message = "Family profiles are for parents and guardians aged 18 or over. Add your date of birth in your profile.",
): Promise<void> {
  const dob = await dobFor(db, me, tx);
  if (!dob || ageOn(dob.toDate()) < ADULT_AGE) {
    fail("failed-precondition", "ADULT_REQUIRED", message);
  }
}

export function cleanName(raw: unknown, key: string, maxLen: number): string {
  if (typeof raw !== "string") fail("invalid-argument", "INVALID_NAME", `Add a ${key}.`);
  const s = raw.trim().replace(/\s+/g, " ");
  if (!s) fail("invalid-argument", "INVALID_NAME", `Add a ${key}.`);
  if (s.length > maxLen) fail("invalid-argument", "INVALID_NAME", `Keep the ${key} to ${maxLen} characters.`);
  if (!NAME_PATTERN.test(s)) fail("invalid-argument", "INVALID_NAME", `Use letters only for the ${key}.`);
  return s;
}

/** One letter, upper case, or "" when absent. */
export function cleanInitial(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return "";
  if (typeof raw !== "string") fail("invalid-argument", "INVALID_NAME", "The last initial must be one letter.");
  const s = raw.trim().replace(/\.$/, "");
  if (s === "") return "";
  if ([...s].length !== 1 || !/^\p{L}$/u.test(s)) {
    fail("invalid-argument", "INVALID_NAME", "The last initial must be one letter.");
  }
  return s.toLocaleUpperCase();
}

/** `timeZone`: the caller's IANA zone, so "this year" matches the app (UTC if missing). */
export function checkBirthYear(raw: unknown, now = new Date(), timeZone?: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Pick a birth year.");
  }
  const age = ageThisYear(raw, yearIn(timeZone, now));
  if (age < KID_MIN_AGE || age > KID_MAX_AGE) {
    fail("invalid-argument", "KID_AGE_RANGE", `Family profiles are for kids aged ${KID_MIN_AGE} to ${KID_MAX_AGE}.`);
  }
  return raw;
}

/** "Maya R." or "Maya". */
export function displayName(nickname: string, lastInitial: string): string {
  return lastInitial ? `${nickname} ${lastInitial}.` : nickname;
}

export function newKidId(): string {
  return randomUUID().toUpperCase();
}

/** The kid's family doc when `uid` manages it, else NOT_YOUR_KID. */
export async function requireOwnKid(
  db: Firestore, uid: string, kidId: string, tx?: Transaction,
): Promise<{ id: string; ref: FirebaseFirestore.DocumentReference; data: FamilyMemberDoc }> {
  const id = canonicalPlayerId(kidId);
  const ref = db.collection(FAMILY_MEMBERS).doc(id);
  const snap = tx ? await tx.get(ref) : await ref.get();
  if (!snap.exists || snap.get("managedByUid") !== uid) {
    fail("permission-denied", "NOT_YOUR_KID", "That profile isn't in your family.");
  }
  return { id, ref, data: snap.data() as FamilyMemberDoc };
}

/**
 * The person a call acts for. No `forPlayerId` (or the caller's own id) →
 * the caller's own player. Otherwise a kid the caller manages, else
 * NOT_YOUR_KID. Old apps never send `forPlayerId`, so they act as today.
 */
export async function actingPlayer(
  db: Firestore, uid: string, forPlayerId?: string | null, tx?: Transaction,
): Promise<{ actorUid: string; player: PlayerRef; isKid: boolean; birthYear?: number; me: PlayerRef }> {
  const me = await playerForUid(db, uid, tx);
  if (!me) fail("failed-precondition", "NO_PROFILE", "Create your player profile first.");
  if (!forPlayerId || sameId(forPlayerId, me.id)) return { actorUid: uid, player: me, isKid: false, me };
  const kid = await requireOwnKid(db, uid, forPlayerId, tx);
  const player = await playerById(db, kid.id, tx);
  if (!player) fail("not-found", "NOT_FOUND", "That profile no longer exists.");
  return { actorUid: uid, player, isKid: true, birthYear: kid.data.birthYear, me };
}

/**
 * The auth uid that acts for and hears about `player`: its own
 * `firebaseUid`, or for a junior stub the parent's `managedByUid`.
 * Undefined when neither exists.
 */
export async function accountUidFor(
  db: Firestore, data: DocumentData | null | undefined, playerId: string | undefined, tx?: Transaction,
): Promise<string | undefined> {
  if (!data) return undefined;
  if (typeof data.firebaseUid === "string" && data.firebaseUid) return data.firebaseUid;
  if (!isJunior(data) || !playerId) return undefined;
  const ref = db.collection(FAMILY_MEMBERS).doc(canonicalPlayerId(playerId));
  const snap = tx ? await tx.get(ref) : await ref.get();
  const uid = snap.get("managedByUid");
  return typeof uid === "string" && uid ? uid : undefined;
}

/**
 * Deletes everything a kid profile owns: activity logs, progress, the
 * family doc and the public stub. Later slices add sessions and entries.
 * Shared with cleanupAccount (a parent deleting their account).
 */
export async function removeKidData(db: Firestore, kidId: string): Promise<void> {
  const id = canonicalPlayerId(kidId);
  await deleteProgressFor(db, "playerId", id);
  const batch = db.batch();
  batch.delete(db.collection("players").doc(id));
  batch.delete(db.collection(FAMILY_MEMBERS).doc(id));
  await batch.commit();
}

