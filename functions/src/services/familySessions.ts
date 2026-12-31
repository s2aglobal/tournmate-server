import { DocumentData, Firestore, Transaction } from "firebase-admin/firestore";
import { fail } from "../callables/errors";
import { PlayerRef, canonicalPlayerId, sameId } from "./identity";
import { FAMILY_MEMBERS, KID_MAX_AGE, KID_MIN_AGE, actingPlayer, ageThisYear, requireAdult, requireFamilyEnabled, yearIn } from "./family";

/*
 * My Family, slice 3: session audiences and "Who's playing?"
 * (family-design.md §8.4, §10).
 *
 * Session fields (playSessions and privateSessions):
 *   audience       "everyone" (missing = this) | "family" | "kids" | "adults"
 *   ageMin/ageMax  kids only, 4–17, ageMax - ageMin >= 2
 *   parentOnSite   kids only, default true
 *   hostLabel      "coach" | "club" | "parent" (display only)
 * For "kids" the host isn't an attendee, and preferredAgeGroup is derived so
 * old apps show an age badge.
 *
 * Who may join:
 *   everyone  adults yes, kids no (KIDS_NOT_ALLOWED)
 *   family    adults yes, kids only with an adult of their family in the
 *             session (joining with them, or already in): NEEDS_FAMILY_ADULT
 *   kids      adults no (KIDS_SESSION), kids with age this year in range
 *             (AGE_OUT_OF_RANGE)
 *   adults    18+ by date of birth (ADULT_REQUIRED), kids no (ADULTS_ONLY)
 */

export const AUDIENCES = ["everyone", "family", "kids", "adults"] as const;
export type Audience = (typeof AUDIENCES)[number];
export const HOST_LABELS = ["coach", "club", "parent"] as const;
/** People one "Who's playing?" call may act for: the caller + up to 6 kids. */
export const MAX_PEOPLE_PER_JOIN = 7;
export const KIDS_SESSION_MESSAGE = "This session is for kids & juniors. Update TournMate to sign up your child.";

export interface AudienceFields {
  audience: Audience;
  ageMin?: number;
  ageMax?: number;
  parentOnSite?: boolean;
  hostLabel?: string;
}

export function audienceOf(s: DocumentData | null | undefined): Audience {
  const a = s?.audience;
  return (AUDIENCES as readonly string[]).includes(a) ? (a as Audience) : "everyone";
}

/**
 * Reads and validates the audience fields of a createSession call. Absent or
 * "everyone" with nothing else → null (old apps, unchanged behaviour).
 */
export function readAudienceFields(d: Record<string, unknown>): AudienceFields | null {
  const raw = d.audience;
  if (raw === undefined || raw === null || raw === "everyone") {
    if (d.ageMin !== undefined || d.ageMax !== undefined) {
      fail("invalid-argument", "INVALID_ARGUMENT", "Age limits are only for Kids & juniors sessions.");
    }
    return null;
  }
  if (typeof raw !== "string" || !(AUDIENCES as readonly string[]).includes(raw)) {
    fail("invalid-argument", "INVALID_ARGUMENT", "audience must be everyone, family, kids or adults.");
  }
  const out: AudienceFields = { audience: raw as Audience };
  if (d.hostLabel !== undefined && d.hostLabel !== null) {
    if (typeof d.hostLabel !== "string" || !(HOST_LABELS as readonly string[]).includes(d.hostLabel)) {
      fail("invalid-argument", "INVALID_ARGUMENT", "hostLabel must be coach, club or parent.");
    }
    out.hostLabel = d.hostLabel;
  }
  if (out.audience !== "kids") {
    if (d.ageMin !== undefined || d.ageMax !== undefined) {
      fail("invalid-argument", "INVALID_ARGUMENT", "Age limits are only for Kids & juniors sessions.");
    }
    return out;
  }
  const ageMin = d.ageMin;
  const ageMax = d.ageMax;
  if (!Number.isInteger(ageMin) || !Number.isInteger(ageMax)) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Pick an age range for a Kids & juniors session.");
  }
  const lo = ageMin as number;
  const hi = ageMax as number;
  if (lo < KID_MIN_AGE || hi > KID_MAX_AGE || hi - lo < 2) {
    fail("invalid-argument", "INVALID_ARGUMENT",
      `Ages go from ${KID_MIN_AGE} to ${KID_MAX_AGE}, and the range must cover at least 3 ages (for example 8–10).`);
  }
  out.ageMin = lo;
  out.ageMax = hi;
  if (d.parentOnSite !== undefined && typeof d.parentOnSite !== "boolean") {
    fail("invalid-argument", "INVALID_ARGUMENT", "parentOnSite must be true or false.");
  }
  out.parentOnSite = d.parentOnSite === undefined ? true : (d.parentOnSite as boolean);
  return out;
}

/**
 * The junior age group old apps show for a kids' session: the youngest
 * group that still takes the oldest kid. Badminton (BWF) groups are
 * "under N" (N > age); USTA / USA Pickleball groups are "N & under".
 */
export function derivedAgeGroup(sportType: unknown, ageMax: number): string {
  if (sportType === "badminton") {
    for (const n of [13, 15, 17, 19]) if (ageMax < n) return `u${n}`;
    return "open";
  }
  for (const n of [12, 14, 16, 18]) if (ageMax <= n) return `u${n}`;
  return "open";
}

/** Host rules for a non-"everyone" audience: family feature on, host 18+. */
export async function requireAudienceHost(db: Firestore, uid: string, me: PlayerRef, tx: Transaction): Promise<void> {
  await requireFamilyEnabled(db, uid, tx);
  await requireAdult(db, me, tx, "Family-friendly, Kids & juniors and Adults sessions need a host aged 18 or over. Add your date of birth in your profile.");
}

/** One person in a "Who's playing?" selection. */
export interface JoinPerson {
  player: PlayerRef;
  isKid: boolean;
  birthYear?: number;
  /** "This year" in the caller's time zone, for the kids' age check (set by resolveJoinPeople). */
  ageYear?: number;
}

/**
 * Resolves `forPlayerIds` (the caller and/or kids they manage) in list order,
 * dropping duplicates. Absent → just the caller (old apps). Kids need the
 * family feature on. `timeZone`: the caller's IANA zone (apps send it), so
 * kids' ages match what the app shows around New Year; UTC if missing.
 */
export async function resolveJoinPeople(
  db: Firestore, uid: string, forPlayerIds: unknown, tx: Transaction, timeZone?: unknown,
): Promise<{ me: PlayerRef; people: JoinPerson[] }> {
  if (forPlayerIds === undefined || forPlayerIds === null) {
    const { me } = await actingPlayer(db, uid, null, tx);
    return { me, people: [{ player: me, isKid: false }] };
  }
  if (!Array.isArray(forPlayerIds) || forPlayerIds.length === 0 || forPlayerIds.some((x) => typeof x !== "string" || !x || x.length > 64)) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Pick who's playing.");
  }
  const ids: string[] = [];
  for (const raw of forPlayerIds as string[]) {
    if (!ids.some((x) => sameId(x, raw))) ids.push(raw);
  }
  if (ids.length > MAX_PEOPLE_PER_JOIN) {
    fail("invalid-argument", "INVALID_ARGUMENT", `Pick up to ${MAX_PEOPLE_PER_JOIN} people.`);
  }
  let me: PlayerRef | null = null;
  const people: JoinPerson[] = [];
  for (const id of ids) {
    const a = await actingPlayer(db, uid, id, tx);
    me = a.me;
    people.push({ player: a.player, isKid: a.isKid, birthYear: a.birthYear, ageYear: yearIn(timeZone) });
  }
  if (people.some((p) => p.isKid)) await requireFamilyEnabled(db, uid, tx);
  return { me: me!, people };
}

/**
 * Fails the whole call if anyone in the selection may not join this
 * session's audience. `familyAdultIn`: the caller is already an attendee or
 * on the waitlist. Reads (DOB) happen here, so call it before any write.
 */
export async function checkAudience(
  db: Firestore, s: DocumentData, me: PlayerRef, people: JoinPerson[], familyAdultIn: boolean, tx: Transaction,
): Promise<void> {
  const audience = audienceOf(s);
  const adultSelected = people.some((p) => !p.isKid);
  for (const p of people) {
    const name = p.player.data.name || "This player";
    if (!p.isKid) {
      if (audience === "kids") fail("failed-precondition", "KIDS_SESSION", KIDS_SESSION_MESSAGE);
      if (audience === "adults") {
        await requireAdult(db, me, tx, "This session is for adults (18+). Add your date of birth in your profile.");
      }
      continue;
    }
    if (audience === "everyone") {
      fail("failed-precondition", "KIDS_NOT_ALLOWED",
        `${name} can't join this session. Kids can join Family-friendly and Kids & juniors sessions.`);
    }
    if (audience === "adults") fail("failed-precondition", "ADULTS_ONLY", "This session is for adults only.");
    if (audience === "family" && !adultSelected && !familyAdultIn) {
      fail("failed-precondition", "NEEDS_FAMILY_ADULT",
        "Kids join Family-friendly sessions together with you. Add yourself to the selection.");
    }
    if (audience === "kids") {
      const age = p.birthYear !== undefined ? ageThisYear(p.birthYear, p.ageYear ?? yearIn(undefined)) : null;
      const lo = typeof s.ageMin === "number" ? s.ageMin : KID_MIN_AGE;
      const hi = typeof s.ageMax === "number" ? s.ageMax : KID_MAX_AGE;
      if (age === null || age < lo || age > hi) {
        fail("failed-precondition", "AGE_OUT_OF_RANGE", `${name}: this session is for ages ${lo}–${hi}.`);
      }
    }
  }
}

/** Kid ids (canonical) managed by `uid`, read in `tx`. */
export async function familyKidIds(db: Firestore, uid: string, tx: Transaction): Promise<Set<string>> {
  const snap = await tx.get(db.collection(FAMILY_MEMBERS).where("managedByUid", "==", uid));
  return new Set(snap.docs.map((d) => canonicalPlayerId(d.id)));
}

/** For a junior: the parent's uid and player id from familyMembers, read in `tx`. */
export async function kidParent(
  db: Firestore, kidId: string, tx?: Transaction,
): Promise<{ uid: string; playerId: string | null; nickname: string | null } | null> {
  const ref = db.collection(FAMILY_MEMBERS).doc(canonicalPlayerId(kidId));
  const snap = tx ? await tx.get(ref) : await ref.get();
  const uid = snap.get("managedByUid");
  if (typeof uid !== "string" || !uid) return null;
  const pid = snap.get("managedByPlayerId");
  const nick = snap.get("nickname");
  return { uid, playerId: typeof pid === "string" && pid ? pid : null, nickname: typeof nick === "string" && nick ? nick : null };
}
