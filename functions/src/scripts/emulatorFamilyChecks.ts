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
  for (const c of ["players", "playerPrivate", "familyMembers", "notifications", "rateLimits", "config", "ratings"]) {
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

  // ── ratePlayer refuses juniors ──
  await bad("can't review a junior", ratings.ratePlayer, U(2), { playerId: mayaId, stars: 5 }, "RATING_NOT_ALLOWED");

  // ── removeKid ──
  await bad("other parent can't remove Leo", family.removeKid, U(2), { playerId: leoId }, "NOT_YOUR_KID");
  await db.collection("config").doc("app").set({ family: false });
  await ok("remove works with the flag off", family.removeKid, U(1), { playerId: leoId });
  check("Leo's stub and family doc gone",
    (await get(db, "players", leoId)) === undefined && (await get(db, "familyMembers", leoId)) === undefined);
  await bad("updateKid refused with the flag off", family.updateKid, U(1), { playerId: mayaId, nickname: "Maya" }, "FAMILY_DISABLED");

  // ── parent account cleanup takes the kids ──
  const before = (await db.collection("familyMembers").where("managedByUid", "==", U(1)).get()).size;
  const summary = await cleanup.cleanupAccount(db, U(1));
  const after = (await db.collection("familyMembers").where("managedByUid", "==", U(1)).get()).size;
  check("cleanupAccount deletes every kid", summary.kidsDeleted === before && after === 0, `${summary.kidsDeleted}/${before}`);
  check("Maya's stub gone with the parent", (await get(db, "players", mayaId)) === undefined);

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
