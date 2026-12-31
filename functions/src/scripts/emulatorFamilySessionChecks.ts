/**
 * Emulator checks for My Family, slice 3 (family-design.md §8.4, §10):
 * session audiences on createSession, "Who's playing?" on joinSession and
 * joinByInvite, the audience matrix (KIDS_SESSION, KIDS_NOT_ALLOWED,
 * NEEDS_FAMILY_ADULT, AGE_OUT_OF_RANGE, ADULTS_ONLY, ADULT_REQUIRED),
 * siblings with waitlist overflow, promotion order (a kid only moves up
 * once their parent is in), leaving (a kid alone, the last adult taking the
 * kids), notifications routed to the parent, removing a kid from a private
 * session, removeKid leaving sessions, and old-app single joins.
 * Runs handlers directly against the Firestore emulator with a demo-*
 * project; never a real project.
 *
 * Usage (from tournmate-server/functions):
 *   npm run test:emulator-family-sessions
 *
 * Exits non-zero if any case fails.
 */

import { initializeApp, getApps } from "firebase-admin/app";
import { DocumentData, Firestore, Timestamp, getFirestore } from "firebase-admin/firestore";

const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
if (!process.env.FIRESTORE_EMULATOR_HOST || !projectId.startsWith("demo-")) {
  console.error("Refusing to run: needs the Firestore emulator and a demo-* project (use npm run test:emulator-family-sessions).");
  process.exit(1);
}
if (getApps().length === 0) initializeApp({ projectId });

/* eslint-disable @typescript-eslint/no-var-requires */
const family = require("../callables/family") as typeof import("../callables/family");
const op = require("../callables/openPlay") as typeof import("../callables/openPlay");
const priv = require("../callables/privateSessions") as typeof import("../callables/privateSessions");
const fs = require("../services/familySessions") as typeof import("../services/familySessions");

let failures = 0;
let passes = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (ok) passes++; else failures++;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fn = { run: (req: any) => any };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(fn: Fn, uid: string | null, data: unknown): Promise<any> {
  return await fn.run({ data, auth: uid ? { uid, token: {} } : undefined, rawRequest: { ip: "10.0.0.1" }, acceptsStreaming: false });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function ok(name: string, fn: Fn, uid: string | null, data: unknown): Promise<any> {
  try {
    const r = await call(fn, uid, data);
    check(name, true);
    return r;
  } catch (e) {
    const err = e as { message?: string; code?: string; details?: { reason?: string } };
    check(name, false, `threw ${err.code ?? ""} ${err.details?.reason ?? ""} ${err.message}`);
    return null;
  }
}
async function bad(name: string, fn: Fn, uid: string | null, data: unknown, reason: string): Promise<void> {
  try {
    const r = await call(fn, uid, data);
    check(name, false, `expected ${reason}, got ${JSON.stringify(r)}`);
  } catch (e) {
    const err = e as { message?: string; code?: string; details?: { reason?: string } };
    check(name, err.details?.reason === reason, `${err.code} ${err.details?.reason}: ${err.message}`);
  }
}

const P = (n: number) => `DDDDDDDD-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
const U = (n: number) => `uid-${n}`;
const YEAR = new Date().getUTCFullYear();
const dobYearsAgo = (years: number) => Timestamp.fromDate(new Date(Date.UTC(YEAR - years, 0, 1)));
/** Noon UTC, `days` from now: every session gets its own day so nobody clashes. */
const dayAt = (days: number) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + days, 12)).toISOString();

async function clear(db: Firestore): Promise<void> {
  for (const c of ["players", "playerPrivate", "familyMembers", "notifications", "rateLimits", "config", "playSessions", "privateSessions", "privateSessionInvites"]) {
    for (const d of (await db.collection(c).get()).docs) await d.ref.delete();
  }
}

async function seed(db: Firestore): Promise<void> {
  // 1: parent Priya; 2: parent Sam; 3: 16-year-old; 4: adult without a DOB; 5–9: hosts.
  const people: [number, string, Timestamp | null][] = [
    [1, "Priya Rao", dobYearsAgo(38)], [2, "Sam Lee", dobYearsAgo(41)], [3, "Teen Kid", dobYearsAgo(16)], [4, "No Dob", null],
    [5, "Coach Ana", dobYearsAgo(30)], [6, "Host Ben", dobYearsAgo(33)], [7, "Host Cal", dobYearsAgo(45)],
    [8, "Host Dee", dobYearsAgo(29)], [9, "Host Eli", dobYearsAgo(50)],
  ];
  for (const [n, name, dob] of people) {
    await db.collection("players").doc(P(n)).set({
      name, firebaseUid: U(n), genderRaw: "female", avatarId: "flame", elo: 1200, streak: 0, email: "", createdAt: Timestamp.now(),
    });
    if (dob) await db.collection("playerPrivate").doc(P(n)).set({ firebaseUid: U(n), dateOfBirth: dob });
  }
}

const get = async (db: Firestore, c: string, id: string): Promise<DocumentData | undefined> =>
  (await db.collection(c).doc(id).get()).data();
const ids = (v: unknown): string[] => (Array.isArray(v) ? v : []);
const inList = (v: unknown, id: string) => ids(v).some((x) => x.toUpperCase() === id.toUpperCase());

async function main(): Promise<void> {
  const db = getFirestore();
  await clear(db);
  await seed(db);
  await db.collection("config").doc("app").set({ family: true, privateSessions: true });

  const kid = { birthYear: YEAR - 10, sports: ["badminton"], level: "learning", avatarId: "shuttlecock", consent: true };
  const mayaId: string = (await ok("Priya adds Maya (10)", family.addKid, U(1), { ...kid, nickname: "Maya" }))?.playerId ?? "";
  const leoId: string = (await ok("Priya adds Leo (6)", family.addKid, U(1), { ...kid, nickname: "Leo", birthYear: YEAR - 6 }))?.playerId ?? "";
  const avaId: string = (await ok("Sam adds Ava (9)", family.addKid, U(2), { ...kid, nickname: "Ava", birthYear: YEAR - 9 }))?.playerId ?? "";

  const base = { venue: "Riverside Courts", sportType: "badminton", gameType: "any", courts: 1, durationMinutes: 60 };

  // ── pure helpers ──
  check("badminton 8–12 → u13", fs.derivedAgeGroup("badminton", 12) === "u13");
  check("badminton 15–17 → u19", fs.derivedAgeGroup("badminton", 17) === "u19");
  check("pickleball 6–10 → u12", fs.derivedAgeGroup("pickleball", 10) === "u12");
  check("tennis 14–16 → u16", fs.derivedAgeGroup("tennis", 16) === "u16");
  check("missing audience = everyone", fs.audienceOf({}) === "everyone" && fs.audienceOf({ audience: "odd" }) === "everyone");

  // ── createSession audiences ──
  await bad("audience typo", op.createSession, U(5), { ...base, date: dayAt(2), audience: "teens" }, "INVALID_ARGUMENT");
  await bad("kids without ages", op.createSession, U(5), { ...base, date: dayAt(2), audience: "kids" }, "INVALID_ARGUMENT");
  await bad("kids range under 3 ages", op.createSession, U(5), { ...base, date: dayAt(2), audience: "kids", ageMin: 8, ageMax: 9 }, "INVALID_ARGUMENT");
  await bad("kids age below 4", op.createSession, U(5), { ...base, date: dayAt(2), audience: "kids", ageMin: 3, ageMax: 8 }, "INVALID_ARGUMENT");
  await bad("ages on a family session", op.createSession, U(5), { ...base, date: dayAt(2), audience: "family", ageMin: 8, ageMax: 12 }, "INVALID_ARGUMENT");
  await bad("bad hostLabel", op.createSession, U(5), { ...base, date: dayAt(2), audience: "family", hostLabel: "boss" }, "INVALID_ARGUMENT");
  await bad("kids host without a DOB", op.createSession, U(4), { ...base, date: dayAt(2), audience: "kids", ageMin: 8, ageMax: 12 }, "ADULT_REQUIRED");
  await bad("kids host aged 16", op.createSession, U(3), { ...base, date: dayAt(2), audience: "kids", ageMin: 8, ageMax: 12 }, "ADULT_REQUIRED");
  await db.collection("config").doc("app").set({ family: false, privateSessions: true });
  await bad("family audience with the flag off", op.createSession, U(5), { ...base, date: dayAt(2), audience: "family" }, "FAMILY_DISABLED");
  await db.collection("config").doc("app").set({ family: true, privateSessions: true });

  const kidsRes = await ok("coach creates a kids session (8–12)", op.createSession, U(5),
    { ...base, title: "Junior clinic", date: dayAt(2), audience: "kids", ageMin: 8, ageMax: 12, hostLabel: "coach" });
  const kidsId: string = kidsRes?.sessionId ?? "";
  const kidsDoc = await get(db, "playSessions", kidsId);
  check("kids session: host isn't an attendee", ids(kidsDoc?.attendeeIds).length === 0 && ids(kidsDoc?.attendeeUids).length === 0);
  check("kids session: fields stored", kidsDoc?.audience === "kids" && kidsDoc?.ageMin === 8 && kidsDoc?.ageMax === 12 &&
    kidsDoc?.parentOnSite === true && kidsDoc?.hostLabel === "coach");
  check("kids session: preferredAgeGroup derived for old apps", kidsDoc?.preferredAgeGroup === "u13", String(kidsDoc?.preferredAgeGroup));

  const famId: string = (await ok("host creates a family session", op.createSession, U(6),
    { ...base, title: "Family hit", date: dayAt(3), audience: "family", gameType: "singles" }))?.sessionId ?? "";
  const famDoc = await get(db, "playSessions", famId);
  check("family session: host attends", inList(famDoc?.attendeeIds, P(6)) && famDoc?.audience === "family" && famDoc?.maxPlayers === 4);
  const adultsId: string = (await ok("host creates an adults session", op.createSession, U(7),
    { ...base, title: "Adults only", date: dayAt(4), audience: "adults" }))?.sessionId ?? "";
  const everyoneId: string = (await ok("old-style session (no audience)", op.createSession, U(8),
    { ...base, title: "Drop-in", date: dayAt(5) }))?.sessionId ?? "";
  check("no audience field written for everyone", (await get(db, "playSessions", everyoneId))?.audience === undefined);

  // ── joinSession: kids ──
  await bad("adult joining a kids session (old app)", op.joinSession, U(1), { sessionId: kidsId }, "KIDS_SESSION");
  await bad("Leo (6) is too young for 8–12", op.joinSession, U(1), { sessionId: kidsId, forPlayerIds: [leoId] }, "AGE_OUT_OF_RANGE");
  await bad("another parent can't sign up Maya", op.joinSession, U(2), { sessionId: kidsId, forPlayerIds: [mayaId] }, "NOT_YOUR_KID");
  await bad("parent + kid on a kids session", op.joinSession, U(1), { sessionId: kidsId, forPlayerIds: [P(1), mayaId] }, "KIDS_SESSION");
  const j1 = await ok("Maya joins the kids session", op.joinSession, U(1), { sessionId: kidsId, forPlayerIds: [mayaId] });
  check("per-person result + old status", j1?.status === "joined" && j1?.results?.[0]?.playerId === mayaId && j1?.results?.[0]?.status === "joined");
  const j1b = await ok("joining again is a no-op", op.joinSession, U(1), { sessionId: kidsId, forPlayerIds: [mayaId] });
  check("repeat join keeps the status", j1b?.status === "joined");
  let k = await get(db, "playSessions", kidsId);
  check("kid id attends, parent uid in attendeeUids once", inList(k?.attendeeIds, mayaId) && ids(k?.attendeeUids).filter((u) => u === U(1)).length === 1);
  await ok("Sam signs up Ava too", op.joinSession, U(2), { sessionId: kidsId, forPlayerIds: [avaId] });
  // AGE_LOCKED: no birth-year change while in an upcoming Kids & juniors session.
  await bad("Maya's birth year locked while in a kids session", family.updateKid, U(1), { playerId: mayaId, birthYear: YEAR - 11 }, "AGE_LOCKED");
  await ok("same birth year again is fine", family.updateKid, U(1), { playerId: mayaId, birthYear: YEAR - 10 });
  await ok("Leo (not in age-limited sessions) can change birth year", family.updateKid, U(1), { playerId: leoId, birthYear: YEAR - 7 });
  await ok("Leo's birth year back", family.updateKid, U(1), { playerId: leoId, birthYear: YEAR - 6 });
  await bad("kids session fields lock once a kid is in", op.updateSession, U(5), { sessionId: kidsId, venue: "Elsewhere" }, "FIELDS_LOCKED");

  // ── joinSession: everyone / adults ──
  await bad("kid on an everyone session fails the whole call", op.joinSession, U(1), { sessionId: everyoneId, forPlayerIds: [P(1), mayaId] }, "KIDS_NOT_ALLOWED");
  check("…and nobody was added", !inList((await get(db, "playSessions", everyoneId))?.attendeeIds, P(1)));
  const legacy = await ok("old-app single join still works", op.joinSession, U(2), { sessionId: everyoneId });
  check("old-app response keeps status", legacy?.status === "joined" && legacy?.results?.length === 1);
  await bad("16-year-old on an adults session", op.joinSession, U(3), { sessionId: adultsId }, "ADULT_REQUIRED");
  await bad("no-DOB adult on an adults session", op.joinSession, U(4), { sessionId: adultsId }, "ADULT_REQUIRED");
  await bad("kid on an adults session", op.joinSession, U(1), { sessionId: adultsId, forPlayerIds: [mayaId] }, "ADULTS_ONLY");
  await ok("adult with a DOB joins the adults session", op.joinSession, U(1), { sessionId: adultsId });

  // ── joinSession: family (singles, 1 court = 4 spots; host is 1) ──
  await bad("kid alone on a family session", op.joinSession, U(1), { sessionId: famId, forPlayerIds: [mayaId] }, "NEEDS_FAMILY_ADULT");
  await ok("Sam joins the family session", op.joinSession, U(2), { sessionId: famId });
  const fj = await ok("Priya joins with Maya and Leo (list: kids first)", op.joinSession, U(1), { sessionId: famId, forPlayerIds: [mayaId, leoId, P(1)] });
  const st = (id: string) => fj?.results?.find((r: { playerId: string }) => r.playerId === id)?.status;
  check("results follow the caller's list order", fj?.results?.[0]?.playerId === mayaId && fj?.results?.[2]?.playerId === P(1));
  check("adult placed first: Priya joined, Maya joined, Leo waitlisted",
    st(P(1)) === "joined" && st(mayaId) === "joined" && st(leoId) === "waitlisted", JSON.stringify(fj?.results));
  let f = await get(db, "playSessions", famId);
  check("family uid added once", ids(f?.attendeeUids).filter((u) => u === U(1)).length === 1);

  // Leo moves up when Sam leaves (his parent is in).
  const sl = await ok("Sam leaves the family session", op.leaveSession, U(2), { sessionId: famId });
  check("Leo promoted", sl?.promotedPlayerIds?.includes(leoId), JSON.stringify(sl));
  f = await get(db, "playSessions", famId);
  check("Sam's uid gone, Priya's kept", !ids(f?.attendeeUids).includes(U(2)) && ids(f?.attendeeUids).includes(U(1)));
  const promotedNote = (await db.collection("notifications").where("recipientId", "==", U(1)).where("type", "==", "session_waitlist_promoted").get()).docs[0]?.data();
  check("Leo's promotion goes to Priya, named and tagged",
    !!promotedNote && String(promotedNote.title).startsWith("Leo: ") && promotedNote.forPlayerId === leoId, JSON.stringify(promotedNote?.title));

  // A kid leaves alone; the parent stays.
  const kl = await ok("Leo leaves on his own", op.leaveSession, U(1), { sessionId: famId, forPlayerId: leoId });
  f = await get(db, "playSessions", famId);
  check("Leo gone, Priya and Maya stay", kl?.status === "left" && !inList(f?.attendeeIds, leoId) && inList(f?.attendeeIds, P(1)) && inList(f?.attendeeIds, mayaId));
  await bad("another parent can't take Maya off", op.leaveSession, U(2), { sessionId: famId, forPlayerId: mayaId }, "NOT_YOUR_KID");

  // Kid waits until the parent is in.
  await ok("Sam rejoins", op.joinSession, U(2), { sessionId: famId });
  // Full now: host, Priya, Maya, Sam. Ava + Sam's family would wait.
  await ok("Leo rejoins (parent already in) and waits", op.joinSession, U(1), { sessionId: famId, forPlayerIds: [leoId] });
  check("Leo waitlisted", inList((await get(db, "playSessions", famId))?.waitlistIds, leoId));
  // Last adult leaves: the kids go too.
  const pl = await ok("Priya (last adult of her family) leaves", op.leaveSession, U(1), { sessionId: famId });
  f = await get(db, "playSessions", famId);
  check("Maya and Leo removed with her", inList(pl?.kidsRemoved, mayaId) && inList(pl?.kidsRemoved, leoId) &&
    !inList(f?.attendeeIds, mayaId) && !inList(f?.waitlistIds, leoId), JSON.stringify(pl));
  check("Priya's uid gone", !ids(f?.attendeeUids).includes(U(1)));

  // Promotion order: a kid never jumps ahead of their parent.
  await ok("Priya + Maya join (2 spots left)", op.joinSession, U(1), { sessionId: famId, forPlayerIds: [P(1), mayaId] });
  // Full: host, Sam, Priya, Maya.
  await ok("Sam signs up Ava (waits, Sam is in)", op.joinSession, U(2), { sessionId: famId, forPlayerIds: [avaId] });
  check("Ava waitlisted", inList((await get(db, "playSessions", famId))?.waitlistIds, avaId));
  await ok("Sam leaves (Ava goes with him)", op.leaveSession, U(2), { sessionId: famId });
  f = await get(db, "playSessions", famId);
  check("Ava not promoted without her parent", !inList(f?.attendeeIds, avaId) && !inList(f?.waitlistIds, avaId));

  // ── notifications ──
  await ok("coach cancels the kids session", op.cancelSession, U(5), { sessionId: kidsId });
  const cancelNotes = (await db.collection("notifications").where("type", "==", "session_cancelled").get()).docs.map((d) => d.data());
  check("cancel reaches Priya as Maya's parent", cancelNotes.some((n) => n.recipientId === U(1) && String(n.title).startsWith("Maya: ") && n.forPlayerId === mayaId));
  check("cancel reaches Sam as Ava's parent", cancelNotes.some((n) => n.recipientId === U(2) && String(n.title).startsWith("Ava: ")));

  // ── private kids session ──
  const pr = await ok("private kids session", op.createSession, U(9),
    { ...base, title: "Squad practice", date: dayAt(6), audience: "kids", ageMin: 8, ageMax: 12, visibility: "private" });
  const privId: string = pr?.sessionId ?? "";
  check("private kids session gets a code and no attendees", !!pr?.inviteCode && ids((await get(db, "privateSessions", privId))?.attendeeIds).length === 0);
  const pv = await ok("invite preview", priv.previewInvite, U(1), { code: pr?.inviteCode });
  check("preview shows the audience and ages", pv?.audience === "kids" && pv?.ageMin === 8 && pv?.ageMax === 12, JSON.stringify([pv?.audience, pv?.ageMin]));
  await bad("invite join as an adult", priv.joinByInvite, U(1), { code: pr?.inviteCode }, "KIDS_SESSION");
  const ij = await ok("invite join for Maya", priv.joinByInvite, U(1), { code: pr?.inviteCode, forPlayerIds: [mayaId] });
  let p = await get(db, "privateSessions", privId);
  check("Maya in, Priya a member", ij?.status === "joined" && inList(p?.attendeeIds, mayaId) && ids(p?.memberUids).includes(U(1)));
  await ok("host removes Maya", priv.removeSessionPlayer, U(9), { sessionId: privId, playerId: mayaId });
  p = await get(db, "privateSessions", privId);
  const state = await get(db, `privateSessions/${privId}/hostOnly`, "state");
  check("Maya blocked, Priya not", inList(state?.removedPlayerIds, mayaId) && !ids(state?.removedUids).includes(U(1)));
  await bad("Maya can't rejoin by link", priv.joinByInvite, U(1), { code: pr?.inviteCode, forPlayerIds: [mayaId] }, "REMOVED_FROM_SESSION");
  const removedNote = (await db.collection("notifications").where("type", "==", "session_removed").get()).docs[0]?.data();
  check("removal goes to Priya, named", removedNote?.recipientId === U(1) && String(removedNote?.title).startsWith("Maya: "));

  // ── removeKid leaves sessions ──
  const k2: string = (await ok("second kids session", op.createSession, U(5),
    { ...base, title: "Clinic 2", date: dayAt(7), audience: "kids", ageMin: 8, ageMax: 12 }))?.sessionId ?? "";
  await ok("Maya joins clinic 2", op.joinSession, U(1), { sessionId: k2, forPlayerIds: [mayaId] });
  await ok("Priya removes Maya's profile", family.removeKid, U(1), { playerId: mayaId });
  k = await get(db, "playSessions", k2);
  check("Maya left clinic 2 and Priya's uid went", !inList(k?.attendeeIds, mayaId) && !ids(k?.attendeeUids).includes(U(1)));
  check("Maya's stub is gone", (await get(db, "players", mayaId)) === undefined);

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
