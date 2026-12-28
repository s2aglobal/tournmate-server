/**
 * Emulator checks for private Open Play sessions (private-open-play-design.md
 * §13): create (flag, collections, invite code), previewInvite (signed out,
 * safe fields), joinByInvite / joinSession, invitePlayers, resetInviteLink,
 * removeSessionPlayer, waitlist + promotion, host limit and clashes across
 * both collections, every live Open Play sport (badminton, pickleball,
 * tennis; cricket refused), cancel, autoClose, revoked-code cleanup and rate
 * limits. Runs handlers directly against the Firestore emulator with a
 * demo-* project; never a real project. Rules: tools/rules-test/run-private-sessions.sh.
 *
 * Usage (from tournmate-server/functions):
 *   npm run test:emulator-private-sessions
 *
 * Exits non-zero if any case fails.
 */

import { initializeApp, getApps } from "firebase-admin/app";
import { DocumentData, FieldValue, Firestore, Timestamp, getFirestore } from "firebase-admin/firestore";

const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
if (!process.env.FIRESTORE_EMULATOR_HOST || !projectId.startsWith("demo-")) {
  console.error("Refusing to run: needs the Firestore emulator and a demo-* project (use npm run test:emulator-private-sessions).");
  process.exit(1);
}
if (getApps().length === 0) initializeApp({ projectId });

/* eslint-disable @typescript-eslint/no-var-requires */
const openPlay = require("../callables/openPlay") as typeof import("../callables/openPlay");
const priv = require("../callables/privateSessions") as typeof import("../callables/privateSessions");
const svc = require("../services/privateSessions") as typeof import("../services/privateSessions");
const autoClose = require("../triggers/autoCloseSessions") as typeof import("../triggers/autoCloseSessions");
const jobs = require("../triggers/scheduledJobs") as typeof import("../triggers/scheduledJobs");

let failures = 0;
let passes = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (ok) passes++; else failures++;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fn = { run: (req: any) => any };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(fn: Fn, uid: string | null, data: unknown, ip = "10.0.0.1"): Promise<any> {
  return await fn.run({ data, auth: uid ? { uid, token: {} } : undefined, rawRequest: { ip }, acceptsStreaming: false });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function ok(name: string, fn: Fn, uid: string | null, data: unknown, ip?: string): Promise<any> {
  try {
    const r = await call(fn, uid, data, ip);
    check(name, true);
    return r;
  } catch (e) {
    const err = e as { message?: string; code?: string; details?: { reason?: string } };
    check(name, false, `threw ${err.code ?? ""} ${err.details?.reason ?? ""} ${err.message}`);
    return null;
  }
}
async function bad(name: string, fn: Fn, uid: string | null, data: unknown, reason: string, ip?: string): Promise<void> {
  try {
    const r = await call(fn, uid, data, ip);
    check(name, false, `expected ${reason}, got ${JSON.stringify(r)}`);
  } catch (e) {
    const err = e as { message?: string; code?: string; details?: { reason?: string } };
    check(name, err.details?.reason === reason, `${err.code} ${err.details?.reason}: ${err.message}`);
  }
}

const P = (n: number) => `BBBBBBBB-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
const U = (n: number) => `uid-${n}`;
const DAY = 24 * 3600_000;
const inDays = (d: number, hour = 18) => {
  const t = new Date(Date.now() + d * DAY);
  t.setUTCHours(hour, 0, 0, 0);
  return t;
};

async function clear(db: Firestore): Promise<void> {
  for (const c of ["players", "playSessions", "privateSessions", "privateSessionInvites", "notifications", "rateLimits", "config", "matches"]) {
    const snap = await db.collection(c).get();
    for (const d of snap.docs) {
      for (const sub of await d.ref.listCollections()) {
        for (const s of (await sub.get()).docs) await s.ref.delete();
      }
      await d.ref.delete();
    }
  }
}

async function seed(db: Firestore): Promise<void> {
  for (let n = 1; n <= 12; n++) {
    await db.collection("players").doc(P(n)).set({
      name: `Player${n} Last`, firebaseUid: U(n), genderRaw: n % 2 ? "male" : "female", avatarId: `a${n}`,
      elo: 1200, streak: 0, createdAt: Timestamp.now(),
    });
  }
  // History: the host (1) has played with 2–8 (not 9–12).
  await db.collection("playSessions").doc("HIST0000-0000-0000-0000-000000000001").set({
    title: "Last week", venue: "Club", date: Timestamp.fromMillis(Date.now() - 7 * DAY), durationMinutes: 90,
    status: "completed", hostId: U(1), sportType: "badminton", gameType: "doubles", courts: 2, maxPlayers: 10,
    attendeeIds: [1, 2, 3, 4, 5, 6, 7, 8].map(P), attendeeUids: [1, 2, 3, 4, 5, 6, 7, 8].map(U), waitlistIds: [],
    createdAt: Timestamp.now(),
  });
}

const get = async (db: Firestore, c: string, id: string): Promise<DocumentData | undefined> =>
  (await db.collection(c).doc(id).get()).data();
const notes = async (db: Firestore, uid: string, type: string) =>
  (await db.collection("notifications").where("recipientId", "==", uid).where("type", "==", type).get()).docs.map((d) => d.data());

async function main(): Promise<void> {
  const db = getFirestore();
  await clear(db);
  await seed(db);

  const base = {
    title: "Tuesday Night Doubles", venue: "Austin Badminton Club", venueAddress: "1 Main St, Austin, TX 78701, USA",
    durationMinutes: 90, gameType: "doubles", sportType: "badminton", courts: 1, notes: "Bring shuttles", costPerPerson: 10,
    timeZone: "America/Chicago",
  };

  // ── Flag ──
  await bad("private create refused while config/app.privateSessions is off", openPlay.createSession, U(1),
    { ...base, date: inDays(2).toISOString(), visibility: "private" }, "PRIVATE_SESSIONS_DISABLED");
  await db.collection("config").doc("app").set({ privateSessions: true });
  await bad("unknown visibility refused", openPlay.createSession, U(1),
    { ...base, date: inDays(2).toISOString(), visibility: "secret" }, "INVALID_ARGUMENT");

  // ── Create ──
  const created = await ok("host posts a private badminton session", openPlay.createSession, U(1),
    { ...base, date: inDays(2).toISOString(), visibility: "private" });
  const sid: string = created?.sessionId;
  let code: string = created?.inviteCode;
  check("createSession returns a 10-character invite code", typeof code === "string" && code.length === 10, code);
  const s0 = await get(db, "privateSessions", sid);
  check("doc is in privateSessions", !!s0 && s0.visibility === "private");
  check("nothing in playSessions", !(await get(db, "playSessions", sid)));
  check("memberUids = [host]", JSON.stringify(s0?.memberUids) === JSON.stringify([U(1)]));
  check("capacity from the shared rule (doubles, 1 court + 2 bench = 6)", s0?.maxPlayers === 6, String(s0?.maxPlayers));
  check("invite doc maps the code", (await get(db, "privateSessionInvites", code))?.sessionId === sid);
  check("hostOnly/state created", !!(await get(db, `privateSessions/${sid}/hostOnly`, "state")));
  check("host told the session is posted", (await notes(db, U(1), "session_created")).some((n) => n.visibility === "private"));

  // ── Preview ──
  const shown = `${code.slice(0, 5)}-${code.slice(5)}`.toLowerCase();
  const pv = await ok("previewInvite works signed out (dashed, lower case)", priv.previewInvite, null, { code: shown });
  check("preview has sport, first name, spots", pv?.sport === "badminton" && pv?.hostFirstName === "Player1" && pv?.spotsLeft === 5,
    JSON.stringify(pv));
  check("preview hides notes, cost, address and attendees",
    pv && !("notes" in pv) && !("costPerPerson" in pv) && !("venueAddress" in pv) && !("attendeeIds" in pv));
  check("preview city from the address", pv?.venueCity === "Austin", pv?.venueCity);
  const pvLink = await ok("previewInvite takes a pasted link", priv.previewInvite, U(2),
    { code: `Join me! https://www.tournmate.com/invite/${code}` });
  check("memberState none for a stranger", pvLink?.memberState === "none");
  const pvHost = await ok("previewInvite as host", priv.previewInvite, U(1), { code });
  check("memberState host", pvHost?.memberState === "host");

  // ── Join ──
  await bad("joinSession without an invite is refused", openPlay.joinSession, U(2), { sessionId: sid }, "NOT_INVITED");
  const j2 = await ok("joinByInvite joins", priv.joinByInvite, U(2), { code });
  check("status joined", j2?.status === "joined" && j2?.sessionId === sid);
  const j2b = await ok("joinByInvite is idempotent", priv.joinByInvite, U(2), { code });
  check("second call still joined", j2b?.status === "joined");
  let s = await get(db, "privateSessions", sid);
  check("joiner is in memberUids and attendees", s?.memberUids.includes(U(2)) && s?.attendeeIds.includes(P(2)));
  check("host told about the join", (await notes(db, U(1), "session_joined")).length === 1);
  const pvJoined = await ok("previewInvite as member", priv.previewInvite, U(2), { code });
  check("memberState joined", pvJoined?.memberState === "joined");

  // ── In-app invites ──
  const coPlayers = await ok("listCoPlayers", priv.listCoPlayers, U(1), {});
  const coIds: string[] = (coPlayers?.players ?? []).map((p: { playerId: string }) => p.playerId);
  check("co-players are the people the host played with", coIds.includes(P(3)) && !coIds.includes(P(1)) && !coIds.includes(P(9)),
    coIds.join(","));
  check("co-players carry public fields only", coPlayers?.players?.every((p: DocumentData) => !("email" in p) && !("phone" in p)));
  await bad("only the host invites", priv.invitePlayers, U(2), { sessionId: sid, playerIds: [P(3)] }, "NOT_HOST");
  const inv = await ok("host invites a co-player and a stranger", priv.invitePlayers, U(1), { sessionId: sid, playerIds: [P(3), P(9), P(2)] });
  check("co-player invited", JSON.stringify(inv?.invited) === JSON.stringify([P(3)]));
  check("stranger skipped NOT_CO_PLAYER", inv?.skipped?.some((x: DocumentData) => x.playerId === P(9) && x.reason === "NOT_CO_PLAYER"));
  check("member skipped ALREADY_IN", inv?.skipped?.some((x: DocumentData) => x.playerId === P(2) && x.reason === "ALREADY_IN"));
  const invNote = (await notes(db, U(3), "private_session_invite"))[0];
  check("invitee notified with sessionId + visibility", invNote?.sessionId === sid && invNote?.visibility === "private"
    && String(invNote?.title).includes("🏸"), invNote?.title);
  s = await get(db, "privateSessions", sid);
  check("invitee can read (invitedUids)", s?.invitedUids.includes(U(3)) && s?.invitedPlayerIds.includes(P(3)));
  await ok("invited player joins with joinSession", openPlay.joinSession, U(3), { sessionId: sid });
  s = await get(db, "privateSessions", sid);
  check("invite cleared on join", !s?.invitedUids.includes(U(3)) && !s?.invitedPlayerIds.includes(P(3)) && s?.memberUids.includes(U(3)));

  // ── Capacity + waitlist ──
  for (const n of [4, 5, 6]) await ok(`player ${n} joins by link`, priv.joinByInvite, U(n), { code });
  const w7 = await ok("seventh player is waitlisted", priv.joinByInvite, U(7), { code });
  check("status waitlisted", w7?.status === "waitlisted");
  s = await get(db, "privateSessions", sid);
  check("waitlisted player is a member (can read)", s?.memberUids.includes(U(7)) && s?.waitlistIds.includes(P(7)));

  // ── Reset ──
  await bad("only the host resets", priv.resetInviteLink, U(2), { sessionId: sid }, "NOT_HOST");
  const reset = await ok("host resets the link", priv.resetInviteLink, U(1), { sessionId: sid });
  const oldCode = code;
  code = reset?.inviteCode;
  check("new code differs", !!code && code !== oldCode);
  await bad("old code says reset", priv.previewInvite, null, { code: oldCode }, "INVITE_RESET");
  await bad("old code can't join", priv.joinByInvite, U(8), { code: oldCode }, "INVITE_RESET");
  const pvNew = await ok("new code previews", priv.previewInvite, null, { code });
  check("full session preview: no spots, one waiting", pvNew?.spotsLeft === 0 && pvNew?.waitlistCount === 1);

  // ── Remove ──
  await bad("only the host removes", priv.removeSessionPlayer, U(2), { sessionId: sid, playerId: P(4) }, "NOT_HOST");
  const rm = await ok("host removes player 4", priv.removeSessionPlayer, U(1), { sessionId: sid, playerId: P(4) });
  check("waitlisted player 7 promoted", rm?.promotedPlayerId === P(7));
  s = await get(db, "privateSessions", sid);
  check("removed player loses read access", !s?.memberUids.includes(U(4)) && !s?.attendeeIds.includes(P(4)));
  check("promoted player now attending", s?.attendeeIds.includes(P(7)) && s?.attendeeUids.includes(U(7)) && !s?.waitlistIds.includes(P(7)));
  check("removed player told", (await notes(db, U(4), "session_removed")).length === 1);
  check("promoted player told", (await notes(db, U(7), "session_waitlist_promoted")).length === 1);
  const st = await get(db, `privateSessions/${sid}/hostOnly`, "state");
  check("removal kept host-only", st?.removedUids.includes(U(4)));
  await bad("removed player can't rejoin by link", priv.joinByInvite, U(4), { code }, "REMOVED_FROM_SESSION");
  await bad("host can't remove themselves", priv.removeSessionPlayer, U(1), { sessionId: sid, playerId: P(1) }, "INVALID_ARGUMENT");
  await ok("player 2 leaves", openPlay.leaveSession, U(2), { sessionId: sid });
  s = await get(db, "privateSessions", sid);
  check("leaver drops out of memberUids", !s?.memberUids.includes(U(2)));
  check("host told about the leave", (await notes(db, U(1), "session_left")).length === 1);
  const reinv = await ok("host re-invites the removed player", priv.invitePlayers, U(1), { sessionId: sid, playerIds: [P(4)] });
  check("re-invite accepted", reinv?.invited?.includes(P(4)));
  check("re-invite clears the removal", !(await get(db, `privateSessions/${sid}/hostOnly`, "state"))?.removedUids.includes(U(4)));
  const back = await ok("re-invited player joins by link", priv.joinByInvite, U(4), { code });
  check("re-invited player back in", back?.status === "joined");

  // ── Other sports ──
  const pick = await ok("private pickleball session", openPlay.createSession, U(8),
    { ...base, sportType: "pickleball", gameType: "doubles", courts: 2, date: inDays(3).toISOString(), visibility: "private" });
  check("pickleball capacity 2 courts x 4 + 2 = 10", (await get(db, "privateSessions", pick?.sessionId))?.maxPlayers === 10);
  const ten = await ok("private tennis singles session", openPlay.createSession, U(9),
    { ...base, sportType: "tennis", gameType: "singles", courts: 1, date: inDays(4).toISOString(), visibility: "private" });
  const tenDoc = await get(db, "privateSessions", ten?.sessionId);
  check("tennis singles capacity 1 x 2 + 2 = 4", tenDoc?.maxPlayers === 4);
  const tpv = await ok("tennis preview", priv.previewInvite, U(10), { code: ten?.inviteCode });
  check("preview carries the sport emoji", tpv?.sport === "tennis" && tpv?.sportEmoji === "🎾");
  await bad("private cricket refused like public", openPlay.createSession, U(9),
    { ...base, sportType: "cricket", date: inDays(5).toISOString(), visibility: "private" }, "SPORT_NOT_ALLOWED");

  // ── Mixed: gender rule applies ──
  const mixed = await ok("private mixed tennis session", openPlay.createSession, U(10),
    { ...base, sportType: "tennis", gameType: "mixed", courts: 1, date: inDays(6).toISOString(), visibility: "private" });
  await db.collection("players").doc(P(11)).update({ genderRaw: "" });
  await bad("mixed join needs gender", priv.joinByInvite, U(11), { code: mixed?.inviteCode }, "GENDER_REQUIRED");

  // ── Host limit + clashes across both collections ──
  await ok("host posts a public session (2 of 3)", openPlay.createSession, U(1), { ...base, date: inDays(7).toISOString() });
  await ok("host posts a public session (3 of 3)", openPlay.createSession, U(1), { ...base, date: inDays(8).toISOString() });
  await bad("4th upcoming (private) hits HOST_LIMIT across collections", openPlay.createSession, U(1),
    { ...base, date: inDays(9).toISOString(), visibility: "private" }, "HOST_LIMIT");
  const pub = await ok("public session at the same time as the private one", openPlay.createSession, U(12),
    { ...base, date: inDays(2).toISOString() });
  check("public session stays in playSessions without private fields", (await get(db, "playSessions", pub?.sessionId))?.memberUids === undefined);
  await bad("private member joining a clashing public session", openPlay.joinSession, U(3), { sessionId: pub?.sessionId }, "SESSION_CLASH");

  // ── Cancel ──
  const cx = await ok("private session to cancel", openPlay.createSession, U(5),
    { ...base, date: inDays(10).toISOString(), visibility: "private" });
  await ok("host invites before cancel", priv.invitePlayers, U(5), { sessionId: cx?.sessionId, playerIds: [P(6)] });
  await ok("player joins before cancel", priv.joinByInvite, U(7), { code: cx?.inviteCode });
  await ok("host cancels", openPlay.cancelSession, U(5), { sessionId: cx?.sessionId });
  const cxDoc = await get(db, "privateSessions", cx?.sessionId);
  check("cancelled, invites cleared, members kept", cxDoc?.status === "cancelled" && cxDoc?.invitedUids.length === 0
    && cxDoc?.memberUids.includes(U(7)));
  const cxPreview = await ok("cancelled session's link still previews", priv.previewInvite, null, { code: cx?.inviteCode });
  check("preview says cancelled, not reset", cxPreview?.status === "cancelled");
  await bad("cancelled session's link can't join", priv.joinByInvite, U(8), { code: cx?.inviteCode }, "SESSION_CLOSED");
  check("cancel notice is private", (await notes(db, U(7), "session_cancelled")).some((n) => n.visibility === "private"));
  await bad("can't reset a cancelled session", priv.resetInviteLink, U(5), { sessionId: cx?.sessionId }, "SESSION_CLOSED");

  // ── Daily invite cap (checked before writing) ──
  const beforeCap = ((await get(db, "privateSessions", sid))?.invitedUids ?? []).length;
  await db.collection("rateLimits").doc(U(1)).set(
    { invitePlayers: { windowStart: Timestamp.now(), count: svc.INVITES_PER_DAY } }, { merge: true });
  await bad("invites over the daily cap are refused", priv.invitePlayers, U(1),
    { sessionId: sid, playerIds: [P(3)] }, "RATE_LIMITED");
  check("nothing written over the cap",
    ((await get(db, "privateSessions", sid))?.invitedUids ?? []).length === beforeCap);
  await db.collection("rateLimits").doc(U(1)).set({ invitePlayers: FieldValue.delete() }, { merge: true });

  // ── Delete ──
  const del = await ok("private session to delete", openPlay.createSession, U(6),
    { ...base, date: inDays(11).toISOString(), visibility: "private" });
  await ok("host deletes", openPlay.deleteSession, U(6), { sessionId: del?.sessionId });
  check("doc and host state gone", !(await get(db, "privateSessions", del?.sessionId))
    && !(await get(db, `privateSessions/${del?.sessionId}/hostOnly`, "state")));

  // ── Auto close ──
  const pastId = "PAST0000-0000-0000-0000-000000000001";
  await db.collection("privateSessions").doc(pastId).set({
    title: "Earlier", venue: "Club", date: Timestamp.fromMillis(Date.now() - 3 * 3600_000), durationMinutes: 60,
    status: "active", hostId: U(1), sportType: "pickleball", gameType: "doubles", courts: 1, maxPlayers: 6,
    attendeeIds: [P(1), P(2)], attendeeUids: [U(1), U(2)], waitlistIds: [], visibility: "private",
    memberUids: [U(1), U(2)], invitedUids: [], invitedPlayerIds: [], createdAt: Timestamp.now(),
  });
  await autoClose.runAutoCloseSessions(db, new Date());
  check("autoCloseSessions completes private sessions", (await get(db, "privateSessions", pastId))?.status === "completed");

  // ── Revoked code cleanup ──
  await db.collection("privateSessionInvites").doc("OLDCODE001").set({
    sessionId: sid, hostUid: U(1), revokedAt: Timestamp.fromMillis(Date.now() - 31 * DAY),
  });
  const removedCodes = await jobs.deleteRevokedInvites(db, new Date());
  check("revoked codes older than 30 days deleted", removedCodes >= 1 && !(await get(db, "privateSessionInvites", "OLDCODE001")));
  check("recently revoked code kept", !!(await get(db, "privateSessionInvites", oldCode)));

  // ── Code parsing + rate limits ──
  check("normalize maps O→0 and I/L→1", svc.normalizeInviteCode("oiL23-45678") === "01123" + "45678");
  check("city from US address", priv.cityOf("100 Congress Ave, Austin, TX 78701, USA") === "Austin");
  check("city from Indian address", priv.cityOf("Road 5, Madhapur, Hyderabad, Telangana 500081, India") === "Hyderabad");
  check("city from short address", priv.cityOf("Austin Badminton Club") === "");
  check("normalize rejects junk", svc.normalizeInviteCode("hello") === null && svc.normalizeInviteCode("UUUUUUUUUU") === null);
  for (let i = 1; i <= 10; i++) {
    await bad(`bad code ${i} is INVITE_INVALID`, priv.previewInvite, null, { code: "ZZZZZZZZZZ" }, "INVITE_INVALID", "10.9.9.9");
  }
  await bad("11th bad code is RATE_LIMITED", priv.previewInvite, null, { code: "ZZZZZZZZZZ" }, "RATE_LIMITED", "10.9.9.9");
  await ok("another IP is not limited", priv.previewInvite, null, { code }, "10.9.9.8");

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
