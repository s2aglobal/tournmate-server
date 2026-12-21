import { createHash, randomBytes } from "crypto";
import { DocumentData, FieldValue, Firestore, Timestamp, Transaction } from "firebase-admin/firestore";
import { fail } from "../callables/errors";
import { PRIVATE_SESSIONS, SESSION_COLLECTIONS } from "./openPlay";
import { playerById, playerForUid } from "./identity";
import { PlayerDoc } from "../types";

/*
 * Private Open Play (private-open-play-design.md). Pure helpers and the
 * reads the private-session callables share. Nothing here is sport-specific:
 * a private session carries the same `sportType` / `gameType` / `courts`
 * as a public one, and capacity comes from the shared Open Play helpers.
 *
 * Data:
 *   privateSessions/{id}                 every playSessions field, plus
 *     visibility "private", memberUids (host + attendees + waitlist),
 *     invitedUids / invitedPlayerIds (invited in the app, not joined yet),
 *     inviteCode, inviteCodeUpdatedAt.
 *   privateSessions/{id}/hostOnly/state  removedUids, removedPlayerIds.
 *   privateSessionInvites/{code}         sessionId, hostUid, createdAt, revokedAt?
 */

export const INVITES = "privateSessionInvites";
export const HOST_ONLY = "hostOnly";
export const HOST_STATE = "state";
const RATE_LIMITS = "rateLimits";

/** Crockford base32 (no I, L, O, U). */
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const INVITE_CODE_LENGTH = 10;

/** Most invited-not-joined players a session keeps. */
export const MAX_INVITED = 100;
/** Most players one invitePlayers call may name. */
export const MAX_INVITES_PER_CALL = 30;
/** Invites a host may send per day across sessions. */
export const INVITES_PER_DAY = 60;
/** Link resets per session per day. */
export const RESETS_PER_DAY = 10;
/** previewInvite / joinByInvite calls per caller per window. */
export const INVITE_CALLS_LIMIT = 30;
export const INVITE_CALLS_WINDOW_MS = 10 * 60 * 1000;
/** Unknown codes per caller per hour before RATE_LIMITED. */
export const BAD_CODES_LIMIT = 10;
export const BAD_CODES_WINDOW_MS = 60 * 60 * 1000;
/** Co-player history the invite list looks back over. */
export const CO_PLAYER_LOOKBACK_DAYS = 180;
const CO_PLAYER_SESSIONS = 60;
const CO_PLAYER_MATCHES = 60;
export const MAX_CO_PLAYERS = 100;
/** Revoked invite docs are deleted after this long. */
export const REVOKED_CODE_TTL_MS = 30 * 24 * 3600_000;

export const DISABLED_MESSAGE = "Private sessions aren't available yet.";

/** A fresh invite code: 10 Crockford base32 characters from crypto random bytes. */
export function newInviteCode(): string {
  const bytes = randomBytes(INVITE_CODE_LENGTH);
  let out = "";
  for (let i = 0; i < INVITE_CODE_LENGTH; i++) out += CODE_ALPHABET[bytes[i] % 32];
  return out;
}

/**
 * The canonical code for what a person typed or pasted: a bare code
 * ("K7P2Q-X9MDA", any case, spaces / dashes) or an invite link
 * (https://www.tournmate.com/invite/K7P2QX9MDA, tournmate://invite/…).
 * O maps to 0 and I / L to 1. Null when it can't be a code.
 */
export function normalizeInviteCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s || s.length > 300) return null;
  const link = s.match(/invite\/([^/?#\s]+)/i);
  if (link) s = link[1];
  s = s.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (s.length !== INVITE_CODE_LENGTH) return null;
  for (const ch of s) if (!CODE_ALPHABET.includes(ch)) return null;
  return s;
}

/** "K7P2Q-X9MDA": how a code is shown to people. */
export function displayInviteCode(code: string): string {
  return code.length === INVITE_CODE_LENGTH ? `${code.slice(0, 5)}-${code.slice(5)}` : code;
}

/** `config/app.privateSessions === true`. Absent or anything else = off. */
export async function privateSessionsEnabled(db: Firestore, tx?: Transaction): Promise<boolean> {
  const ref = db.collection("config").doc("app");
  const snap = tx ? await tx.get(ref) : await ref.get();
  return snap.exists && snap.get("privateSessions") === true;
}

export async function requirePrivateSessionsEnabled(db: Firestore, tx?: Transaction): Promise<void> {
  if (!(await privateSessionsEnabled(db, tx))) {
    fail("failed-precondition", "PRIVATE_SESSIONS_DISABLED", DISABLED_MESSAGE);
  }
}

export function stringIds(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** Host + attendees + waitlist uids, as the read rule needs them. */
export function memberUidsOf(s: DocumentData): string[] {
  return stringIds(s.memberUids);
}

/**
 * Counts `amount` uses (default 1) of `key` for `subject` (a uid or `ip_<sha256>`) in a fixed
 * window and fails RATE_LIMITED past `limit`. Runs in its own transaction
 * on the server-only `rateLimits/{subject}` doc.
 */
export async function countRate(
  db: Firestore, subject: string, key: string, limit: number, windowMs: number, message: string, amount = 1,
): Promise<void> {
  const ref = db.collection(RATE_LIMITS).doc(subject);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const cur = snap.get(key) as { windowStart?: Timestamp; count?: number } | undefined;
    const now = Date.now();
    const fresh = !cur?.windowStart || now - cur.windowStart.toMillis() >= windowMs;
    const count = (fresh ? 0 : (cur?.count ?? 0)) + amount;
    if (count > limit) fail("resource-exhausted", "RATE_LIMITED", message);
    tx.set(ref, { [key]: { windowStart: fresh ? Timestamp.fromMillis(now) : cur!.windowStart, count } }, { merge: true });
  });
}

/** True when `subject` is already over `limit` for `key` in its window (no count). */
export async function overRate(db: Firestore, subject: string, key: string, limit: number, windowMs: number): Promise<boolean> {
  const snap = await db.collection(RATE_LIMITS).doc(subject).get();
  const cur = snap.get(key) as { windowStart?: Timestamp; count?: number } | undefined;
  if (!cur?.windowStart || Date.now() - cur.windowStart.toMillis() >= windowMs) return false;
  return (cur.count ?? 0) >= limit;
}

/** Rate-limit subject: the caller's uid, else a hash of their IP (signed-out web preview). */
export function rateSubject(uid: string | null, ip: unknown): string {
  if (uid) return uid;
  const raw = typeof ip === "string" && ip ? ip : "unknown";
  return `ip_${createHash("sha256").update(raw).digest("hex").slice(0, 40)}`;
}

/** Writes a new invite doc for a session (inside the caller's transaction). */
export function writeInvite(db: Firestore, tx: Transaction, code: string, sessionId: string, hostUid: string): void {
  tx.set(db.collection(INVITES).doc(code), { sessionId, hostUid, createdAt: FieldValue.serverTimestamp() });
}

export function revokeInvite(db: Firestore, tx: Transaction, code: unknown): void {
  if (typeof code !== "string" || !code) return;
  tx.set(db.collection(INVITES).doc(code), { revokedAt: FieldValue.serverTimestamp() }, { merge: true });
}

export function hostStateRef(db: Firestore, sessionId: string) {
  return db.collection(PRIVATE_SESSIONS).doc(sessionId).collection(HOST_ONLY).doc(HOST_STATE);
}

/** First name for previews: never the full name. */
export function firstName(name: unknown): string {
  if (typeof name !== "string") return "Host";
  const first = name.trim().split(/\s+/)[0];
  return first || "Host";
}

export interface CoPlayer {
  playerId: string;
  name: string;
  avatarId: string;
  photoURL: string | null;
  timesPlayed: number;
  lastPlayedAt: string;
  sports: string[];
}

function idVariants(id: string): string[] {
  return [...new Set([id, id.toUpperCase(), id.toLowerCase()])];
}

function toMillis(v: unknown): number {
  if (v instanceof Timestamp) return v.toMillis();
  if (v instanceof Date) return v.getTime();
  return 0;
}

/**
 * People the caller has played with: attendees of their Open Play
 * sessions (both collections, last 180 days, up to 60 sessions) and the
 * players on both sides of their tournament matches (up to 60). Ranked by
 * times played, then most recent; the caller and deleted players are left
 * out. `sport` narrows to one sport. Only public profile fields.
 */
export async function coPlayersFor(db: Firestore, uid: string, sport?: string | null): Promise<CoPlayer[]> {
  const me = await playerForUid(db, uid);
  if (!me) return [];
  const since = Timestamp.fromMillis(Date.now() - CO_PLAYER_LOOKBACK_DAYS * 24 * 3600_000);
  const tally = new Map<string, { times: number; last: number; sports: Set<string> }>();
  const add = (id: string, when: number, sportType: unknown) => {
    const key = id.toUpperCase();
    if (key === me.id) return;
    const t = tally.get(key) ?? { times: 0, last: 0, sports: new Set<string>() };
    t.times += 1;
    t.last = Math.max(t.last, when);
    if (typeof sportType === "string") t.sports.add(sportType);
    tally.set(key, t);
  };

  for (const collection of SESSION_COLLECTIONS) {
    const snap = await db.collection(collection)
      .where("attendeeIds", "array-contains-any", idVariants(me.id))
      .where("date", ">=", since)
      .orderBy("date", "desc")
      .limit(CO_PLAYER_SESSIONS)
      .get();
    for (const doc of snap.docs) {
      const s = doc.data();
      if (s.status === "cancelled") continue;
      if (sport && (s.sportType ?? "badminton") !== sport) continue;
      for (const id of stringIds(s.attendeeIds)) add(id, toMillis(s.date), s.sportType ?? "badminton");
    }
  }

  const uidTally = new Map<string, { times: number; last: number; sports: Set<string> }>();
  for (const side of ["teamAUids", "teamBUids"]) {
    const snap = await db.collection("matches").where(side, "array-contains", uid).limit(CO_PLAYER_MATCHES).get();
    for (const doc of snap.docs) {
      const m = doc.data();
      const matchSport = (m.sportType as string | undefined) ?? null;
      if (sport && matchSport && matchSport !== sport) continue;
      const when = toMillis(m.scheduledAt) || toMillis(m.updatedAt) || toMillis(m.createdAt);
      for (const other of [...stringIds(m.teamAUids), ...stringIds(m.teamBUids)]) {
        if (other === uid) continue;
        const t = uidTally.get(other) ?? { times: 0, last: 0, sports: new Set<string>() };
        t.times += 1;
        t.last = Math.max(t.last, when);
        if (matchSport) t.sports.add(matchSport);
        uidTally.set(other, t);
      }
    }
  }
  for (const [otherUid, t] of uidTally) {
    const p = await playerForUid(db, otherUid);
    if (!p || p.id === me.id) continue;
    const cur = tally.get(p.id) ?? { times: 0, last: 0, sports: new Set<string>() };
    cur.times += t.times;
    cur.last = Math.max(cur.last, t.last);
    t.sports.forEach((s) => cur.sports.add(s));
    tally.set(p.id, cur);
  }

  const ranked = [...tally.entries()]
    .sort((a, b) => b[1].times - a[1].times || b[1].last - a[1].last)
    .slice(0, MAX_CO_PLAYERS * 2);
  const out: CoPlayer[] = [];
  for (const [id, t] of ranked) {
    if (out.length >= MAX_CO_PLAYERS) break;
    const p = await playerById(db, id);
    if (!p || !p.data.firebaseUid) continue;
    const d: PlayerDoc = p.data;
    out.push({
      playerId: p.id,
      name: d.name || "Player",
      avatarId: d.avatarId || "",
      photoURL: d.photoURL ?? null,
      timesPlayed: t.times,
      lastPlayedAt: new Date(t.last || 0).toISOString(),
      sports: [...t.sports],
    });
  }
  return out;
}
