/**
 * Emulator checks for My Family, slice 1 (family-design.md §15): the flag
 * and pilot list, addKid validation (consent, adult, name, age, sports,
 * limit), the public stub and private family doc, updateKid, setPinned,
 * removeKid, NOT_YOUR_KID, actingPlayer / accountUidFor, ratePlayer
 * refusal for juniors and parent account cleanup. Runs handlers directly
 * against the Firestore emulator with a demo-* project; never a real project.
 *
 * Usage (from tournmate-server/functions):
 *   npm run test:emulator-family
 *
 * Exits non-zero if any case fails.
 */

import { initializeApp, getApps } from "firebase-admin/app";
import { DocumentData, Firestore, Timestamp, getFirestore } from "firebase-admin/firestore";

const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
if (!process.env.FIRESTORE_EMULATOR_HOST || !projectId.startsWith("demo-")) {
  console.error("Refusing to run: needs the Firestore emulator and a demo-* project (use npm run test:emulator-family).");
  process.exit(1);
}
if (getApps().length === 0) initializeApp({ projectId });

/* eslint-disable @typescript-eslint/no-var-requires */
const family = require("../callables/family") as typeof import("../callables/family");
const svc = require("../services/family") as typeof import("../services/family");
const ratings = require("../callables/ratings") as typeof import("../callables/ratings");
const cleanup = require("../services/accountCleanup") as typeof import("../services/accountCleanup");
const activity = require("../callables/familyActivity") as typeof import("../callables/familyActivity");
const prog = require("../services/familyProgress") as typeof import("../services/familyProgress");
const packs = require("../config/familySports") as typeof import("../config/familySports");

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
async function threw(fn: () => Promise<unknown>, reason: string): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch (e) {
    return (e as { details?: { reason?: string } }).details?.reason === reason;
  }
}

const P = (n: number) => `CCCCCCCC-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
const U = (n: number) => `uid-${n}`;
const YEAR = new Date().getUTCFullYear();
const dobYearsAgo = (years: number) => Timestamp.fromDate(new Date(Date.UTC(YEAR - years, 0, 1)));

async function clear(db: Firestore): Promise<void> {
  for (const c of ["players", "playerPrivate", "familyMembers", "activityLogs", "familyProgress", "notifications", "rateLimits", "config", "ratings"]) {
    for (const d of (await db.collection(c).get()).docs) await d.ref.delete();
  }
}

async function seed(db: Firestore): Promise<void> {
  // 1: adult parent "Priya Rao"; 2: adult, other family; 3: 16-year-old; 4: adult without a DOB.
  const people: [number, string, Timestamp | null][] = [
    [1, "Priya Rao", dobYearsAgo(38)], [2, "Sam Lee", dobYearsAgo(41)], [3, "Teen Kid", dobYearsAgo(16)], [4, "No Dob", null],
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

async function main(): Promise<void> {
  const db = getFirestore();
  await clear(db);
  await seed(db);

  const maya = { nickname: "Maya", birthYear: YEAR - 10, sports: ["badminton"], level: "learning", avatarId: "shuttlecock", consent: true };

  // ── Flag ──
  await bad("addKid refused with no config/app", family.addKid, U(1), maya, "FAMILY_DISABLED");
  await db.collection("config").doc("app").set({ family: false, familyPilotUids: [U(1)] });
  check("pilot uid enabled while the flag is off", await svc.familyEnabled(db, U(1)));
  check("other uid not enabled while the flag is off", !(await svc.familyEnabled(db, U(2))));
  await bad("non-pilot refused while the flag is off", family.addKid, U(2), maya, "FAMILY_DISABLED");
  await db.collection("config").doc("app").set({ family: true });

  // ── addKid validation ──
  await bad("signed out", family.addKid, null, maya, "UNAUTHENTICATED");
  await bad("no consent", family.addKid, U(1), { ...maya, consent: false }, "CONSENT_REQUIRED");
  await bad("16-year-old can't add a kid", family.addKid, U(3), maya, "ADULT_REQUIRED");
  await bad("adult without a DOB can't add a kid", family.addKid, U(4), maya, "ADULT_REQUIRED");
  await bad("digits in the nickname", family.addKid, U(1), { ...maya, nickname: "Maya2" }, "INVALID_NAME");
  await bad("@ in the nickname", family.addKid, U(1), { ...maya, nickname: "maya@x" }, "INVALID_NAME");
  await bad("nickname too long", family.addKid, U(1), { ...maya, nickname: "A".repeat(21) }, "INVALID_NAME");
  await bad("two-letter initial", family.addKid, U(1), { ...maya, lastInitial: "Ra" }, "INVALID_NAME");
  await bad("age 3 refused", family.addKid, U(1), { ...maya, birthYear: YEAR - 3 }, "KID_AGE_RANGE");
  await bad("age 18 refused", family.addKid, U(1), { ...maya, birthYear: YEAR - 18 }, "KID_AGE_RANGE");
  await bad("unknown sport", family.addKid, U(1), { ...maya, sports: ["quidditch"] }, "INVALID_ARGUMENT");
  await bad("coming-soon sport refused for kids", family.addKid, U(1), { ...maya, sports: ["padel"] }, "INVALID_ARGUMENT");
  await bad("cricket refused for kids", family.addKid, U(1), { ...maya, sports: ["tennis", "cricket"] }, "INVALID_ARGUMENT");
  // Cricket live (gated for older apps, as on dev) but with no family pack: still refused.
  await db.collection("config").doc("sports").set({
    live: ["pickleball", "badminton", "tennis", "cricket"],
    liveMinAppVersion: { cricket: { ios: "1.8", android: "1.1" } },
  });
  await bad("gated-live cricket (no pack) refused for kids", family.addKid, U(1), { ...maya, sports: ["cricket"] }, "INVALID_ARGUMENT");
  await bad("tennis + gated-live cricket refused", family.addKid, U(1), { ...maya, sports: ["tennis", "cricket"] }, "INVALID_ARGUMENT");
  // A live sport is offered only once it's live: tennis off the live list is refused.
  await db.collection("config").doc("sports").set({ live: ["pickleball", "badminton"] });
  await bad("packed sport that isn't live refused", family.addKid, U(1), { ...maya, sports: ["tennis"] }, "INVALID_ARGUMENT");
  await db.collection("config").doc("sports").delete();
  await bad("no sports", family.addKid, U(1), { ...maya, sports: [] }, "INVALID_ARGUMENT");
  await bad("unknown level", family.addKid, U(1), { ...maya, level: "pro" }, "INVALID_ARGUMENT");

  // ── addKid ──
  const added = await ok("parent adds Maya", family.addKid, U(1), maya);
  const mayaId: string = added?.playerId ?? "";
  const stub = await get(db, "players", mayaId);
  const fam = await get(db, "familyMembers", mayaId);
  check("stub name uses the parent's last initial", stub?.name === "Maya R.", String(stub?.name));
  check("stub is a junior with no firebaseUid", stub?.playerKind === "junior" && stub?.firebaseUid === undefined);
  check("stub has no DOB, photo or parent link",
    stub?.dateOfBirth === undefined && stub?.photoURL === undefined && stub?.managedByUid === undefined);
  check("stub starts at elo 1200, streak 0, blank contact", stub?.elo === 1200 && stub?.streak === 0 && stub?.email === "" && stub?.phone === "");
  check("family doc holds the parent, birth year and consent",
    fam?.managedByUid === U(1) && fam?.managedByPlayerId === P(1) && fam?.birthYear === YEAR - 10 &&
    fam?.consentVersion === 1 && fam?.consentAt instanceof Timestamp);
  check("no playerPrivate doc for the kid", (await get(db, "playerPrivate", mayaId)) === undefined);

  const leo = await ok("explicit empty initial", family.addKid, U(1),
    { ...maya, nickname: "Leo", lastInitial: "", birthYear: YEAR - 6, sports: ["tennis", "badminton"], level: "starting" });
  const leoId: string = leo?.playerId ?? "";
  check("no initial gives a bare nickname", (await get(db, "players", leoId))?.name === "Leo");
  check("preferredSport is the first sport", (await get(db, "players", leoId))?.preferredSport === "tennis");

  for (let i = 3; i <= 6; i++) await ok(`kid ${i} added`, family.addKid, U(1), { ...maya, nickname: `Kid ${"ABCDEF"[i - 1]}` });
  await bad("7th kid refused", family.addKid, U(1), { ...maya, nickname: "Seventh" }, "KID_LIMIT");

  // ── updateKid ──
  await bad("other parent can't update Maya", family.updateKid, U(2), { playerId: mayaId, nickname: "Mia" }, "NOT_YOUR_KID");
  await bad("update with nothing to change", family.updateKid, U(1), { playerId: mayaId }, "INVALID_ARGUMENT");
  await ok("rename Maya and change initial", family.updateKid, U(1), { playerId: mayaId.toLowerCase(), nickname: "Mia", lastInitial: "k" });
  check("stub name follows", (await get(db, "players", mayaId))?.name === "Mia K.");
  await ok("change avatar and gender", family.updateKid, U(1), { playerId: mayaId, avatarId: "bolt", genderRaw: "female" });
  const stub2 = await get(db, "players", mayaId);
  check("avatar and gender mirrored to the stub", stub2?.avatarId === "bolt" && stub2?.genderRaw === "female");
  await bad("birth year out of range on update", family.updateKid, U(1), { playerId: mayaId, birthYear: YEAR - 2 }, "KID_AGE_RANGE");

  // ── setPinned ──
  await ok("pin Maya", family.setPinned, U(1), { playerId: mayaId });
  const pinned = (await db.collection("familyMembers").where("managedByUid", "==", U(1)).where("pinned", "==", true).get()).docs.map((d) => d.id);
  check("only Maya pinned", pinned.length === 1 && pinned[0] === mayaId);
  await ok("pin Leo", family.setPinned, U(1), { playerId: leoId });
  const pinned2 = (await db.collection("familyMembers").where("managedByUid", "==", U(1)).where("pinned", "==", true).get()).docs.map((d) => d.id);
  check("pinning Leo unpins Maya", pinned2.length === 1 && pinned2[0] === leoId);
  const me = await ok("pin Me", family.setPinned, U(1), { playerId: null });
  check("pin Me returns own id and clears kids", me?.pinnedPlayerId === P(1) &&
    (await db.collection("familyMembers").where("managedByUid", "==", U(1)).where("pinned", "==", true).get()).empty);
  await bad("can't pin someone else's kid", family.setPinned, U(2), { playerId: mayaId }, "NOT_YOUR_KID");

  // ── actingPlayer / accountUidFor ──
  const self = await svc.actingPlayer(db, U(1));
  check("actingPlayer with no id is me", !self.isKid && self.player.id === P(1));
  const forKid = await svc.actingPlayer(db, U(1), mayaId.toLowerCase());
  check("actingPlayer for my kid", forKid.isKid && forKid.player.id === mayaId && forKid.birthYear === YEAR - 10);
  check("actingPlayer for someone else's kid refused", await threw(() => svc.actingPlayer(db, U(2), mayaId), "NOT_YOUR_KID"));
  check("actingPlayer for another adult refused", await threw(() => svc.actingPlayer(db, U(1), P(2)), "NOT_YOUR_KID"));
  check("accountUidFor a junior is the parent", (await svc.accountUidFor(db, stub2, mayaId)) === U(1));
  check("accountUidFor an adult is their uid", (await svc.accountUidFor(db, await get(db, "players", P(2)), P(2))) === U(2));
  check("age this year", svc.ageThisYear(YEAR - 10) === 10);
  // "This year" follows the caller's time zone (apps send it); UTC if missing or unknown.
  const nyeCst = new Date("2027-01-01T02:00:00Z"); // 8 PM Dec 31 in Chicago, already 2027 in UTC
  check("yearIn: Chicago on New Year's Eve evening is still the old year", svc.yearIn("America/Chicago", nyeCst) === 2026);
  check("yearIn: no time zone falls back to UTC", svc.yearIn(undefined, nyeCst) === 2027);
  check("yearIn: unknown time zone falls back to UTC", svc.yearIn("Mars/Base", nyeCst) === 2027);
  check("checkBirthYear: 17 this year in the caller's zone is allowed", svc.checkBirthYear(2009, nyeCst, "America/Chicago") === 2009);
  check("checkBirthYear: same birth year is 18 in UTC", await threw(async () => svc.checkBirthYear(2009, nyeCst), "KID_AGE_RANGE"));

  // ── ratePlayer refuses juniors ──
  await bad("can't review a junior", ratings.ratePlayer, U(2), { playerId: mayaId, stars: 5 }, "RATING_NOT_ALLOWED");


  // ── We played today: pure helpers ──
  check("weekOf a Sunday is the Monday before", prog.weekOf("2026-12-27") === "2026-12-21");
  check("weekOf a Monday is itself", prog.weekOf("2026-12-21") === "2026-12-21");
  check("weekOf across the year end", prog.weekOf("2027-01-01") === "2026-12-28");
  const st = prog.streaks(["2026-12-01", "2026-12-08", "2026-12-15", "2026-11-01"], "2026-12-20");
  check("3-week run alive in the same week", st.current === 3 && st.best === 3, JSON.stringify(st));
  check("run still alive the week after", prog.streaks(["2026-12-15"], "2026-12-22").current === 1);
  check("run broken after a missed week", prog.streaks(["2026-12-15"], "2026-12-29").current === 0);
  check("invalid dates rejected", Number.isNaN(prog.dayMs("2026-02-30")) && Number.isNaN(prog.dayMs("26-1-1")));
  check("bundled packs parse", packs.parseFamilySports(packs.DEFAULT_FAMILY_SPORTS) !== null);
  const merged = packs.packFor(packs.DEFAULT_FAMILY_SPORTS, "badminton");
  check("badminton pack merges generic milestones", merged.milestones.some((m) => m.id === "first_play") &&
    merged.milestones.some((m) => m.id === "rally_10"));
  check("unknown sport uses the generic pack", packs.packFor(packs.DEFAULT_FAMILY_SPORTS, "table_tennis").headline === null);
  check("unknown metric types and kinds are skipped", (() => {
    const cfg = packs.parseFamilySports({ ...packs.DEFAULT_FAMILY_SPORTS, generic: { ...packs.DEFAULT_FAMILY_SPORTS.generic,
      metrics: [...packs.DEFAULT_FAMILY_SPORTS.generic.metrics, { id: "x", type: "hologram", label: "X" }],
      milestones: [...packs.DEFAULT_FAMILY_SPORTS.generic.milestones, { id: "y", title: "Y", icon: "i", rule: { kind: "moon", gte: 1 } }] } });
    return !!cfg && !cfg.generic.metrics.some((m) => m.id === "x") && !cfg.generic.milestones.some((m) => m.id === "y");
  })());

  // ── logActivity ──
  const day = (back: number) => new Date(Date.now() - back * 24 * 3600_000).toISOString().slice(0, 10);
  const today = day(0);
  const logBase = { sport: "badminton", timeZone: "UTC", playedOn: today };
  await bad("bad time zone", activity.logActivity, U(1), { ...logBase, forPlayerIds: [P(1)], timeZone: "Mars/Base" }, "INVALID_ARGUMENT");
  await bad("future date", activity.logActivity, U(1), { ...logBase, forPlayerIds: [P(1)], playedOn: day(-2) }, "INVALID_ARGUMENT");
  await bad("15 days back", activity.logActivity, U(1), { ...logBase, forPlayerIds: [P(1)], playedOn: day(15) }, "INVALID_ARGUMENT");
  await bad("no people", activity.logActivity, U(1), { ...logBase, forPlayerIds: [] }, "INVALID_ARGUMENT");
  await bad("someone else's kid", activity.logActivity, U(2), { ...logBase, forPlayerIds: [mayaId] }, "NOT_YOUR_KID");
  await bad("unknown metric", activity.logActivity, U(1),
    { ...logBase, forPlayerIds: [mayaId], entries: [{ metricId: "dink_rally", value: 3 }] }, "UNKNOWN_METRIC");
  await bad("value out of range", activity.logActivity, U(1),
    { ...logBase, forPlayerIds: [mayaId], entries: [{ metricId: "rally_longest", value: 501 }] }, "VALUE_OUT_OF_RANGE");
  await bad("ratio above attempts", activity.logActivity, U(1),
    { ...logBase, forPlayerIds: [mayaId], entries: [{ metricId: "serve_short", value: 11, attempts: 10 }] }, "VALUE_OUT_OF_RANGE");
  await bad("minutes out of range", activity.logActivity, U(1), { ...logBase, forPlayerIds: [mayaId], minutes: 0 }, "VALUE_OUT_OF_RANGE");

  const two = await ok("one tap for Me and Maya", activity.logActivity, U(1), { ...logBase, playedOn: day(14), forPlayerIds: [P(1), mayaId] });
  check("two results", two?.results?.length === 2);
  check("first game badge on the first log", two?.results?.[1]?.newMilestones?.includes("first_play"), JSON.stringify(two?.results?.[1]));
  const meLog = await get(db, "activityLogs", `${P(1)}_badminton_${day(14)}`);
  check("Me's log owned by me with no entries", meLog?.ownerUid === U(1) && meLog?.entries?.length === 0 && meLog?.source === "quick");

  await ok("Maya 7 days ago: rally 5", activity.logActivity, U(1),
    { ...logBase, playedOn: day(7), forPlayerIds: [mayaId], entries: [{ metricId: "rally_longest", value: 5 }] });
  const r1 = await ok("Maya today: rally 8, 20 min", activity.logActivity, U(1),
    { ...logBase, forPlayerIds: [mayaId], entries: [{ metricId: "rally_longest", value: 8 }, { metricId: "serve_short", value: 6, attempts: 10 }], minutes: 20 });
  check("3 weeks in a row", r1?.results?.[0]?.streakWeeks === 3, JSON.stringify(r1?.results?.[0]));
  check("weeks_3 badge", r1?.results?.[0]?.newMilestones?.includes("weeks_3"));
  check("new best for rally", r1?.results?.[0]?.newBests?.includes("rally_longest"));
  const r2 = await ok("Maya today again: rally 12, 10 min (same day merges)", activity.logActivity, U(1),
    { ...logBase, forPlayerIds: [mayaId.toLowerCase()], entries: [{ metricId: "rally_longest", value: 12 }], minutes: 10, note: "Great day" });
  check("same day doesn't add a session", r2?.results?.[0]?.sessions === 3, String(r2?.results?.[0]?.sessions));
  check("rally_10 badge", r2?.results?.[0]?.newMilestones?.includes("rally_10"));
  const mayaToday = await get(db, "activityLogs", `${mayaId}_badminton_${today}`);
  const rally = mayaToday?.entries?.find((e: DocumentData) => e.metricId === "rally_longest");
  check("merge keeps the best rally", rally?.value === 12);
  check("merge keeps the serves from the first log", mayaToday?.entries?.some((e: DocumentData) => e.metricId === "serve_short"));
  check("minutes are max not sum", mayaToday?.minutes === 20);
  const retry = await ok("retry the same call", activity.logActivity, U(1),
    { ...logBase, forPlayerIds: [mayaId], entries: [{ metricId: "rally_longest", value: 12 }], minutes: 10 });
  check("retry: no new badge, no new best, same sessions",
    retry?.results?.[0]?.newMilestones?.length === 0 && retry?.results?.[0]?.newBests?.length === 0 && retry?.results?.[0]?.sessions === 3);

  const progress = await get(db, "familyProgress", `${mayaId}_badminton`);
  check("progress owned by the parent", progress?.ownerUid === U(1) && progress?.playerId === mayaId);
  check("best rally 12 from today", progress?.personalBests?.rally_longest?.value === 12 && progress?.personalBests?.rally_longest?.playedOn === today);
  check("best minutes 20", progress?.personalBests?.minutes?.value === 20);
  check("week summary 5 to 12", progress?.weekSummary?.rally_longest?.from === 5 && progress?.weekSummary?.rally_longest?.to === 12,
    JSON.stringify(progress?.weekSummary));
  const firstPlayAt = progress?.milestones?.first_play?.at?.toMillis?.();

  // ── generic sport ──
  const tt = await ok("table tennis one tap (generic pack)", activity.logActivity, U(1),
    { ...logBase, sport: "table_tennis", forPlayerIds: [mayaId] });
  check("generic sport gets first game", tt?.results?.[0]?.newMilestones?.includes("first_play"));
  await bad("generic sport has no rally metric", activity.logActivity, U(1),
    { ...logBase, sport: "table_tennis", forPlayerIds: [mayaId], entries: [{ metricId: "rally_longest", value: 3 }] }, "UNKNOWN_METRIC");

  // ── setGoal ──
  await bad("goal at or below the best", activity.setGoal, U(1),
    { playerId: mayaId, sport: "badminton", metricId: "rally_longest", target: 12 }, "VALUE_OUT_OF_RANGE");
  await bad("goal on someone else's kid", activity.setGoal, U(2),
    { playerId: mayaId, sport: "badminton", metricId: "rally_longest", target: 20 }, "NOT_YOUR_KID");
  await bad("goal on an unknown metric", activity.setGoal, U(1),
    { playerId: mayaId, sport: "badminton", metricId: "dink_rally", target: 20 }, "UNKNOWN_METRIC");
  await ok("goal: rally 20", activity.setGoal, U(1), { playerId: mayaId, sport: "badminton", metricId: "rally_longest", target: 20 });
  const reach = await ok("Maya yesterday: rally 21", activity.logActivity, U(1),
    { ...logBase, playedOn: day(1), forPlayerIds: [mayaId], entries: [{ metricId: "rally_longest", value: 21 }] });
  check("goal reached reported once", reach?.results?.[0]?.goalReached === true);
  const again = await ok("another log after the goal", activity.logActivity, U(1), { ...logBase, playedOn: day(2), forPlayerIds: [mayaId] });
  check("goal not reported twice", again?.results?.[0]?.goalReached === false);
  await ok("Me sets a goal with no logs in that sport", activity.setGoal, U(1),
    { playerId: P(1), sport: "pickleball", metricId: "dink_rally", target: 10 });
  check("progress doc created for the goal", (await get(db, "familyProgress", `${P(1)}_pickleball`))?.goal?.target === 10);
  await ok("clear Me's goal", activity.setGoal, U(1), { playerId: P(1), sport: "pickleball", target: null });

  // ── editActivity / deleteActivity ──
  const yLog = `${mayaId}_badminton_${day(1)}`;
  await bad("someone else can't edit the log", activity.editActivity, U(2), { logId: yLog, entries: [] }, "NOT_FOUND");
  await ok("edit yesterday down to rally 3", activity.editActivity, U(1), { logId: yLog, entries: [{ metricId: "rally_longest", value: 3 }] });
  const p2 = await get(db, "familyProgress", `${mayaId}_badminton`);
  check("best moves back to 12", p2?.personalBests?.rally_longest?.value === 12);
  check("goal un-reached after the correction", !p2?.goal?.reachedAt);
  check("milestone dates kept on recompute", p2?.milestones?.first_play?.at?.toMillis?.() === firstPlayAt);
  await ok("edit today down to rally 4", activity.editActivity, U(1),
    { logId: `${mayaId}_badminton_${today}`, entries: [{ metricId: "rally_longest", value: 4 }], minutes: 0, note: "" });
  const p3 = await get(db, "familyProgress", `${mayaId}_badminton`);
  check("rally_10 removed silently when no log qualifies", p3?.milestones?.rally_10 === undefined, JSON.stringify(Object.keys(p3?.milestones ?? {})));
  check("minutes best gone after clearing", p3?.personalBests?.minutes === undefined);
  const edited = await get(db, "activityLogs", `${mayaId}_badminton_${today}`);
  check("note and minutes cleared", edited?.note === undefined && edited?.minutes === undefined);
  const del = await ok("delete the 14-days-ago log", activity.deleteActivity, U(1), { logId: `${mayaId}_badminton_${day(14)}` });
  check("sessions drop after delete", del?.sessions === 4, String(del?.sessions));
  await bad("deleting twice", activity.deleteActivity, U(1), { logId: `${mayaId}_badminton_${day(14)}` }, "NOT_FOUND");

  // ── config override ──
  await db.collection("config").doc("familySports").set({ ...packs.DEFAULT_FAMILY_SPORTS, sports: {
    ...packs.DEFAULT_FAMILY_SPORTS.sports,
    table_tennis: { packVersion: 1, headline: "rally_longest", milestones: [],
      metrics: [{ id: "rally_longest", type: "count", label: "Longest rally", min: 0, max: 300 }] } } });
  await ok("new sport pack from config only", activity.logActivity, U(1),
    { ...logBase, sport: "table_tennis", forPlayerIds: [mayaId], entries: [{ metricId: "rally_longest", value: 7 }] });
  await db.collection("config").doc("familySports").set({ schemaVersion: 99 });
  await ok("malformed config falls back to the bundled packs", activity.logActivity, U(1),
    { ...logBase, forPlayerIds: [mayaId], entries: [{ metricId: "rally_longest", value: 6 }] });
  await db.collection("config").doc("familySports").delete();

  // Leo's logs (removed below).
  await ok("log for Leo", activity.logActivity, U(1), { ...logBase, forPlayerIds: [leoId] });

  // ── removeKid ──
  await bad("other parent can't remove Leo", family.removeKid, U(2), { playerId: leoId }, "NOT_YOUR_KID");
  await db.collection("config").doc("app").set({ family: false });
  await ok("remove works with the flag off", family.removeKid, U(1), { playerId: leoId });
  check("Leo's logs and progress gone",
    (await db.collection("activityLogs").where("playerId", "==", leoId).get()).empty &&
    (await db.collection("familyProgress").where("playerId", "==", leoId).get()).empty);
  await bad("logging refused with the flag off", activity.logActivity, U(1), { ...logBase, forPlayerIds: [P(1)] }, "FAMILY_DISABLED");
  await ok("delete still works with the flag off", activity.deleteActivity, U(1), { logId: `${P(1)}_badminton_${day(14)}` });
  check("Leo's stub and family doc gone",
    (await get(db, "players", leoId)) === undefined && (await get(db, "familyMembers", leoId)) === undefined);
  await bad("updateKid refused with the flag off", family.updateKid, U(1), { playerId: mayaId, nickname: "Maya" }, "FAMILY_DISABLED");

  // ── parent account cleanup takes the kids ──
  const before = (await db.collection("familyMembers").where("managedByUid", "==", U(1)).get()).size;
  const summary = await cleanup.cleanupAccount(db, U(1));
  const after = (await db.collection("familyMembers").where("managedByUid", "==", U(1)).get()).size;
  check("cleanupAccount deletes every kid", summary.kidsDeleted === before && after === 0, `${summary.kidsDeleted}/${before}`);
  check("Maya's stub gone with the parent", (await get(db, "players", mayaId)) === undefined);
  check("every log and progress doc the parent owned is gone",
    (await db.collection("activityLogs").where("ownerUid", "==", U(1)).get()).empty &&
    (await db.collection("familyProgress").where("ownerUid", "==", U(1)).get()).empty);

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
