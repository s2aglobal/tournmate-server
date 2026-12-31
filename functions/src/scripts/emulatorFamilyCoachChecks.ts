/**
 * Emulator checks for My Family, slice 4 (slice4-coach-notes-spec.md):
 * coach links (create, limits, list, stop), the signed-out preview and
 * send (nothing private returned, name lock, text rules, moderator,
 * full / expired / stopped, spacing, removed kid), parent review
 * (show / delete), the push to the parent, and cleanup on removeKid and
 * account deletion. Runs handlers directly against the Firestore emulator
 * with a demo-* project; never a real project.
 *
 * Usage (from tournmate-server/functions):
 *   npm run test:emulator-family-coach
 *
 * Exits non-zero if any case fails.
 */

import { initializeApp, getApps } from "firebase-admin/app";
import { DocumentData, Firestore, Timestamp, getFirestore } from "firebase-admin/firestore";

const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
if (!process.env.FIRESTORE_EMULATOR_HOST || !projectId.startsWith("demo-")) {
  console.error("Refusing to run: needs the Firestore emulator and a demo-* project (use npm run test:emulator-family-coach).");
  process.exit(1);
}
if (getApps().length === 0) initializeApp({ projectId });

/* eslint-disable @typescript-eslint/no-var-requires */
const family = require("../callables/family") as typeof import("../callables/family");
const coach = require("../callables/coachNotes") as typeof import("../callables/coachNotes");
const rt = require("../services/ratingText") as typeof import("../services/ratingText");
const cleanup = require("../services/accountCleanup") as typeof import("../services/accountCleanup");

let failures = 0;
let passes = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (ok) passes++; else failures++;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fn = { run: (req: any) => any };
let ipCounter = 0;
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
/** A fresh signed-out caller (own rate-limit bucket). */
const freshIp = () => `10.1.0.${++ipCounter}`;

const P = (n: number) => `CCCCCCCC-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
const U = (n: number) => `uid-${n}`;
const YEAR = new Date().getUTCFullYear();
const dobYearsAgo = (years: number) => Timestamp.fromDate(new Date(Date.UTC(YEAR - years, 0, 1)));

async function clear(db: Firestore): Promise<void> {
  for (const c of ["players", "playerPrivate", "familyMembers", "notifications", "rateLimits", "config", "coachLinks",
    "familyProgress", "activityLogs"]) {
    for (const d of (await db.collection(c).get()).docs) {
      for (const sub of await d.ref.listCollections()) for (const s of (await sub.get()).docs) await s.ref.delete();
      await d.ref.delete();
    }
  }
}

async function seed(db: Firestore): Promise<void> {
  for (const [n, name] of [[1, "Priya Rao"], [2, "Sam Lee"]] as [number, string][]) {
    await db.collection("players").doc(P(n)).set({
      name, firebaseUid: U(n), genderRaw: "female", avatarId: "flame", elo: 1200, streak: 0, email: "", createdAt: Timestamp.now(),
    });
    await db.collection("playerPrivate").doc(P(n)).set({ firebaseUid: U(n), dateOfBirth: dobYearsAgo(40) });
  }
}

const get = async (db: Firestore, c: string, id: string): Promise<DocumentData | undefined> =>
  (await db.collection(c).doc(id).get()).data();
const notes = async (db: Firestore, kid: string) =>
  (await db.collection("familyMembers").doc(kid).collection("coachNotes").get()).docs.map((d) => ({ id: d.id, ...d.data() }) as DocumentData & { id: string });
async function inbox(db: Firestore, uid: string): Promise<DocumentData[]> {
  return (await db.collection("notifications").where("recipientId", "==", uid).get()).docs.map((d) => d.data());
}

async function main(): Promise<void> {
  const db = getFirestore();
  await clear(db);
  await seed(db);
  await db.collection("config").doc("app").set({ family: true });

  const kid = async (uid: string, nickname: string, initial: string, sports: string[]) =>
    (await call(family.addKid, uid, { nickname, lastInitial: initial, birthYear: YEAR - 10, sports, level: "learning", consent: true }))
      .playerId as string;
  const maya = await kid(U(1), "Maya", "R", ["badminton", "tennis"]);
  const leo = await kid(U(1), "Leo", "R", ["badminton"]);
  const ava = await kid(U(2), "Ava", "L", ["badminton"]);

  // ── create / limits ──
  await bad("signed out can't create", coach.createCoachLink, null, { kidId: maya, sport: "badminton" }, "UNAUTHENTICATED");
  await bad("other parent's kid", coach.createCoachLink, U(2), { kidId: maya, sport: "badminton" }, "NOT_YOUR_KID");
  await bad("sport not the kid's", coach.createCoachLink, U(1), { kidId: maya, sport: "golf" }, "INVALID_ARGUMENT");
  await bad("label too long", coach.createCoachLink, U(1), { kidId: maya, sport: "badminton", label: "x".repeat(41) }, "INVALID_ARGUMENT");
  const l1 = await ok("Priya makes a link for Maya", coach.createCoachLink, U(1), { kidId: maya, sport: "badminton", label: "Coach Ravi" });
  const code = l1?.code as string;
  check("code is 10 chars, url is /coach/", /^[0-9A-Z]{10}$/.test(code) && l1?.url === `https://www.tournmate.com/coach/${code}`, l1?.url);
  const doc = await get(db, "coachLinks", code);
  check("link doc: kid, parent, 7 days, deleteAt", doc?.kidId === maya && doc?.parentUid === U(1) && doc?.notesSent === 0 &&
    Math.abs((doc?.expiresAt as Timestamp).toMillis() - Date.now() - 7 * 86400_000) < 60_000 &&
    (doc?.deleteAt as Timestamp).toMillis() > (doc?.expiresAt as Timestamp).toMillis());
  await ok("second link", coach.createCoachLink, U(1), { kidId: maya, sport: "tennis" });
  await ok("third link", coach.createCoachLink, U(1), { kidId: maya, sport: "badminton" });
  await bad("fourth active link refused", coach.createCoachLink, U(1), { kidId: maya, sport: "badminton" }, "COACH_LINK_LIMIT");

  await db.collection("config").doc("app").set({ family: false });
  await bad("flag off: create", coach.createCoachLink, U(1), { kidId: leo, sport: "badminton" }, "FAMILY_DISABLED");
  await bad("flag off: coach preview looks invalid", coach.previewCoachLink, null, { code }, "COACH_LINK_INVALID", freshIp());
  await db.collection("config").doc("app").set({ family: true });

  // ── list / stop ──
  const list = await ok("list Maya's links", coach.listCoachLinks, U(1), { kidId: maya });
  check("list: 3 links, newest first, all active", list?.links?.length === 3 &&
    list.links.every((l: { state: string }) => l.state === "active") && list.links[2].code === code);
  await bad("Sam can't list Maya's links", coach.listCoachLinks, U(2), { kidId: maya }, "NOT_YOUR_KID");
  await bad("Sam can't stop Priya's link", coach.stopCoachLink, U(2), { code }, "COACH_LINK_INVALID");
  const third = list?.links?.[0]?.code as string;
  await ok("Priya stops a link", coach.stopCoachLink, U(1), { code: third });
  await ok("stop is idempotent", coach.stopCoachLink, U(1), { code: third });
  check("stopped link listed as stopped", (await call(coach.listCoachLinks, U(1), { kidId: maya })).links
    .find((l: { code: string }) => l.code === third)?.state === "stopped");
  await bad("coach on stopped link", coach.previewCoachLink, null, { code: third }, "COACH_LINK_STOPPED", freshIp());

  // ── preview (signed out) ──
  const ip = freshIp();
  const pv = await ok("coach previews signed out", coach.previewCoachLink, null, { code: `https://www.tournmate.com/coach/${code.toLowerCase()}` }, ip);
  check("preview: only kid name, sport, notes left", pv?.kidName === "Maya R." && pv?.sport === "badminton" && pv?.notesLeft === 5 &&
    pv?.coachName === null && Object.keys(pv ?? {}).sort().join() === "coachName,expiresAt,kidName,notesLeft,sport", JSON.stringify(pv));
  check("preview: no label, parent or birth year", !JSON.stringify(pv).includes("Ravi") && !JSON.stringify(pv).includes("Priya") &&
    !JSON.stringify(pv).includes(String(YEAR - 10)));
  await bad("unknown code", coach.previewCoachLink, null, { code: "ZZZZZZZZZZ" }, "COACH_LINK_INVALID", ip);

  // ── send ──
  const send = (data: Record<string, unknown>, sip = freshIp()) => call(coach.sendCoachNote, null, { code, ...data }, sip);
  await bad("name required", coach.sendCoachNote, null, { code, coachName: " ", text: "Great footwork" }, "INVALID_NAME", freshIp());
  await bad("name with digits", coach.sendCoachNote, null, { code, coachName: "R2D2", text: "Great footwork" }, "INVALID_NAME", freshIp());
  await bad("empty note", coach.sendCoachNote, null, { code, coachName: "Coach Ravi", text: "  " }, "INVALID_ARGUMENT", freshIp());
  await bad("note over 500", coach.sendCoachNote, null, { code, coachName: "Coach Ravi", text: "a".repeat(501) }, "INVALID_ARGUMENT", freshIp());
  await bad("link in note", coach.sendCoachNote, null, { code, coachName: "Coach Ravi", text: "see www.example.com" }, "NOTE_TEXT_REJECTED", freshIp());
  await bad("phone in note", coach.sendCoachNote, null, { code, coachName: "Coach Ravi", text: "call 555 123 4567" }, "NOTE_TEXT_REJECTED", freshIp());
  rt.setTextModerator(async () => "reject");
  await bad("moderator reject", coach.sendCoachNote, null, { code, coachName: "Coach Ravi", text: "Nice smash" }, "NOTE_TEXT_REJECTED", freshIp());
  rt.setTextModerator(async () => { throw new Error("down"); });
  await bad("moderator down fails closed", coach.sendCoachNote, null, { code, coachName: "Coach Ravi", text: "Nice smash" }, "RATING_CHECK_FAILED", freshIp());
  rt.setTextModerator(null);
  check("rejected notes left nothing behind", (await notes(db, maya)).length === 0 && (await get(db, "coachLinks", code))?.notesSent === 0);

  const s1 = await ok("Coach Ravi sends a note", coach.sendCoachNote, null, { code, coachName: "Coach Ravi", text: "Great footwork today.\nWork on the backhand clear." }, freshIp());
  check("notesLeft 4", s1?.notesLeft === 4);
  const n1 = await notes(db, maya);
  check("note pending with coach name and sport", n1.length === 1 && n1[0].status === "pending" &&
    (n1[0] as DocumentData).coachName === "Coach Ravi" && (n1[0] as DocumentData).sport === "badminton");
  check("link locked to Coach Ravi", (await get(db, "coachLinks", code))?.coachName === "Coach Ravi");
  const push = (await inbox(db, U(1))).filter((n) => n.type === "coach_note");
  check("Priya told \"Maya: Coach Ravi sent a note\"", push.length === 1 && push[0].title === "Maya: Coach Ravi sent a note" &&
    push[0].forPlayerId === maya.toUpperCase(), JSON.stringify(push.map((n) => n.title)));
  check("coach-note push carries the link's sport", push[0]?.sport === "badminton", String(push[0]?.sport));
  check("Sam not told", (await inbox(db, U(2))).every((n) => n.type !== "coach_note"));

  await bad("30 s spacing", coach.sendCoachNote, null, { code, coachName: "Coach Ravi", text: "One more thing" }, "RATE_LIMITED", freshIp());
  const backdate = async () => db.collection("coachLinks").doc(code).update({ lastNoteAt: Timestamp.fromMillis(Date.now() - 60_000) });
  await backdate();
  await bad("another coach name refused", coach.sendCoachNote, null, { code, coachName: "Someone Else", text: "Hi" }, "COACH_NAME_LOCKED", freshIp());
  check("preview now shows the locked coach name", (await call(coach.previewCoachLink, null, { code }, freshIp())).coachName === "Coach Ravi");
  for (let i = 2; i <= 5; i++) {
    await backdate();
    await send({ coachName: "coach ravi", text: `Note ${i}` });
  }
  check("5 notes sent (name match ignores case)", (await notes(db, maya)).length === 5 && (await get(db, "coachLinks", code))?.notesSent === 5);
  await backdate();
  await bad("sixth note: link full", coach.sendCoachNote, null, { code, coachName: "Coach Ravi", text: "Six" }, "COACH_LINK_FULL", freshIp());

  // ── expired ──
  const l2 = await call(coach.createCoachLink, U(2), { kidId: ava, sport: "badminton" });
  await db.collection("coachLinks").doc(l2.code).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
  await bad("expired link", coach.previewCoachLink, null, { code: l2.code }, "COACH_LINK_EXPIRED", freshIp());
  await bad("expired link: send", coach.sendCoachNote, null, { code: l2.code, coachName: "Coach Kim", text: "Hi" }, "COACH_LINK_EXPIRED", freshIp());

  // ── rate limit on bad codes ──
  const badIp = freshIp();
  for (let i = 0; i < 10; i++) await call(coach.previewCoachLink, null, { code: `ZZZZZZZZ${String(i).padStart(2, "0")}` }, badIp).catch(() => undefined);
  await bad("10 bad codes then RATE_LIMITED, even for a good one", coach.previewCoachLink, null, { code }, "RATE_LIMITED", badIp);

  // ── review ──
  const pending = await notes(db, maya);
  await bad("Sam can't review Maya's note", coach.reviewCoachNote, U(2), { kidId: maya, noteId: pending[0].id, action: "show" }, "NOT_YOUR_KID");
  await bad("unknown action", coach.reviewCoachNote, U(1), { kidId: maya, noteId: pending[0].id, action: "pin" }, "INVALID_ARGUMENT");
  await ok("Priya shows a note", coach.reviewCoachNote, U(1), { kidId: maya, noteId: pending[0].id, action: "show" });
  const shown = (await notes(db, maya)).find((n) => n.id === pending[0].id) as DocumentData | undefined;
  check("note shown with reviewedAt", shown?.status === "shown" && !!shown?.reviewedAt);
  await ok("Priya deletes a note", coach.reviewCoachNote, U(1), { kidId: maya, noteId: pending[1].id, action: "delete" });
  check("deleted note gone", (await notes(db, maya)).length === 4);
  await bad("deleted note: NOT_FOUND", coach.reviewCoachNote, U(1), { kidId: maya, noteId: pending[1].id, action: "show" }, "NOT_FOUND");

  // ── removed kid / cleanup ──
  const leoLink = await call(coach.createCoachLink, U(1), { kidId: leo, sport: "badminton" });
  await backdate();
  await ok("Priya removes Maya", family.removeKid, U(1), { playerId: maya });
  check("removeKid: Maya's notes and links gone", (await notes(db, maya)).length === 0 &&
    (await db.collection("coachLinks").where("kidId", "==", maya).get()).empty);
  await bad("removed kid's link is invalid", coach.previewCoachLink, null, { code }, "COACH_LINK_INVALID", freshIp());
  check("Leo's link untouched", !!(await get(db, "coachLinks", leoLink.code)));
  await call(coach.sendCoachNote, null, { code: leoLink.code, coachName: "Coach Ravi", text: "Good start" }, freshIp());
  await cleanup.cleanupAccount(db, U(1));
  check("account deletion: Leo's notes and links gone", (await notes(db, leo)).length === 0 &&
    (await db.collection("coachLinks").where("kidId", "==", leo).get()).empty);
  check("Sam's link for Ava untouched", !!(await get(db, "coachLinks", l2.code)));

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
