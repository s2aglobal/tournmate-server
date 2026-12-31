import { onCall } from "firebase-functions/v2/https";
import { DocumentData, FieldValue, Firestore, Timestamp, getFirestore } from "firebase-admin/firestore";
import { fail } from "./errors";
import { CALLABLE_OPTS, Data, dataOf, formatWhen, requirePlayer, requireString, requireUid } from "./shared";
import { attendeeUidsWithPromoted, joinPeopleInTx, joinResponse, notifyHostOfJoins, notifyPromotedPlayers, promoteWaitlisted, sessionData } from "./openPlay";
import { audienceOf, familyKidIds, kidParent, resolveJoinPeople } from "../services/familySessions";
import { accountUidFor, isJunior } from "../services/family";
import { PRIVATE_SESSIONS, sessionCapacity, sessionWindow } from "../services/openPlay";
import { PlayerRef, playerById, playerForUid, sameId } from "../services/identity";
import { notifyPlayer } from "../services/notifyPlayer";
import {
  BAD_CODES_LIMIT, BAD_CODES_WINDOW_MS, INVITES, INVITES_PER_DAY, INVITE_CALLS_LIMIT, INVITE_CALLS_WINDOW_MS,
  MAX_INVITED, MAX_INVITES_PER_CALL, RESETS_PER_DAY, countRate, coPlayersFor, firstName, hostStateRef,
  newInviteCode, normalizeInviteCode, overRate, rateSubject, revokeInvite, stringIds, writeInvite,
} from "../services/privateSessions";
import { isSportType, parseSportType, sportEmoji } from "../types";

/*
 * Private Open Play callables (private-open-play-design.md §6). Every check
 * and write is in one transaction; notifications go out after commit.
 * Nothing here depends on the sport: the session's sportType, gameType and
 * courts drive capacity exactly as for public sessions.
 *
 * Error reasons: INVITE_INVALID, INVITE_RESET, REMOVED_FROM_SESSION,
 * NOT_INVITED, NOT_HOST, SESSION_CLOSED, INVITE_LIMIT, RATE_LIMITED, plus
 * the joinSession reasons.
 */

const DAY_MS = 24 * 3600_000;
const RATE_MESSAGE = "Too many tries. Try again in a few minutes.";
const RESET_MESSAGE = "This invite link was reset. Ask the host for the new one.";
const INVALID_MESSAGE = "That invite code doesn't match a session. Check it and try again.";

interface ResolvedInvite {
  code: string;
  sessionId: string;
  /** The code was revoked (reset, cancel or delete). */
  revoked: boolean;
}

const CANCELLED_MESSAGE = "The host cancelled this session.";

/**
 * Looks up an invite code (rate-limited per caller). Unknown codes count
 * toward a stricter failed-code limit so codes can't be guessed. A revoked
 * code is returned with `revoked: true`; callers turn it into INVITE_RESET,
 * or "cancelled" when the session itself was cancelled.
 */
async function resolveInvite(db: Firestore, raw: unknown, subject: string): Promise<ResolvedInvite> {
  if (await overRate(db, subject, "badInviteCode", BAD_CODES_LIMIT, BAD_CODES_WINDOW_MS)) {
    fail("resource-exhausted", "RATE_LIMITED", RATE_MESSAGE);
  }
  await countRate(db, subject, "inviteCalls", INVITE_CALLS_LIMIT, INVITE_CALLS_WINDOW_MS, RATE_MESSAGE);
  const code = normalizeInviteCode(raw);
  const snap = code ? await db.collection(INVITES).doc(code).get() : null;
  if (!code || !snap || !snap.exists) {
    await countRate(db, subject, "badInviteCode", BAD_CODES_LIMIT + 1, BAD_CODES_WINDOW_MS, RATE_MESSAGE);
    fail("not-found", "INVITE_INVALID", INVALID_MESSAGE);
  }
  return { code, sessionId: snap.get("sessionId") as string, revoked: Boolean(snap.get("revokedAt")) };
}

type MemberState = "none" | "invited" | "joined" | "waitlisted" | "host" | "removed";

function memberStateOf(s: DocumentData, uid: string | null, me: PlayerRef | null, removed: string[]): MemberState {
  if (!uid) return "none";
  if (s.hostId === uid) return "host";
  if (me && stringIds(s.attendeeIds).some((id) => sameId(id, me.id))) return "joined";
  if (me && stringIds(s.waitlistIds).some((id) => sameId(id, me.id))) return "waitlisted";
  if (removed.includes(uid)) return "removed";
  if (stringIds(s.invitedUids).includes(uid)) return "invited";
  return "none";
}

/**
 * City from a one-line address: "1 Main St, Austin, TX 78701, USA" -> "Austin".
 * Drops a trailing country (no digits), then takes the part before the
 * "state + postcode" part. Empty when there's nothing sensible.
 */
export function cityOf(address: unknown): string {
  if (typeof address !== "string") return "";
  const parts = address.split(",").map((x) => x.trim()).filter(Boolean);
  if (parts.length > 2 && !/\d/.test(parts[parts.length - 1])) parts.pop();
  if (parts.length < 2) return "";
  const city = parts[parts.length - 2];
  return /\d/.test(city) ? "" : city;
}

/** Session fields safe to show anyone holding the link: no attendee names, address, notes or cost. */
async function previewOf(db: Firestore, sessionId: string, s: DocumentData, memberState: MemberState): Promise<Data> {
  const host = await playerForUid(db, s.hostId);
  const capacity = sessionCapacity(s);
  const attendees = stringIds(s.attendeeIds).length;
  const start = sessionWindow(s).start;
  const sport = parseSportType(s.sportType ?? "badminton");
  const venueCity = cityOf(s.venueAddress);
  return {
    sessionId,
    sport,
    sportEmoji: sportEmoji(sport),
    title: s.title || "Open Play",
    date: start.toISOString(),
    dateLabel: formatWhen(start, s.timeZone),
    durationMinutes: typeof s.durationMinutes === "number" ? s.durationMinutes : null,
    timeZone: s.timeZone ?? null,
    gameType: s.gameType ?? "any",
    skillLevel: s.skillLevel ?? "allLevels",
    venue: s.venue || "",
    venueCity,
    hostFirstName: firstName(host?.data.name),
    hostAvatarId: host?.data.avatarId ?? "",
    hostPhotoURL: host?.data.photoURL ?? null,
    spotsLeft: Math.max(0, capacity - attendees),
    capacity,
    waitlistCount: stringIds(s.waitlistIds).length,
    status: (s.status ?? "active") === "active" && start.getTime() <= Date.now() ? "started" : (s.status ?? "active"),
    memberState,
    // My Family: who it's for, so the invite view can offer "Who's playing?".
    audience: audienceOf(s),
    ageMin: typeof s.ageMin === "number" ? s.ageMin : null,
    ageMax: typeof s.ageMax === "number" ? s.ageMax : null,
  };
}

async function removedUidsOf(db: Firestore, sessionId: string): Promise<string[]> {
  const snap = await hostStateRef(db, sessionId).get();
  return stringIds(snap.get("removedUids"));
}

// ─── previewInvite ──────────────────────────────────────

/**
 * previewInvite({ code }) -> preview fields + memberState. Works signed out
 * (the web invite page); rate-limited per uid, or per hashed IP when
 * signed out.
 */
export const previewInvite = onCall(CALLABLE_OPTS, async (req) => {
  const uid = req.auth?.uid ?? null;
  const db = getFirestore();
  const subject = rateSubject(uid, req.rawRequest?.ip);
  const { code, sessionId, revoked } = await resolveInvite(db, dataOf(req).code, subject);
  const snap = await db.collection(PRIVATE_SESSIONS).doc(sessionId).get();
  if (!snap.exists) {
    fail(revoked ? "failed-precondition" : "not-found", revoked ? "INVITE_RESET" : "INVITE_INVALID",
      revoked ? RESET_MESSAGE : INVALID_MESSAGE);
  }
  const s = snap.data()!;
  // A cancelled session revokes its code: show "cancelled", not "link reset".
  const cancelled = s.status === "cancelled" && s.inviteCode === code;
  if ((revoked && !cancelled) || s.inviteCode !== code) fail("failed-precondition", "INVITE_RESET", RESET_MESSAGE);
  const me = uid ? await playerForUid(db, uid) : null;
  const removed = uid ? await removedUidsOf(db, sessionId) : [];
  return previewOf(db, sessionId, s, memberStateOf(s, uid, me, removed));
});

// ─── joinByInvite ───────────────────────────────────────

/**
 * joinByInvite({ code, forPlayerIds? }) -> { sessionId, status, results }.
 * `forPlayerIds`: "Who's playing?" (the caller and/or their kids), same rules as joinSession.
 * Same checks as joinSession, plus INVITE_INVALID / INVITE_RESET and
 * REMOVED_FROM_SESSION. Idempotent: someone already in gets their status.
 */
export const joinByInvite = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const { code, sessionId, revoked } = await resolveInvite(db, dataOf(req).code, uid);
  const ref = db.collection(PRIVATE_SESSIONS).doc(sessionId);

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) fail("not-found", "INVITE_INVALID", INVALID_MESSAGE);
    const s = snap.data()!;
    if (s.inviteCode !== code) fail("failed-precondition", "INVITE_RESET", RESET_MESSAGE);
    if (s.status === "cancelled") fail("failed-precondition", "SESSION_CLOSED", CANCELLED_MESSAGE);
    if (revoked) fail("failed-precondition", "INVITE_RESET", RESET_MESSAGE);
    const { me, people } = await resolveJoinPeople(db, uid, dataOf(req).forPlayerIds, tx, dataOf(req).timeZone);
    const state = await tx.get(hostStateRef(db, sessionId));
    const removedIds = stringIds(state.get("removedPlayerIds"));
    if (stringIds(state.get("removedUids")).includes(uid)
        || people.some((p) => removedIds.some((id) => sameId(id, p.player.id)))) {
      fail("permission-denied", "REMOVED_FROM_SESSION", "The host removed you from this session.");
    }
    return joinPeopleInTx(db, tx, ref, sessionId, s, me, people, uid);
  });
  await notifyHostOfJoins(db, sessionId, result.session, result.results);
  return { sessionId, ...joinResponse(result.results) };
});

// ─── resetInviteLink ────────────────────────────────────

/** resetInviteLink({ sessionId }) -> { inviteCode }. Host only; the old link stops working. */
export const resetInviteLink = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const sessionId = requireString(dataOf(req), "sessionId", 64).toUpperCase();
  const ref = db.collection(PRIVATE_SESSIONS).doc(sessionId);
  const pre = await ref.get();
  if (!pre.exists) fail("not-found", "NOT_FOUND", "This session no longer exists.");
  if (pre.get("hostId") !== uid) fail("permission-denied", "NOT_HOST", "Only the host can reset the invite link.");
  await countRate(db, `reset_${sessionId}`, "resetInviteLink", RESETS_PER_DAY, DAY_MS,
    "You've reset this link a lot today. Try again tomorrow.");
  const code = newInviteCode();

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) fail("not-found", "NOT_FOUND", "This session no longer exists.");
    const s = snap.data()!;
    if (s.hostId !== uid) fail("permission-denied", "NOT_HOST", "Only the host can reset the invite link.");
    if ((s.status ?? "active") !== "active") fail("failed-precondition", "SESSION_CLOSED", "This session is no longer active.");
    revokeInvite(db, tx, s.inviteCode);
    writeInvite(db, tx, code, sessionId, uid);
    tx.update(ref, { inviteCode: code, inviteCodeUpdatedAt: Timestamp.now() });
  });
  return { inviteCode: code };
});

// ─── listCoPlayers ──────────────────────────────────────

/** listCoPlayers({ sport? }) -> { players: CoPlayer[] } (≤100): people the caller has played with. */
export const listCoPlayers = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const d = dataOf(req);
  let sport: string | null = null;
  if (d.sport !== undefined && d.sport !== null) {
    if (!isSportType(d.sport)) fail("invalid-argument", "INVALID_ARGUMENT", "Unknown sport.");
    sport = d.sport;
  }
  await requirePlayer(db, uid);
  return { players: await coPlayersFor(db, uid, sport) };
});

// ─── invitePlayers ──────────────────────────────────────

/**
 * invitePlayers({ sessionId, playerIds (≤30) }) -> { invited, skipped: [{ playerId, reason }] }.
 * Host only. Each player must be someone the host has played with
 * (NOT_CO_PLAYER skip); players already in are skipped. Re-inviting a
 * removed player clears the removal. Each invitee gets a
 * `private_session_invite` notification.
 */
export const invitePlayers = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const d = dataOf(req);
  const sessionId = requireString(d, "sessionId", 64).toUpperCase();
  const raw = d.playerIds;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_INVITES_PER_CALL
      || raw.some((x) => typeof x !== "string" || x.length === 0 || x.length > 64)) {
    fail("invalid-argument", "INVALID_ARGUMENT", `Pick between 1 and ${MAX_INVITES_PER_CALL} players.`);
  }
  const wanted = [...new Set((raw as string[]).map((x) => x.toUpperCase()))];
  const ref = db.collection(PRIVATE_SESSIONS).doc(sessionId);
  const pre = await ref.get();
  if (!pre.exists) fail("not-found", "NOT_FOUND", "This session no longer exists.");
  if (pre.get("hostId") !== uid) fail("permission-denied", "NOT_HOST", "Only the host can invite players.");

  const coPlayers = new Set((await coPlayersFor(db, uid)).map((p) => p.playerId));
  const skipped: Array<{ playerId: string; reason: string }> = [];
  const candidates: PlayerRef[] = [];
  for (const id of wanted) {
    if (!coPlayers.has(id)) { skipped.push({ playerId: id, reason: "NOT_CO_PLAYER" }); continue; }
    const p = await playerById(db, id);
    if (!p || !p.data.firebaseUid) { skipped.push({ playerId: id, reason: "NOT_FOUND" }); continue; }
    candidates.push(p);
  }

  // Daily cap per host (INVITES_PER_DAY), checked before anything is written.
  if (candidates.length > 0) {
    await countRate(db, uid, "invitePlayers", INVITES_PER_DAY, DAY_MS,
      "You've sent a lot of invites today. Try again tomorrow.", candidates.length);
  }

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) fail("not-found", "NOT_FOUND", "This session no longer exists.");
    const s = snap.data()!;
    if (s.hostId !== uid) fail("permission-denied", "NOT_HOST", "Only the host can invite players.");
    const { start } = sessionWindow(s);
    if ((s.status ?? "active") !== "active" || start.getTime() <= Date.now()) {
      fail("failed-precondition", "SESSION_CLOSED", "This session has already started or is no longer open.");
    }
    const stateRef = hostStateRef(db, sessionId);
    const state = await tx.get(stateRef);
    const invitedUids = stringIds(s.invitedUids);
    const invitedIds = stringIds(s.invitedPlayerIds);
    let removedUids = stringIds(state.get("removedUids"));
    let removedIds = stringIds(state.get("removedPlayerIds"));
    const inSession = [...stringIds(s.attendeeIds), ...stringIds(s.waitlistIds)];
    const invited: PlayerRef[] = [];
    for (const p of candidates) {
      const pUid = p.data.firebaseUid!;
      if (inSession.some((id) => sameId(id, p.id)) || pUid === s.hostId) {
        skipped.push({ playerId: p.id, reason: "ALREADY_IN" }); continue;
      }
      if (invitedUids.includes(pUid)) { skipped.push({ playerId: p.id, reason: "ALREADY_INVITED" }); continue; }
      if (invitedUids.length >= MAX_INVITED) { skipped.push({ playerId: p.id, reason: "INVITE_LIMIT" }); continue; }
      invitedUids.push(pUid);
      invitedIds.push(p.id);
      removedUids = removedUids.filter((u) => u !== pUid);
      removedIds = removedIds.filter((id) => !sameId(id, p.id));
      invited.push(p);
    }
    if (invited.length > 0) {
      tx.update(ref, { invitedUids, invitedPlayerIds: invitedIds });
      tx.set(stateRef, { removedUids, removedPlayerIds: removedIds }, { merge: true });
    }
    return { invited, session: s };
  });

  const host = await playerForUid(db, uid);
  const s = result.session;
  const sport = parseSportType(s.sportType ?? "badminton");
  for (const p of result.invited) {
    await notifyPlayer(db, p.data, {
      type: "private_session_invite",
      title: `${firstName(host?.data.name)} invited you to play ${sportEmoji(sport)}`,
      body: `${s.title || "Open Play"} · ${formatWhen(sessionWindow(s).start, s.timeZone)} at ${s.venue || "the venue"}`,
      data: sessionData(sessionId, s),
    });
  }
  return { invited: result.invited.map((p) => p.id), skipped };
});

// ─── removeSessionPlayer ────────────────────────────────

/**
 * removeSessionPlayer({ sessionId, playerId }) -> { status: "removed", promotedPlayerId? }.
 * Host only, private sessions only. Takes the player off attendees, the
 * waitlist or the invite list, blocks them rejoining by link, promotes the
 * first waitlisted player who fits, and tells the removed player.
 */
export const removeSessionPlayer = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const d = dataOf(req);
  const sessionId = requireString(d, "sessionId", 64).toUpperCase();
  const playerId = requireString(d, "playerId", 64).toUpperCase();
  const ref = db.collection(PRIVATE_SESSIONS).doc(sessionId);
  const target = await playerById(db, playerId);
  if (!target) fail("not-found", "NOT_FOUND", "That player no longer exists.");

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) fail("not-found", "NOT_FOUND", "This session no longer exists.");
    const s = snap.data()!;
    if (s.hostId !== uid) fail("permission-denied", "NOT_HOST", "Only the host can remove players.");
    // A kid's account is their parent's.
    const targetUid = (await accountUidFor(db, target.data, target.id, tx)) ?? null;
    if (targetUid === uid && !isJunior(target.data)) {
      fail("invalid-argument", "INVALID_ARGUMENT", "You can't remove yourself. Cancel the session instead.");
    }
    const stateRef = hostStateRef(db, sessionId);
    const state = await tx.get(stateRef);
    const kidParentId = isJunior(target.data) ? (await kidParent(db, target.id, tx))?.playerId ?? null : null;
    const familyKids = isJunior(target.data) && targetUid ? await familyKidIds(db, targetUid, tx) : new Set<string>();

    const attendees = stringIds(s.attendeeIds);
    const waitlist = stringIds(s.waitlistIds);
    const attending = attendees.some((id) => sameId(id, playerId));
    const waiting = waitlist.some((id) => sameId(id, playerId));
    const invited = stringIds(s.invitedPlayerIds).some((id) => sameId(id, playerId));
    if (!attending && !waiting && !invited) {
      fail("failed-precondition", "NOT_PARTICIPANT", "That player isn't in this session.");
    }
    const remaining = attendees.filter((id) => !sameId(id, playerId));
    const remainingWaitlist = waitlist.filter((id) => !sameId(id, playerId));
    const promoted = attending
      ? (await promoteWaitlisted(db, tx, sessionId, s, remaining, remainingWaitlist))[0] ?? null
      : null;

    const update: DocumentData = {
      attendeeIds: promoted ? [...remaining, promoted.id] : remaining,
      waitlistIds: promoted ? remainingWaitlist.filter((id) => id !== promoted.id) : remainingWaitlist,
      invitedPlayerIds: stringIds(s.invitedPlayerIds).filter((id) => !sameId(id, playerId)),
    };
    if (targetUid) {
      // Removing a kid blocks that kid only; the parent (and siblings) stay.
      const kid = isJunior(target.data);
      const familyLeft = kid
        ? [...update.attendeeIds as string[], ...update.waitlistIds as string[]].some((id) =>
          sameId(id, kidParentId ?? "") || familyKids.has(id.toUpperCase()))
        : false;
      let uids = stringIds(s.attendeeUids);
      if (!familyLeft) uids = uids.filter((u) => u !== targetUid);
      update.attendeeUids = attendeeUidsWithPromoted(uids, promoted ? [promoted] : []);
      if (!kid) {
        update.memberUids = stringIds(s.memberUids).filter((u) => u !== targetUid);
        update.invitedUids = stringIds(s.invitedUids).filter((u) => u !== targetUid);
      }
      tx.set(stateRef, {
        removedUids: kid ? stringIds(state.get("removedUids")) : [...new Set([...stringIds(state.get("removedUids")), targetUid])],
        removedPlayerIds: [...new Set([...stringIds(state.get("removedPlayerIds")), target.id])],
      }, { merge: true });
    }
    update.updatedAt = FieldValue.serverTimestamp();
    tx.update(ref, update);
    return { session: s, promoted, wasIn: attending || waiting };
  });

  if (result.wasIn) {
    await notifyPlayer(db, target.data, {
      type: "session_removed",
      title: "Removed from session",
      body: `The host removed you from "${result.session.title || "Open Play"}".`,
      data: sessionData(sessionId, result.session),
    }, target.id);
  }
  if (result.promoted) {
    await notifyPromotedPlayers(db, sessionId, result.session, [result.promoted]);
  }
  return result.promoted
    ? { status: "removed" as const, promotedPlayerId: result.promoted.id }
    : { status: "removed" as const };
});
