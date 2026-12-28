/**
 * Emulator checks for My Family, slice 3b (family-design.md §8.5, F9, F10):
 * register / withdraw / joinAsPartner / changePartner with forPlayerId,
 * previewEntry, birth-year age checks (KIDS_JUNIOR_ONLY, AGE_OUT_OF_RANGE),
 * pairing rules (PARTNER_NOT_ALLOWED), memberUids holding the parent's uid,
 * the flag, removeKid passing or dropping open entries, match badges
 * (matches / wins recounted after a correction), match notifications
 * routed to the parent, and the kids-session push wording.
 * Runs handlers directly against the Firestore emulator with a demo-*
 * project; never a real project.
 *
 * Usage (from tournmate-server/functions):
 *   npm run test:emulator-family-tournaments
 *
 * Exits non-zero if any case fails.
 */

import { initializeApp, getApps } from "firebase-admin/app";
import { DocumentData, Firestore, Timestamp, getFirestore } from "firebase-admin/firestore";

const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
if (!process.env.FIRESTORE_EMULATOR_HOST || !projectId.startsWith("demo-")) {
  console.error("Refusing to run: needs the Firestore emulator and a demo-* project (use npm run test:emulator-family-tournaments).");
  process.exit(1);
}
if (getApps().length === 0) initializeApp({ projectId });

/* eslint-disable @typescript-eslint/no-var-requires */
const family = require("../callables/family") as typeof import("../callables/family");
const regs = require("../callables/registrations") as typeof import("../callables/registrations");
const fm = require("../services/familyMatches") as typeof import("../services/familyMatches");
const mu = require("../services/memberUids") as typeof import("../services/memberUids");
const mn = require("../services/matchNotifications") as typeof import("../services/matchNotifications");
const adj = require("../triggers/autoDrawJob") as typeof import("../triggers/autoDrawJob");
const dt = require("../services/draw/tournament") as typeof import("../services/draw/tournament");
const psc = require("../triggers/onPlaySessionCreated") as typeof import("../triggers/onPlaySessionCreated");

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

const P = (n: number) => `EEEEEEEE-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
const U = (n: number) => `uid-${n}`;
const YEAR = new Date().getUTCFullYear();
const dobYearsAgo = (years: number) => Timestamp.fromDate(new Date(Date.UTC(YEAR - years, 0, 1)));
/** Tournaments sit 10 days out; junior ages use that date's year. */
const T_DATE = new Date(Date.now() + 10 * 86400_000);
const T_YEAR = T_DATE.getUTCFullYear();

async function clear(db: Firestore): Promise<void> {
  for (const c of ["players", "playerPrivate", "familyMembers", "notifications", "rateLimits", "config", "tournaments",
    "registrations", "matches", "teamEntries", "familyProgress", "activityLogs"]) {
    for (const d of (await db.collection(c).get()).docs) await d.ref.delete();
  }
}

async function seed(db: Firestore): Promise<void> {
  // 1: parent Priya; 2: parent Sam; 3: adult Ben; 5: organizer Ola.
  const people: [number, string, number][] = [[1, "Priya Rao", 38], [2, "Sam Lee", 41], [3, "Ben Cho", 30], [5, "Ola Org", 45]];
  for (const [n, name, age] of people) {
    await db.collection("players").doc(P(n)).set({
      name, firebaseUid: U(n), genderRaw: "female", avatarId: "flame", elo: 1200, streak: 0, email: "", createdAt: Timestamp.now(),
    });
    await db.collection("playerPrivate").doc(P(n)).set({ firebaseUid: U(n), dateOfBirth: dobYearsAgo(age) });
  }
}

async function tournament(db: Firestore, id: string, formatRaw: string, ageGroupRaw: string, sportType = "badminton"): Promise<string> {
  await db.collection("tournaments").doc(id).set({
    title: `T ${id}`, date: Timestamp.fromDate(T_DATE), registrationDeadline: Timestamp.fromMillis(T_DATE.getTime() - 86400_000),
    statusRaw: "upcoming", formatRaw, ageGroupRaw, sportType, createdBy: U(5), location: "Club",
  });
  return id;
}

const get = async (db: Firestore, c: string, id: string): Promise<DocumentData | undefined> =>
  (await db.collection(c).doc(id).get()).data();
const same = (a: unknown, b: string[]) => Array.isArray(a) && a.length === b.length && b.every((x) => a.includes(x));
async function inbox(db: Firestore, uid: string): Promise<DocumentData[]> {
  return (await db.collection("notifications").where("recipientId", "==", uid).get()).docs.map((d) => d.data());
}

async function main(): Promise<void> {
  const db = getFirestore();
  await clear(db);
  await seed(db);
  await db.collection("config").doc("app").set({ family: true });

  const kid = { lastInitial: "R", sports: ["badminton"], level: "matches", avatarId: "shuttlecock", consent: true };
  const maya: string = (await ok("Priya adds Maya (10)", family.addKid, U(1), { ...kid, nickname: "Maya", birthYear: YEAR - 10 }))?.playerId ?? "";
  const leo: string = (await ok("Priya adds Leo (8)", family.addKid, U(1), { ...kid, nickname: "Leo", birthYear: YEAR - 8 }))?.playerId ?? "";
  const teo: string = (await ok("Priya adds Teo (14)", family.addKid, U(1), { ...kid, nickname: "Teo", birthYear: YEAR - 14 }))?.playerId ?? "";
  const ava: string = (await ok("Sam adds Ava (9)", family.addKid, U(2), { ...kid, nickname: "Ava", lastInitial: "L", birthYear: YEAR - 9 }))?.playerId ?? "";

  const TJ = await tournament(db, "TJ", "openDoubles", "u13");
  const TJ2 = await tournament(db, "TJ2", "openDoubles", "u13");
  const TJ4 = await tournament(db, "TJ4", "openDoubles", "u13");
  const TU17 = await tournament(db, "TU17", "openSingles", "u17");
  const TO = await tournament(db, "TO", "openDoubles", "open");
  const TC = await tournament(db, "TC", "openDoubles", "u13", "cricket");
  const TCO = await tournament(db, "TCO", "openDoubles", "open", "cricket");

  // ── pure helpers ──
  check("u13 / u18 are junior groups", regs.isJuniorGroup("u13") && regs.isJuniorGroup("u18"));
  check("open / u24 / adult18 aren't junior groups", !regs.isJuniorGroup("open") && !regs.isJuniorGroup("u24") && !regs.isJuniorGroup("adult18"));
  const kidsLabel = psc.broadcastLabel("badminton", { audience: "kids", ageMin: 8, ageMax: 12 });
  check("kids push wording", kidsLabel.label === "Kids' Badminton" && kidsLabel.agePrefix === "Ages 8\u201312 · ", JSON.stringify(kidsLabel));
  check("family push wording", psc.broadcastLabel("pickleball", { audience: "family" }).label === "Family Pickleball");
  check("adults push wording", psc.broadcastLabel("badminton", { audience: "adults" }).label === "Badminton Open Play (18+)");
  check("everyone push wording unchanged", psc.broadcastLabel("badminton", {}).label === "Badminton Open Play");

  // ── previewEntry ──
  const pv = await ok("preview Maya in u13", regs.previewEntry, U(1), { tournamentId: TJ, forPlayerId: maya });
  check("preview: eligible", pv?.eligible === true, JSON.stringify(pv));
  check("preview: age rule", pv?.ageRule === `Under 13 in ${T_YEAR}`, pv?.ageRule);
  check("preview: age note", pv?.ageNote === `Maya turns ${T_YEAR - (YEAR - 10)} in ${T_YEAR}`, pv?.ageNote);
  check("preview: draw name", pv?.drawName === "Maya R.", pv?.drawName);
  const pvOpen = await ok("preview Maya in an open event", regs.previewEntry, U(1), { tournamentId: TO, forPlayerId: maya });
  check("preview: open event → KIDS_JUNIOR_ONLY", pvOpen?.eligible === false && pvOpen?.reasonCode === "KIDS_JUNIOR_ONLY", JSON.stringify(pvOpen));
  check("preview: open event has no age rule", pvOpen?.ageRule === null);
  const pvTeo = await ok("preview Teo (14) in u13", regs.previewEntry, U(1), { tournamentId: TJ, forPlayerId: teo });
  check("preview: Teo → AGE_OUT_OF_RANGE", pvTeo?.reasonCode === "AGE_OUT_OF_RANGE" && /Teo turns/.test(pvTeo?.reason ?? ""), pvTeo?.reason);
  const pvMe = await ok("preview for myself (adult) in an open event", regs.previewEntry, U(3), { tournamentId: TO });
  check("preview: adult eligible, draw name is theirs", pvMe?.eligible === true && pvMe?.drawName === "Ben Cho");
  await bad("preview another family's kid", regs.previewEntry, U(2), { tournamentId: TJ, forPlayerId: maya }, "NOT_YOUR_KID");

  // ── register ──
  const r1 = await ok("Priya enters Maya + Leo (siblings) in u13", regs.register, U(1), { tournamentId: TJ, forPlayerId: maya, partnerId: leo });
  const reg1 = await get(db, "registrations", r1?.registrationId ?? "-");
  check("kid entry: playerId is Maya, partner Leo", reg1?.playerId === maya && reg1?.partnerId === leo);
  check("kid entry: memberUids is the parent", same(reg1?.memberUids, [U(1)]), JSON.stringify(reg1?.memberUids));
  check("memberUidsFor maps juniors to the parent", same(await mu.memberUidsFor(db, reg1 ?? {}), [U(1)]));
  await bad("Maya again", regs.register, U(1), { tournamentId: TJ, forPlayerId: maya }, "ALREADY_REGISTERED");
  const pvAgain = await ok("preview Maya once entered", regs.previewEntry, U(1), { tournamentId: TJ, forPlayerId: maya });
  check("preview: already registered", pvAgain?.reasonCode === "ALREADY_REGISTERED" && /Maya is already/.test(pvAgain?.reason ?? ""));
  await bad("kid in an open event", regs.register, U(1), { tournamentId: TO, forPlayerId: teo }, "KIDS_JUNIOR_ONLY");
  await bad("Teo (14) in u13", regs.register, U(1), { tournamentId: TJ2, forPlayerId: teo }, "AGE_OUT_OF_RANGE");
  await bad("parent + own kid in an open event", regs.register, U(1), { tournamentId: TO, partnerId: maya }, "KIDS_JUNIOR_ONLY");
  await bad("Sam names Maya (another family) as Ava's partner", regs.register, U(2), { tournamentId: TJ2, forPlayerId: ava, partnerId: maya }, "PARTNER_NOT_ALLOWED");
  await bad("Ava with an adult stranger", regs.register, U(2), { tournamentId: TJ2, forPlayerId: ava, partnerId: P(3) }, "PARTNER_NOT_ALLOWED");
  await bad("Ben names Ava as his partner", regs.register, U(3), { tournamentId: TO, partnerId: ava }, "PARTNER_NOT_ALLOWED");
  await bad("kid in a cricket event", regs.register, U(1), { tournamentId: TC, forPlayerId: maya, team: { teamName: "Kids XI", rosterIds: [] } }, "SPORT_NOT_ALLOWED");
  await bad("junior on a team roster", regs.register, U(3), { tournamentId: TCO, team: { teamName: "Ben XI", rosterIds: [maya] } }, "PARTNER_NOT_ALLOWED");
  await bad("Sam enters Priya's kid", regs.register, U(2), { tournamentId: TJ2, forPlayerId: maya }, "NOT_YOUR_KID");
  const benTO = await ok("old app: Ben enters an open event", regs.register, U(3), { tournamentId: TO });
  check("adult entry: memberUids is their own", same((await get(db, "registrations", benTO?.registrationId ?? "-"))?.memberUids, [U(3)]));

  // ── cross-family partner up (F10) ──
  const r2 = await ok("Priya enters Maya solo in TJ2", regs.register, U(1), { tournamentId: TJ2, forPlayerId: maya });
  const reg2Id: string = r2?.registrationId ?? "-";
  await bad("adult stranger can't join a kid's entry (age first)", regs.joinAsPartner, U(3), { registrationId: reg2Id }, "INVALID_ARGUMENT");
  await ok("Sam partners Ava with Maya", regs.joinAsPartner, U(2), { registrationId: reg2Id, forPlayerId: ava });
  const reg2 = await get(db, "registrations", reg2Id);
  check("cross-family pair: partner Ava", reg2?.partnerId === ava);
  check("cross-family pair: both parents in memberUids", same(reg2?.memberUids, [U(1), U(2)]), JSON.stringify(reg2?.memberUids));
  const told = (await inbox(db, U(1))).find((n) => n.type === "partner_added");
  check("Priya told: \"Maya: New Partner\"", !!told && told.title.startsWith("Maya: New Partner") && told.forPlayerId === maya.toUpperCase(),
    told?.title);
  await bad("organizer can't pair Maya with an adult stranger", regs.changePartner, U(5), { registrationId: reg2Id, partnerId: P(3) }, "PARTNER_NOT_ALLOWED");
  await bad("Priya changes Maya's partner to Teo (14)", regs.changePartner, U(1),
    { registrationId: r1?.registrationId, forPlayerId: maya, partnerId: teo }, "AGE_OUT_OF_RANGE");
  await bad("changePartner without forPlayerId on a kid entry", regs.changePartner, U(1), { registrationId: reg2Id, partnerId: leo }, "NOT_PARTICIPANT");

  // ── withdraw ──
  await bad("Priya withdraws Maya's entry without forPlayerId", regs.withdraw, U(1), { registrationId: reg2Id }, "NOT_PARTICIPANT");
  const w1 = await ok("Sam takes Ava off (partner)", regs.withdraw, U(2), { registrationId: reg2Id, forPlayerId: ava });
  check("withdraw partner → partnerCleared", w1?.result === "partnerCleared");
  check("memberUids back to Priya only", same((await get(db, "registrations", reg2Id))?.memberUids, [U(1)]));
  const w2 = await ok("Priya withdraws Maya", regs.withdraw, U(1), { registrationId: reg2Id, forPlayerId: maya });
  check("withdraw registrant → deleted", w2?.result === "deleted" && !(await get(db, "registrations", reg2Id)));

  // ── flag ──
  await db.collection("config").doc("app").set({ family: false });
  await bad("flag off: kid entry", regs.register, U(1), { tournamentId: TJ2, forPlayerId: maya }, "FAMILY_DISABLED");
  await ok("flag off: adult entry still works", regs.register, U(5), { tournamentId: TO });
  await db.collection("config").doc("app").set({ family: true });

  // ── removeKid: open entries ──
  const r4 = await ok("Priya enters Leo + Maya (Leo first) in TJ4", regs.register, U(1), { tournamentId: TJ4, forPlayerId: leo, partnerId: maya });
  const r17 = await ok("Priya enters Teo in u17", regs.register, U(1), { tournamentId: TU17, forPlayerId: teo });
  await ok("Priya removes Teo", family.removeKid, U(1), { playerId: teo });
  check("removeKid: Teo's solo entry deleted", !(await get(db, "registrations", r17?.registrationId ?? "-")));

  // ── match badges ──
  const avaTJ = await ok("Sam enters Ava solo in TJ", regs.register, U(2), { tournamentId: TJ, forPlayerId: ava });
  const regA = r1?.registrationId as string;

  // ── draw notices reach the parent, one per kid ──
  const tjState = await dt.loadDrawState(db, TJ);
  await adj.notifyEntries(db, tjState?.entries ?? [], {
    type: "draw_generated", tournamentId: TJ, title: "The draw is out", body: "Check your first match!",
  });
  const drawP = (await inbox(db, U(1))).filter((n) => n.type === "draw_generated");
  const drawS = (await inbox(db, U(2))).filter((n) => n.type === "draw_generated");
  check("draw notice: Priya gets one per kid (Maya, Leo)", drawP.length === 2 &&
    drawP.some((n) => n.title === "Maya: The draw is out") && drawP.some((n) => n.title === "Leo: The draw is out"),
    drawP.map((n) => n.title).join(" | "));
  check("draw notice: Sam gets \"Ava: …\" with forPlayerId + tournamentId", drawS.length === 1 &&
    drawS[0].title === "Ava: The draw is out" && drawS[0].forPlayerId === ava.toUpperCase() && drawS[0].tournamentId === TJ,
    JSON.stringify(drawS));

  const regB = avaTJ?.registrationId as string;
  const match = {
    tournamentId: TJ, teamAId: regA, teamBId: regB, statusRaw: "finished", winnerRegistrationId: regA,
    teamAUids: [U(1)], teamBUids: [U(2)], sportType: "badminton", round: 1,
  };
  await db.collection("matches").doc("M1").set(match);
  await fm.refreshMatchProgress(db, match as never);
  const pm = await get(db, "familyProgress", `${maya}_badminton`);
  const pa = await get(db, "familyProgress", `${ava}_badminton`);
  check("Maya: 1 match, 1 win", pm?.matches === 1 && pm?.wins === 1, JSON.stringify({ m: pm?.matches, w: pm?.wins }));
  check("Leo (partner) counted too", (await get(db, "familyProgress", `${leo}_badminton`))?.matches === 1);
  check("Ava: 1 match, 0 wins", pa?.matches === 1 && pa?.wins === 0);
  check("Maya earned First match", !!pm?.milestones?.first_match);
  check("progress owner is the parent", pm?.ownerUid === U(1) && pa?.ownerUid === U(2));
  const milestoneNotes = () => inbox(db, U(1)).then((ns) => ns.filter((n) => n.type === "family_milestone" && n.forPlayerId === maya.toUpperCase()));
  const m1 = await milestoneNotes();
  check("Priya told \"Maya: Unlocked First match!\"", m1.length >= 1 && m1.every((n) => n.title.startsWith("Maya: Unlocked")),
    m1.map((n) => n.title).join(" | "));
  await fm.refreshMatchProgress(db, match as never);
  check("milestone push not repeated on a re-run", (await milestoneNotes()).length === m1.length);
  check("adult with no kids/progress untouched", !(await get(db, "familyProgress", `${P(3)}_badminton`)));

  const corrected = { ...match, winnerRegistrationId: regB };
  await db.collection("matches").doc("M1").set(corrected);
  check("resultChanged: winner corrected", fm.resultChanged(match as never, corrected as never));
  check("resultChanged: unrelated edit ignored", !fm.resultChanged(match as never, { ...match, round: 2 } as never));
  await fm.refreshMatchProgress(db, corrected as never);
  check("corrected: Maya 0 wins, Ava 1", (await get(db, "familyProgress", `${maya}_badminton`))?.wins === 0 &&
    (await get(db, "familyProgress", `${ava}_badminton`))?.wins === 1);
  const undone = { ...corrected, statusRaw: "scheduled", winnerRegistrationId: null };
  await db.collection("matches").doc("M1").set(undone);
  await fm.refreshMatchProgress(db, undone as never);
  check("undone: Maya's progress gone (no logs, no matches)", !(await get(db, "familyProgress", `${maya}_badminton`)));

  // ── match notifications reach the parent ──
  await db.collection("matches").doc("M1").set(match);
  const before = (await inbox(db, U(2))).length;
  await mn.notifyMatchFinished(db, "M1", match as never);
  const forAva = (await inbox(db, U(2))).slice(before).filter((n) => n.forPlayerId === ava.toUpperCase());
  check("match result to Sam as \"Ava: …\"", forAva.length === 1 && forAva[0].title.startsWith("Ava: "), forAva.map((n) => n.title).join(" | "));

  // ── removeKid after the draw / pair hand-over ──
  await ok("Priya removes Leo", family.removeKid, U(1), { playerId: leo });
  const reg4 = await get(db, "registrations", r4?.registrationId ?? "-");
  check("removeKid: Leo's pair entry passes to Maya, solo", reg4?.playerId === maya && reg4?.partnerId === undefined, JSON.stringify(reg4));
  check("removeKid: memberUids recomputed", same(reg4?.memberUids, [U(1)]));
  check("removeKid: drawn TJ entry kept as history", (await get(db, "registrations", regA))?.partnerId === leo);

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
