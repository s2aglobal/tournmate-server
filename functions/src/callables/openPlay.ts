import { onCall } from "firebase-functions/v2/https";
import {
  getFirestore, FieldValue, Firestore, Timestamp, Transaction, DocumentData, DocumentReference,
} from "firebase-admin/firestore";
import { randomUUID } from "crypto";
import { fail } from "./errors";
import {
  CALLABLE_OPTS, Data, dataOf, formatWhen, optionalNumber, optionalString, parseDate,
  requirePlayer, requireString, requireUid,
} from "./shared";
import {
  MAX_COURTS, PRIVATE_SESSIONS, PUBLIC_SESSIONS, SESSION_COLLECTIONS, capacityFor, findClashingSessions,
  locateSession, mixedSlotsPerGender, sessionCapacity, sessionCourts, sessionMixedCap, sessionWindow,
} from "../services/openPlay";
import { PlayerRef, playerById, playerForUid, sameId } from "../services/identity";
import { notifyPlayer } from "../services/notifyPlayer";
import {
  displayInviteCode, hostStateRef, newInviteCode, requirePrivateSessionsEnabled, revokeInvite, stringIds, writeInvite,
} from "../services/privateSessions";
import { PlayerDoc, isSportType, parseSportType, sportEmoji } from "../types";
import { actingPlayer, isJunior } from "../services/family";
import {
  JoinPerson, audienceOf, checkAudience, derivedAgeGroup, familyKidIds, kidParent, readAudienceFields, requireAudienceHost,
  resolveJoinPeople,
} from "../services/familySessions";

/*
 * Open Play callables (shared spec: server-authority-spec.md → Open Play).
 * Every check and write happens in one Firestore transaction; notifications
 * go out after it commits.
 *
 * Session fields as the apps store them (FirestorePlaySessionRepository):
 * title, venue, venueAddress, venueLatitude, venueLongitude, countryCode,
 * postalCode, date, durationMinutes, skillLevel, gameType, costPerPerson,
 * currency, notes, preferredAgeGroup, status, hostId, attendeeIds,
 * createdAt, timeZone, sportType, courts (1–4; set through these
 * callables). Server-only: maxPlayers (courts × per court + 2 bench),
 * endsAt, waitlistIds, attendeeUids.
 *
 * Private sessions (private-open-play-design.md) live in `privateSessions`
 * with the same fields plus visibility, memberUids, invitedUids,
 * invitedPlayerIds and inviteCode. Every callable here works on either
 * collection (locateSession); private-only callables are in
 * privateSessions.ts.
 */

export const DEFAULT_DURATION_MINUTES = 90;
export const MAX_DURATION_MINUTES = 240;
export const MIN_DURATION_MINUTES = 15;
/** Upcoming active sessions one host may have at a time. */
export const HOST_SESSION_LIMIT = 3;
export const DEFAULT_COURTS = 1;

export const FEWER_SPOTS_MESSAGE = "That's fewer spots than players already joined.";

const GAME_TYPES = ["any", "singles", "doubles", "mixed"];

const STRING_FIELDS = [
  "title", "venue", "venueAddress", "countryCode", "postalCode", "skillLevel",
  "gameType", "currency", "notes", "preferredAgeGroup", "timeZone", "sportType",
] as const;
const NUMBER_FIELDS = ["venueLatitude", "venueLongitude", "costPerPerson", "durationMinutes"] as const;
/** Optional fields a host may clear by sending null. */
const CLEARABLE = new Set(["notes", "costPerPerson", "venueLatitude", "venueLongitude", "countryCode", "postalCode"]);
/** Locked once anyone besides the host has joined. */
const LOCKED_FIELDS = new Set([
  "date", "durationMinutes", "gameType", "sportType", "costPerPerson",
  "venue", "venueAddress", "venueLatitude", "venueLongitude",
]);

type SessionInput = Record<string, string | number | Date | null>;

/** Reads the session fields present in `d` (gameTypeRaw accepted for gameType). */
function readSessionFields(d: Data): SessionInput {
  const out: SessionInput = {};
  const src: Data = { ...d };
  if (src.gameType === undefined && src.gameTypeRaw !== undefined) src.gameType = src.gameTypeRaw;
  for (const key of STRING_FIELDS) {
    if (!(key in src)) continue;
    if (src[key] === null && CLEARABLE.has(key)) { out[key] = null; continue; }
    const v = optionalString(src, key, key === "notes" ? 2000 : 200);
    if (v !== undefined) out[key] = v.trim();
  }
  for (const key of NUMBER_FIELDS) {
    if (!(key in src)) continue;
    if (src[key] === null && CLEARABLE.has(key)) { out[key] = null; continue; }
    const v = optionalNumber(src, key);
    if (v !== undefined) out[key] = v;
  }
  const date = parseDate(src.date, "date");
  if (date) out.date = date;
  return out;
}

function validateSessionValues(f: SessionInput): void {
  if ("venue" in f && (typeof f.venue !== "string" || f.venue.length === 0)) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Add a venue.");
  }
  if ("durationMinutes" in f) {
    const m = f.durationMinutes as number;
    if (!Number.isInteger(m) || m < MIN_DURATION_MINUTES || m > MAX_DURATION_MINUTES) {
      fail("invalid-argument", "INVALID_ARGUMENT",
        `Duration must be between ${MIN_DURATION_MINUTES} and ${MAX_DURATION_MINUTES} minutes.`);
    }
  }
  if ("gameType" in f && !GAME_TYPES.includes(f.gameType as string)) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Unknown game type.");
  }
  if ("sportType" in f) {
    if (f.sportType === "cricket") {
      fail("failed-precondition", "SPORT_NOT_ALLOWED", "Open Play isn't available for cricket. Host a tournament instead.");
    }
    if (!isSportType(f.sportType) || f.sportType === "generic") {
      fail("invalid-argument", "INVALID_ARGUMENT", "Unknown sport.");
    }
  }
  if ("date" in f && (f.date as Date).getTime() <= Date.now()) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Pick a start time in the future.");
  }
  if ("costPerPerson" in f && typeof f.costPerPerson === "number" && f.costPerPerson < 0) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Cost can't be negative.");
  }
}

/** `courts` from the request: undefined when absent, else an integer 1–MAX_COURTS. */
function readCourts(d: Data): number | undefined {
  const v = d.courts;
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_COURTS) {
    fail("invalid-argument", "INVALID_ARGUMENT", `Pick between 1 and ${MAX_COURTS} courts.`);
  }
  return v;
}

function genderOf(p: PlayerDoc | null | undefined): "male" | "female" | null {
  const g = p?.genderRaw;
  return g === "male" || g === "female" ? g : null;
}

function isMixed(session: DocumentData): boolean {
  return (session.gameType ?? session.gameTypeRaw) === "mixed";
}

/**
 * Waitlisted players to move into a session, in waitlist order: each must
 * fit the cap and, for mixed, their gender's slots, and have no clash.
 * Reads only (call before the transaction's writes).
 */
export type PromotedRef = PlayerRef & { accountUid?: string };

async function pickPromotions(
  db: Firestore, tx: Transaction, sessionId: string, session: DocumentData,
  attendees: string[], waitlist: string[],
): Promise<PromotedRef[]> {
  const { start, end } = sessionWindow(session);
  const open = (session.status ?? "active") === "active" && start.getTime() > Date.now();
  let room = sessionCapacity(session) - attendees.length;
  if (!open || room <= 0 || waitlist.length === 0) return [];
  const mixed = isMixed(session);
  const perGender = sessionMixedCap(session);
  const genders = mixed ? await attendeeGenders(db, tx, attendees) : [];
  const audience = audienceOf(session);
  const out: PromotedRef[] = [];
  for (const candidateId of waitlist) {
    if (room <= 0) break;
    const candidate = await playerById(db, candidateId, tx);
    if (!candidate) continue;
    let accountUid = candidate.data.firebaseUid || undefined;
    if (isJunior(candidate.data)) {
      // Family-friendly: a kid moves up only once an adult of their family is in.
      const parent = await kidParent(db, candidateId, tx);
      if (!parent) continue;
      accountUid = parent.uid;
      if (audience === "family") {
        const inNow = [...attendees, ...out.map((p) => p.id)];
        if (!parent.playerId || !inNow.some((id) => sameId(id, parent.playerId!))) continue;
      } else if (audience !== "kids") continue;
    } else if (audience === "kids") continue;
    const g = genderOf(candidate.data);
    if (mixed && (!g || genders.filter((x) => x === g).length >= perGender)) continue;
    const clashes = await findClashingSessions(db, candidateId, start, end, sessionId, tx);
    if (clashes.length > 0) continue;
    out.push({ ...candidate, id: candidateId, accountUid });
    if (mixed) genders.push(g);
    room--;
  }
  return out;
}

async function notifyPromoted(db: Firestore, sessionId: string, s: DocumentData, promoted: PlayerRef[]): Promise<void> {
  for (const p of promoted) {
    await notifyPlayer(db, p.data, {
      type: "session_waitlist_promoted",
      title: `You're in! ${sportEmoji(parseSportType(s.sportType))}`,
      body: `A spot opened up: you're now playing in ${sessionLabel(s)}.`,
      data: sessionData(sessionId, s),
    }, p.id);
  }
}

/** attendeeUids after promotions: each promoted person's account uid (a kid's parent), once. */
function withPromotedUids(uids: string[], promoted: PromotedRef[]): string[] {
  const out = [...uids];
  for (const p of promoted) if (p.accountUid && !out.includes(p.accountUid)) out.push(p.accountUid);
  return out;
}
export const attendeeUidsWithPromoted = withPromotedUids;

/** Shared with removeSessionPlayer (privateSessions.ts). */
export const promoteWaitlisted = pickPromotions;
export const notifyPromotedPlayers = notifyPromoted;

/** Notification data: `sessionId` (old apps route on it) plus `visibility` for private sessions. */
export function sessionData(sessionId: string, s: DocumentData): Record<string, string> {
  return s.visibility === "private" ? { sessionId, visibility: "private" } : { sessionId };
}

function idsOf(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function clashMessage(other: DocumentData): string {
  const { start } = sessionWindow(other);
  return `You're already playing at ${other.venue || "another session"} on ${formatWhen(start, other.timeZone)}.`;
}

async function failOnClash(
  db: Firestore, tx: Transaction, playerId: string, start: Date, end: Date, excludeId: string | null,
): Promise<void> {
  const clashes = await findClashingSessions(db, playerId, start, end, excludeId, tx);
  if (clashes.length > 0) fail("failed-precondition", "SESSION_CLASH", clashMessage(clashes[0].data()));
}

/** Genders of the current attendees (null = not set), read inside the transaction. */
async function attendeeGenders(db: Firestore, tx: Transaction, ids: string[]): Promise<Array<"male" | "female" | null>> {
  const out: Array<"male" | "female" | null> = [];
  for (const id of ids) out.push(genderOf((await playerById(db, id, tx))?.data));
  return out;
}

function sessionLabel(s: DocumentData): string {
  return `${s.title || "Open Play"} at ${s.venue || "the venue"} on ${formatWhen(sessionWindow(s).start, s.timeZone)}`;
}

// ─── createSession ──────────────────────────────────────

/**
 * createSession({ title?, venue, venueAddress?, venueLatitude?, venueLongitude?,
 *   countryCode?, postalCode?, date, durationMinutes?, skillLevel?, gameType?,
 *   costPerPerson?, currency?, notes?, preferredAgeGroup?, timeZone?, sportType?,
 *   courts? (1–4, default 1), sessionId?, visibility? ("public" | "private") })
 *   -> { sessionId, inviteCode? }
 * Private sessions need `config/app.privateSessions` (PRIVATE_SESSIONS_DISABLED
 * otherwise), go to `privateSessions` with a fresh invite code, and are
 * never broadcast. Old apps never send `visibility`.
 *
 * My Family (family-design.md §8.4): + audience ("everyone" | "family" |
 * "kids" | "adults"), ageMin/ageMax and parentOnSite (kids), hostLabel.
 * Any audience but "everyone" needs the family flag and a host aged 18+.
 * A "kids" session doesn't list the host as an attendee, and its
 * preferredAgeGroup is derived from the age range for old apps.
 */
export const createSession = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const db = getFirestore();
  const f = readSessionFields(d);
  if (!f.date) fail("invalid-argument", "INVALID_ARGUMENT", "Pick a date and time.");
  requireString(f as Data, "venue");
  f.durationMinutes ??= DEFAULT_DURATION_MINUTES;
  f.gameType ??= "any";
  f.sportType ??= "badminton";
  validateSessionValues(f);
  const courts = readCourts(d) ?? DEFAULT_COURTS;
  const visibility = d.visibility ?? "public";
  if (visibility !== "public" && visibility !== "private") {
    fail("invalid-argument", "INVALID_ARGUMENT", "visibility must be public or private.");
  }
  const isPrivate = visibility === "private";
  const inviteCode = isPrivate ? newInviteCode() : undefined;
  const fam = readAudienceFields(d);
  const hostPlays = fam?.audience !== "kids";

  let sessionId = randomUUID().toUpperCase();
  if (d.sessionId !== undefined) {
    const raw = requireString(d, "sessionId", 64);
    if (!/^[0-9a-fA-F-]{36}$/.test(raw)) fail("invalid-argument", "INVALID_ARGUMENT", "sessionId must be a UUID.");
    sessionId = raw.toUpperCase();
  }

  const start = f.date as Date;
  const minutes = f.durationMinutes as number;
  const end = new Date(start.getTime() + minutes * 60_000);
  const ref = db.collection(isPrivate ? PRIVATE_SESSIONS : PUBLIC_SESSIONS).doc(sessionId);

  await db.runTransaction(async (tx) => {
    if (isPrivate) await requirePrivateSessionsEnabled(db, tx);
    const me = await requirePlayer(db, uid, tx);
    if (fam) await requireAudienceHost(db, uid, me, tx);
    if (hostPlays && f.gameType === "mixed" && !genderOf(me.data)) {
      fail("failed-precondition", "GENDER_REQUIRED", "Set your gender to host a mixed session.");
    }
    // The host limit and the host's own clashes count public and private sessions together.
    const hosted = [];
    for (const collection of SESSION_COLLECTIONS) {
      hosted.push(...(await tx.get(db.collection(collection).where("hostId", "==", uid))).docs);
    }
    const now = Date.now();
    const upcoming = hosted.filter((s) =>
      (s.get("status") ?? "active") === "active" && sessionWindow(s.data()).start.getTime() > now);
    if (upcoming.length >= HOST_SESSION_LIMIT) {
      fail("resource-exhausted", "HOST_LIMIT",
        `You can host up to ${HOST_SESSION_LIMIT} upcoming sessions. Cancel one or wait until one has started.`);
    }
    // The host plays in their own sessions, so any overlap clashes.
    const ownOverlap = upcoming.find((s) => {
      const w = sessionWindow(s.data());
      return w.start < end && start < w.end;
    });
    if (ownOverlap) fail("failed-precondition", "SESSION_CLASH", clashMessage(ownOverlap.data()));
    await failOnClash(db, tx, me.id, start, end, null);
    for (const collection of SESSION_COLLECTIONS) {
      if ((await tx.get(db.collection(collection).doc(sessionId))).exists) {
        fail("already-exists", "INVALID_ARGUMENT", "That session already exists.");
      }
    }

    const doc: DocumentData = {
      title: (f.title as string | undefined) || "Open Play",
      venue: f.venue,
      venueAddress: (f.venueAddress as string | undefined) ?? "",
      date: Timestamp.fromDate(start),
      durationMinutes: minutes,
      endsAt: Timestamp.fromDate(end),
      skillLevel: (f.skillLevel as string | undefined) || "allLevels",
      gameType: f.gameType,
      currency: (f.currency as string | undefined) || "USD",
      preferredAgeGroup: fam?.audience === "kids"
        ? derivedAgeGroup(f.sportType, fam.ageMax!)
        : (f.preferredAgeGroup as string | undefined) || "open",
      sportType: f.sportType,
      status: "active",
      hostId: uid,
      attendeeIds: hostPlays ? [me.id] : [],
      attendeeUids: hostPlays ? [uid] : [],
      waitlistIds: [],
      courts,
      maxPlayers: capacityFor(f.gameType, courts),
      createdAt: Timestamp.now(),
    };
    for (const key of ["venueLatitude", "venueLongitude", "countryCode", "postalCode", "costPerPerson", "notes", "timeZone"]) {
      if (f[key] !== undefined && f[key] !== null && f[key] !== "") doc[key] = f[key];
    }
    if (fam) {
      doc.audience = fam.audience;
      if (fam.ageMin !== undefined) doc.ageMin = fam.ageMin;
      if (fam.ageMax !== undefined) doc.ageMax = fam.ageMax;
      if (fam.parentOnSite !== undefined) doc.parentOnSite = fam.parentOnSite;
      if (fam.hostLabel) doc.hostLabel = fam.hostLabel;
    }
    if (isPrivate) {
      doc.visibility = "private";
      doc.memberUids = [uid];
      doc.invitedUids = [];
      doc.invitedPlayerIds = [];
      doc.inviteCode = inviteCode;
      doc.inviteCodeUpdatedAt = Timestamp.now();
      writeInvite(db, tx, inviteCode!, sessionId, uid);
      tx.set(hostStateRef(db, sessionId), { removedUids: [], removedPlayerIds: [] });
    }
    tx.set(ref, doc);
  });
  if (isPrivate) {
    const host = await playerForUid(db, uid);
    await notifyPlayer(db, host?.data, {
      type: "session_created",
      title: "Private session posted 🔒",
      body: `Share the invite link (code ${displayInviteCode(inviteCode!)}) so your group can join.`,
      data: { sessionId, visibility: "private" },
    });
    return { sessionId, inviteCode };
  }
  return { sessionId };
});

// ─── updateSession ──────────────────────────────────────

/**
 * updateSession({ sessionId, ...fields, courts? }) -> { sessionId, promotedPlayerIds? }. Host only.
 * `courts` may go up while the session is active and not started (waitlisted
 * players who fit are promoted and told), and down only while the new cap
 * still holds everyone who joined. maxPlayers follows courts and game type.
 */
export const updateSession = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const db = getFirestore();
  const { id: sessionId, ref } = await locateSession(db, requireString(d, "sessionId", 64));
  const f = readSessionFields(d);
  const courtsIn = readCourts(d);

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) fail("not-found", "NOT_FOUND", "This session no longer exists.");
    const s = snap.data()!;
    if (s.hostId !== uid) fail("permission-denied", "NOT_HOST", "Only the host can edit this session.");
    if ((s.status ?? "active") !== "active") fail("failed-precondition", "SESSION_CLOSED", "This session is no longer active.");

    // Keep only real changes (apps may send the whole session back).
    const changes: SessionInput = {};
    for (const [key, value] of Object.entries(f)) {
      const current = s[key];
      const same = value instanceof Date
        ? current instanceof Timestamp && current.toMillis() === value.getTime()
        : value === null ? current === undefined || current === null : current === value;
      if (!same) changes[key] = value;
    }
    // Legacy docs (no courts) count as 1 court, so an app echoing 1 changes nothing.
    const courtsChanged = courtsIn !== undefined && courtsIn !== (sessionCourts(s) ?? DEFAULT_COURTS);
    if (Object.keys(changes).length === 0 && !courtsChanged) return { promoted: [] as PromotedRef[], session: s };
    validateSessionValues(changes);

    const attendees = idsOf(s.attendeeIds);
    // The host is an attendee except in Kids & juniors sessions.
    if (attendees.length > (audienceOf(s) === "kids" ? 0 : 1)) {
      const locked = Object.keys(changes).filter((k) => LOCKED_FIELDS.has(k));
      if (locked.length > 0) {
        fail("failed-precondition", "FIELDS_LOCKED",
          "Players have joined, so the time, length, game type, sport, cost and venue can't change. You can still edit the title and notes.");
      }
    }

    const update: DocumentData = {};
    for (const [key, value] of Object.entries(changes)) {
      update[key] = value === null ? FieldValue.delete()
        : value instanceof Date ? Timestamp.fromDate(value) : value;
    }
    let promoted: PromotedRef[] = [];
    if (courtsChanged || changes.gameType !== undefined) {
      if (courtsChanged && sessionWindow(s).start.getTime() <= Date.now()) {
        fail("failed-precondition", "SESSION_CLOSED", "This session has already started, so the courts can't change.");
      }
      const courts = courtsChanged ? courtsIn : sessionCourts(s);
      const gameType = (changes.gameType as string | undefined) ?? (s.gameType ?? s.gameTypeRaw);
      const maxPlayers = capacityFor(gameType, courts);
      if (maxPlayers < attendees.length) fail("failed-precondition", "FIELDS_LOCKED", FEWER_SPOTS_MESSAGE);
      if (gameType === "mixed" && attendees.length > 1) {
        const perGender = mixedSlotsPerGender(courts);
        const genders = await attendeeGenders(db, tx, attendees);
        if (genders.filter((g) => g === "male").length > perGender
            || genders.filter((g) => g === "female").length > perGender) {
          fail("failed-precondition", "FIELDS_LOCKED", FEWER_SPOTS_MESSAGE);
        }
      }
      if (courtsChanged) update.courts = courts;
      update.maxPlayers = maxPlayers;
      const next = { ...s, gameType, courts, maxPlayers };
      promoted = await pickPromotions(db, tx, sessionId, next, attendees, idsOf(s.waitlistIds));
    }
    if (changes.gameType !== undefined) {
      if (changes.gameType === "mixed" && audienceOf(s) !== "kids") {
        const me = await requirePlayer(db, uid, tx);
        if (!genderOf(me.data)) fail("failed-precondition", "GENDER_REQUIRED", "Set your gender to host a mixed session.");
      }
    }
    if (changes.date !== undefined || changes.durationMinutes !== undefined) {
      const start = (changes.date as Date | undefined) ?? sessionWindow(s).start;
      const minutes = (changes.durationMinutes as number | undefined)
        ?? (typeof s.durationMinutes === "number" ? s.durationMinutes : DEFAULT_DURATION_MINUTES);
      const end = new Date(start.getTime() + minutes * 60_000);
      if (s.durationMinutes === undefined) update.durationMinutes = minutes;
      update.endsAt = Timestamp.fromDate(end);
      const me = await requirePlayer(db, uid, tx);
      await failOnClash(db, tx, me.id, start, end, sessionId);
    }
    if (promoted.length > 0) {
      const ids = new Set(promoted.map((p) => p.id));
      update.attendeeIds = [...attendees, ...promoted.map((p) => p.id)];
      update.attendeeUids = withPromotedUids(idsOf(s.attendeeUids), promoted);
      update.waitlistIds = idsOf(s.waitlistIds).filter((id) => !ids.has(id));
    }
    update.updatedAt = FieldValue.serverTimestamp();
    tx.update(ref, update);
    return { promoted, session: { ...s, ...update } };
  });
  await notifyPromoted(db, sessionId, result.session, result.promoted);
  return result.promoted.length > 0
    ? { sessionId, promotedPlayerIds: result.promoted.map((p) => p.id) }
    : { sessionId };
});

// ─── joinSession ────────────────────────────────────────

/**
 * joinSession({ sessionId, forPlayerIds? }) -> { status, results }
 * A private session needs an in-app invite (invitedUids); otherwise
 * NOT_INVITED. Invite links go through joinByInvite.
 *
 * My Family "Who's playing?": `forPlayerIds` lists the caller and/or kids
 * they manage (NOT_YOUR_KID otherwise). Audience rules (KIDS_SESSION,
 * KIDS_NOT_ALLOWED, NEEDS_FAMILY_ADULT, AGE_OUT_OF_RANGE, ADULTS_ONLY,
 * ADULT_REQUIRED) fail the whole call. Then each person is added in order
 * (adults first): joined, or waitlisted when full. `results` has one entry
 * per person; `status` is the first person's (what old apps read).
 */
export const joinSession = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const d = dataOf(req);
  const { id: sessionId, ref, isPrivate } = await locateSession(db, requireString(d, "sessionId", 64));

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) fail("not-found", "NOT_FOUND", "This session no longer exists.");
    const s = snap.data()!;
    const { me, people } = await resolveJoinPeople(db, uid, d.forPlayerIds, tx, d.timeZone);
    if (isPrivate) {
      const inIds = [...idsOf(s.attendeeIds), ...idsOf(s.waitlistIds)];
      const allIn = people.every((p) => inIds.some((id) => sameId(id, p.player.id)));
      if (!allIn && !stringIds(s.invitedUids).includes(uid) && !stringIds(s.memberUids).includes(uid)) {
        fail("permission-denied", "NOT_INVITED", "This is a private session. Ask the host for the invite link.");
      }
    }
    return joinPeopleInTx(db, tx, ref, sessionId, s, me, people, uid);
  });
  if (isPrivate) await notifyHostOfJoins(db, sessionId, result.session, result.results);
  return joinResponse(result.results);
});

export interface JoinResult {
  playerId: string;
  status: "joined" | "waitlisted";
  added: boolean;
  player: PlayerRef;
}

/** { status, results } for the apps; `status` is the first person's. */
export function joinResponse(results: JoinResult[]): { status: "joined" | "waitlisted"; results: Array<{ playerId: string; status: string }> } {
  return {
    status: results[0].status,
    results: results.map((r) => ({ playerId: r.playerId, status: r.status })),
  };
}

/**
 * Adds each person to a session's attendees, or the waitlist when full
 * (mixed: their gender's slots), in one transaction: all reads first, one
 * write at the end. Audience rules run first and fail the whole call. In a
 * Family-friendly session a kid goes to the waitlist unless an adult of
 * their family ends up attending. `attendeeUids` (and `memberUids` for
 * private sessions) get the caller's uid, once per family. Shared by
 * joinSession and joinByInvite. `added` is false for someone already in.
 */
export async function joinPeopleInTx(
  db: Firestore, tx: Transaction, ref: DocumentReference, sessionId: string, s: DocumentData,
  me: PlayerRef, people: JoinPerson[], uid: string,
): Promise<{ results: JoinResult[]; session: DocumentData }> {
  const attendees = idsOf(s.attendeeIds);
  const waitlist = idsOf(s.waitlistIds);
  const has = (list: string[], id: string) => list.some((x) => sameId(x, id));
  const familyAdultIn = has(attendees, me.id) || has(waitlist, me.id);
  const fresh = people.filter((p) => !has(attendees, p.player.id) && !has(waitlist, p.player.id));

  if (fresh.length > 0) {
    await checkAudience(db, s, me, fresh, familyAdultIn, tx);
    const { start, end } = sessionWindow(s);
    if ((s.status ?? "active") !== "active" || start.getTime() <= Date.now()) {
      fail("failed-precondition", "SESSION_CLOSED", "This session has already started or is no longer open.");
    }
    if (parseSportType(s.sportType) === "cricket") {
      fail("failed-precondition", "SPORT_NOT_ALLOWED", "Open Play isn't available for cricket.");
    }
  }
  const mixed = isMixed(s);
  for (const p of fresh) {
    if (mixed && !genderOf(p.player.data)) {
      fail("failed-precondition", "GENDER_REQUIRED", p.isKid
        ? `Set ${p.player.data.name || "your kid"}'s gender to join a mixed session.`
        : "Set your gender to join a mixed session.");
    }
    const { start, end } = sessionWindow(s);
    await failOnClash(db, tx, p.player.id, start, end, sessionId);
  }
  const genders = mixed && fresh.length > 0 ? await attendeeGenders(db, tx, attendees) : [];
  // ── all reads done ──

  const cap = sessionCapacity(s);
  const perGender = sessionMixedCap(s);
  const audience = audienceOf(s);
  const ordered = [...fresh.filter((p) => !p.isKid), ...fresh.filter((p) => p.isKid)];
  const added = new Map<string, "joined" | "waitlisted">();
  for (const p of ordered) {
    const g = genderOf(p.player.data);
    let full = attendees.length >= cap || (mixed && genders.filter((x) => x === g).length >= perGender);
    if (!full && p.isKid && audience === "family" && !has(attendees, me.id)) full = true;
    if (full) {
      waitlist.push(p.player.id);
      added.set(p.player.id, "waitlisted");
    } else {
      attendees.push(p.player.id);
      if (mixed) genders.push(g);
      added.set(p.player.id, "joined");
    }
  }

  const results: JoinResult[] = people.map((p) => {
    const st = added.get(p.player.id);
    if (st) return { playerId: p.player.id, status: st, added: true, player: p.player };
    const inNow = has(idsOf(s.attendeeIds), p.player.id);
    return { playerId: p.player.id, status: inNow ? "joined" : "waitlisted", added: false, player: p.player };
  });
  if (added.size === 0) return { results, session: s };

  const update: DocumentData = { attendeeIds: attendees, waitlistIds: waitlist };
  const anyJoined = [...added.values()].includes("joined");
  if (anyJoined) update.attendeeUids = FieldValue.arrayUnion(uid);
  if (s.visibility === "private") {
    update.memberUids = FieldValue.arrayUnion(uid);
    update.invitedUids = FieldValue.arrayRemove(uid);
    update.invitedPlayerIds = idsOf(s.invitedPlayerIds).filter((id) => !people.some((p) => sameId(p.player.id, id)));
  }
  tx.update(ref, update);
  return { results, session: s };
}

/**
 * Private sessions: the host is told about joins by the callable (public
 * sessions get this from the onSessionJoined trigger). One notification
 * per person added.
 */
export async function notifyHostOfJoins(
  db: Firestore, sessionId: string, s: DocumentData, results: JoinResult[],
): Promise<void> {
  for (const r of results) if (r.added) await notifyHostOfJoin(db, sessionId, s, r.player, r.status);
}

/**
 * Private sessions: the host is told about joins by the callable (public
 * sessions get this from the onSessionJoined trigger).
 */
export async function notifyHostOfJoin(
  db: Firestore, sessionId: string, s: DocumentData, me: PlayerRef, status: "joined" | "waitlisted",
): Promise<void> {
  if (!s.hostId || s.hostId === me.data.firebaseUid) return;
  const host = await playerForUid(db, s.hostId);
  const name = me.data.name || "A player";
  await notifyPlayer(db, host?.data, {
    type: "session_joined",
    title: `Player Joined! ${sportEmoji(parseSportType(s.sportType))}`,
    body: status === "joined"
      ? `${name} joined "${s.title || "Open Play"}"`
      : `${name} joined the waitlist for "${s.title || "Open Play"}"`,
    data: sessionData(sessionId, s),
  });
}

// ─── leaveSession ───────────────────────────────────────

/**
 * leaveSession({ sessionId, forPlayerId? })
 *   -> { status: "left", promotedPlayerId?, promotedPlayerIds?, kidsRemoved? }
 * Promotes waitlisted players who fit (gender for mixed) and have no clash,
 * and notifies them. `forPlayerId`: a kid the caller manages leaves.
 * In a Family-friendly session, the last adult of a family leaving also
 * takes that family's kids off (`kidsRemoved`); the apps confirm first.
 */
export const leaveSession = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const d = dataOf(req);
  const sessionId = requireString(d, "sessionId", 64);
  const forPlayerId = d.forPlayerId === undefined || d.forPlayerId === null ? undefined : requireString(d, "forPlayerId", 64);
  return leaveSessionFor(db, sessionId, uid, forPlayerId);
});

/**
 * Takes the caller (auth `uid`), or a kid they manage, off a session's
 * attendees or waitlist, promotes waitlisted players who fit, and notifies
 * them. Shared by leaveSession, deleteAccount and removeKid.
 */
export async function leaveSessionFor(
  db: Firestore, rawSessionId: string, uid: string, forPlayerId?: string,
): Promise<{ status: "left"; promotedPlayerId?: string; promotedPlayerIds?: string[]; kidsRemoved?: string[] }> {
  const { id: sessionId, ref, isPrivate } = await locateSession(db, rawSessionId);
  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) fail("not-found", "NOT_FOUND", "This session no longer exists.");
    const s = snap.data()!;
    const acting = await actingPlayer(db, uid, forPlayerId, tx);
    const target = acting.player;
    if (!acting.isKid && s.hostId === uid) {
      fail("failed-precondition", "INVALID_ARGUMENT", "You're hosting this session. Cancel it instead of leaving.");
    }
    const attendees = idsOf(s.attendeeIds);
    const waitlist = idsOf(s.waitlistIds);
    const has = (list: string[], id: string) => list.some((x) => sameId(x, id));
    if (!has(attendees, target.id) && !has(waitlist, target.id)) {
      fail("failed-precondition", "NOT_PARTICIPANT", acting.isKid ? "They're not in this session." : "You're not in this session.");
    }
    const kids = await familyKidIds(db, uid, tx);
    const leaving = new Set<string>([target.id]);
    // Family-friendly: no adult of the family left → the family's kids go too.
    if (!acting.isKid && audienceOf(s) === "family") {
      for (const id of [...attendees, ...waitlist]) if (kids.has(id.toUpperCase())) leaving.add(id.toUpperCase());
    }
    const isLeaving = (id: string) => leaving.has(id.toUpperCase());
    const kidsRemoved = [...leaving].filter((id) => id !== target.id);
    const remaining = attendees.filter((id) => !isLeaving(id));
    const remainingWaitlist = waitlist.filter((id) => !isLeaving(id));
    const openedSpots = attendees.length - remaining.length;
    const promoted = openedSpots > 0
      ? (await pickPromotions(db, tx, sessionId, s, remaining, remainingWaitlist)).slice(0, openedSpots)
      : [];
    // ── all reads done ──

    // The family's uid stays while anyone of the family still attends / is in.
    const familyIn = (list: string[]) => list.some((id) => sameId(id, acting.me.id) || kids.has(id.toUpperCase()));
    let uids = idsOf(s.attendeeUids);
    if (!familyIn(remaining)) uids = uids.filter((u) => u !== uid);
    uids = withPromotedUids(uids, promoted);
    const promotedIds = new Set(promoted.map((p) => p.id));
    const update: DocumentData = {
      attendeeIds: [...remaining, ...promoted.map((p) => p.id)],
      attendeeUids: uids,
      waitlistIds: remainingWaitlist.filter((id) => !promotedIds.has(id)),
    };
    if (isPrivate && !familyIn([...remaining, ...remainingWaitlist])) update.memberUids = FieldValue.arrayRemove(uid);
    tx.update(ref, update);
    return { session: s, promoted, target, kidsRemoved };
  });

  if (result.promoted.length > 0) await notifyPromoted(db, sessionId, result.session, result.promoted);
  if (isPrivate && result.session.hostId && result.session.hostId !== uid) {
    const host = await playerForUid(db, result.session.hostId);
    await notifyPlayer(db, host?.data, {
      type: "session_left",
      title: "Player Left",
      body: `${result.target.data.name || "A player"} left "${result.session.title || "Open Play"}"`,
      data: sessionData(sessionId, result.session),
    });
  }
  const out: { status: "left"; promotedPlayerId?: string; promotedPlayerIds?: string[]; kidsRemoved?: string[] } = { status: "left" };
  if (result.promoted.length > 0) {
    out.promotedPlayerId = result.promoted[0].id;
    out.promotedPlayerIds = result.promoted.map((p) => p.id);
  }
  if (result.kidsRemoved.length > 0) out.kidsRemoved = result.kidsRemoved;
  return out;
}

/**
 * removeKid / deleteAccount: takes a kid off every upcoming session they
 * attend or wait for. Never throws.
 */
export async function leaveKidSessions(db: Firestore, kidId: string, parentUid: string): Promise<number> {
  let left = 0;
  const now = Timestamp.now();
  for (const collection of SESSION_COLLECTIONS) {
    for (const field of ["attendeeIds", "waitlistIds"]) {
      const snap = await db.collection(collection).where(field, "array-contains", kidId).get();
      for (const doc of snap.docs) {
        const date = doc.get("date");
        if (!(date instanceof Timestamp) || date.toMillis() < now.toMillis()) continue;
        if ((doc.get("status") ?? "active") !== "active") continue;
        try {
          await leaveSessionFor(db, doc.id, parentUid, kidId);
          left++;
        } catch {
          // Already gone (attendee + waitlist query overlap) or session changed: fine.
        }
      }
    }
  }
  return left;
}


// ─── cancelSession ──────────────────────────────────────

/** cancelSession({ sessionId }) -> { status: "cancelled" }. Host only; notifies attendees + waitlist. */
export const cancelSession = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const sessionId = requireString(dataOf(req), "sessionId", 64);
  return cancelSessionFor(db, sessionId, uid);
});

/** Host (auth `uid`) cancels a session and attendees + waitlist are told. Shared by cancelSession and deleteAccount. */
export async function cancelSessionFor(db: Firestore, rawSessionId: string, uid: string): Promise<{ status: "cancelled" }> {
  const { id: sessionId, ref, isPrivate } = await locateSession(db, rawSessionId);
  const s = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) fail("not-found", "NOT_FOUND", "This session no longer exists.");
    const data = snap.data()!;
    if (data.hostId !== uid) fail("permission-denied", "NOT_HOST", "Only the host can cancel this session.");
    if (data.status === "cancelled") return null;
    if ((data.status ?? "active") !== "active") {
      fail("failed-precondition", "SESSION_CLOSED", "This session is no longer active.");
    }
    const update: DocumentData = { status: "cancelled", cancelledAt: FieldValue.serverTimestamp() };
    if (isPrivate) {
      // The link stops working and pending invites go; members keep read access.
      revokeInvite(db, tx, data.inviteCode);
      update.invitedUids = [];
      update.invitedPlayerIds = [];
    }
    tx.update(ref, update);
    return data;
  });

  if (s) {
    const hostPlayer = await playerForUid(db, uid);
    const recipients = [...idsOf(s.attendeeIds), ...idsOf(s.waitlistIds)]
      .filter((id) => !sameId(id, hostPlayer?.id));
    const seen = new Set<string>();
    for (const id of recipients) {
      if (seen.has(id.toUpperCase())) continue;
      seen.add(id.toUpperCase());
      const p = await playerById(db, id);
      await notifyPlayer(db, p?.data, {
        type: "session_cancelled",
        title: "Session Cancelled",
        body: `${sessionLabel(s)} was cancelled by the host.`,
        data: sessionData(sessionId, s),
      }, p?.id);
    }
  }
  return { status: "cancelled" };
}

// ─── finishSession ──────────────────────────────────────

/**
 * finishSession({ sessionId }) -> { status: "completed" }. Host only; an
 * active session becomes `status: "completed"` (what the apps write today).
 * The onSessionJoined trigger tells the attendees.
 */
export const finishSession = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const { ref } = await locateSession(db, requireString(dataOf(req), "sessionId", 64));

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) fail("not-found", "NOT_FOUND", "This session no longer exists.");
    const data = snap.data()!;
    if (data.hostId !== uid) fail("permission-denied", "NOT_HOST", "Only the host can finish this session.");
    if (data.status === "completed") return;
    if ((data.status ?? "active") !== "active") {
      fail("failed-precondition", "SESSION_CLOSED", "This session is no longer active.");
    }
    tx.update(ref, { status: "completed" });
  });
  return { status: "completed" as const };
});

// ─── deleteSession ──────────────────────────────────────

/** deleteSession({ sessionId }) -> { status: "deleted" }. Host only; already gone counts as deleted. */
export const deleteSession = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const { id: sessionId, ref, isPrivate } = await locateSession(db, requireString(dataOf(req), "sessionId", 64));

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    if (snap.get("hostId") !== uid) fail("permission-denied", "NOT_HOST", "Only the host can delete this session.");
    if (isPrivate) {
      revokeInvite(db, tx, snap.get("inviteCode"));
      tx.delete(hostStateRef(db, sessionId));
    }
    tx.delete(ref);
  });
  return { status: "deleted" as const };
});
