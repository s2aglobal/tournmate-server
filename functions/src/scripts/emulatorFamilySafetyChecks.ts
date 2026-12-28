/**
 * Emulator checks for My Family, slice 5 (slice5-safety-analytics-spec.md):
 * reportSafetyConcern on public, private and kids' sessions and junior
 * tournaments (validation, private-session access, kids detection,
 * duplicate and daily limits), the immediate team email, and the reporter
 * being forgotten on account deletion. Runs handlers directly against the
 * Firestore emulator with a demo-* project; never a real project.
 *
 * Usage (from tournmate-server/functions):
 *   npm run test:emulator-family-safety
 *
 * Exits non-zero if any case fails.
 */

import { initializeApp, getApps } from "firebase-admin/app";
import { DocumentData, Firestore, Timestamp, getFirestore } from "firebase-admin/firestore";

const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
if (!process.env.FIRESTORE_EMULATOR_HOST || !projectId.startsWith("demo-")) {
  console.error("Refusing to run: needs the Firestore emulator and a demo-* project (use npm run test:emulator-family-safety).");
  process.exit(1);
}
if (getApps().length === 0) initializeApp({ projectId });

/* eslint-disable @typescript-eslint/no-var-requires */
const family = require("../callables/family") as typeof import("../callables/family");
const safety = require("../callables/safetyReports") as typeof import("../callables/safetyReports");
const svc = require("../services/safetyReports") as typeof import("../services/safetyReports");
const mailer = require("../services/mailer") as typeof import("../services/mailer");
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

const P = (n: number) => `DDDDDDDD-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
const U = (n: number) => `uid-${n}`;
const YEAR = new Date().getUTCFullYear();
const dobYearsAgo = (years: number) => Timestamp.fromDate(new Date(Date.UTC(YEAR - years, 0, 1)));

async function clear(db: Firestore): Promise<void> {
  for (const c of ["players", "playerPrivate", "familyMembers", "notifications", "config", "playSessions", "privateSessions",
    "tournaments", "registrations", "safetyReports", "familyProgress", "activityLogs", "coachLinks"]) {
    for (const d of (await db.collection(c).get()).docs) {
      for (const sub of await d.ref.listCollections()) for (const s of (await sub.get()).docs) await s.ref.delete();
      await d.ref.delete();
    }
  }
}

async function seed(db: Firestore): Promise<void> {
  for (const [n, name] of [[1, "Priya Rao"], [2, "Sam Lee"], [3, "Hal Host"]] as [number, string][]) {
    await db.collection("players").doc(P(n)).set({
      name, firebaseUid: U(n), genderRaw: "female", avatarId: "flame", elo: 1200, streak: 0, email: "", createdAt: Timestamp.now(),
    });
    await db.collection("playerPrivate").doc(P(n)).set({ firebaseUid: U(n), dateOfBirth: dobYearsAgo(40) });
  }
}

const reports = async (db: Firestore): Promise<(DocumentData & { id: string })[]> =>
  (await db.collection("safetyReports").get()).docs.map((d) => ({ id: d.id, ...d.data() }));

async function main(): Promise<void> {
  const db = getFirestore();
  await clear(db);
  await seed(db);
  await db.collection("config").doc("app").set({ family: true });
  const sent: { subject: string; text: string }[] = [];
  mailer.setMailTransportForTests({ sendMail: async (m) => { sent.push(m as { subject: string; text: string }); } });

  const maya = (await call(family.addKid, U(1), {
    nickname: "Maya", lastInitial: "R", birthYear: YEAR - 10, sports: ["badminton"], level: "learning", consent: true,
  })).playerId as string;

  const start = Timestamp.fromMillis(Date.now() + 86400_000);
  const session = (extra: DocumentData) => ({ title: "Saturday rally", hostId: U(3), sportType: "badminton", date: start,
    status: "upcoming", attendeeIds: [P(3)], waitlistIds: [], ...extra });
  await db.collection("playSessions").doc("KIDS-1").set(session({ audience: "kids", attendeeIds: [maya] }));
  await db.collection("playSessions").doc("ALL-1").set(session({ title: "Open rally" }));
  await db.collection("privateSessions").doc("PRIV-1").set(session({ title: "Club night", audience: "family",
    attendeeIds: [P(3), P(1), maya], invitedUids: [] }));
  await db.collection("tournaments").doc("TJ-1").set({ title: "Junior Open", createdBy: U(3), ageGroupRaw: "u13", sportType: "badminton", date: start });
  await db.collection("registrations").doc("R-1").set({ tournamentId: "TJ-1", playerId: maya, memberUids: [U(1)] });
  await db.collection("tournaments").doc("TA-1").set({ title: "Adult Open", createdBy: U(3), ageGroupRaw: "open", sportType: "badminton", date: start });

  // ── validation ──
  await bad("signed out refused", safety.reportSafetyConcern, null, { targetType: "session", targetId: "KIDS-1", reason: "unsafe_play" }, "UNAUTHENTICATED");
  await bad("bad target type", safety.reportSafetyConcern, U(2), { targetType: "club", targetId: "KIDS-1", reason: "unsafe_play" }, "INVALID_ARGUMENT");
  await bad("bad reason", safety.reportSafetyConcern, U(2), { targetType: "session", targetId: "KIDS-1", reason: "rude" }, "INVALID_ARGUMENT");
  await bad("other needs a note", safety.reportSafetyConcern, U(2), { targetType: "session", targetId: "KIDS-1", reason: "other" }, "INVALID_ARGUMENT");
  await bad("note too long", safety.reportSafetyConcern, U(2), { targetType: "session", targetId: "KIDS-1", reason: "bullying", note: "x".repeat(501) }, "INVALID_ARGUMENT");
  await bad("unknown session", safety.reportSafetyConcern, U(2), { targetType: "session", targetId: "NOPE", reason: "bullying" }, "NOT_FOUND");
  await bad("bad id chars", safety.reportSafetyConcern, U(2), { targetType: "session", targetId: "a/b", reason: "bullying" }, "NOT_FOUND");
  await bad("unknown tournament", safety.reportSafetyConcern, U(2), { targetType: "tournament", targetId: "NOPE", reason: "bullying" }, "NOT_FOUND");
  await bad("no player profile", safety.reportSafetyConcern, "uid-none", { targetType: "session", targetId: "KIDS-1", reason: "bullying" }, "NO_PROFILE");
  check("nothing stored after refusals", (await reports(db)).length === 0);

  // ── kids session ──
  const r1 = await ok("Sam reports the kids session", safety.reportSafetyConcern, U(2),
    { targetType: "session", targetId: "kids-1", reason: "inappropriate_contact", note: "  An adult kept messaging kids.  ", platform: "ios", appVersion: "1.12" });
  check("status reported", r1?.status === "reported");
  let all = await reports(db);
  const a = all[0];
  check("one report stored with stored id", all.length === 1 && a.targetId === "KIDS-1" && a.targetType === "session");
  check("report fields", a.reporterUid === U(2) && a.reporterPlayerId === P(2) && a.reason === "inappropriate_contact" &&
    a.note === "An adult kept messaging kids." && a.appPlatform === "ios" && a.appVersion === "1.12" && a.hostUid === U(3) &&
    a.targetTitle === "Saturday rally" && a.isPrivate === false);
  check("kids detected", a.involvesKids === true && a.kidCount === 1 && a.reporterHasKidThere === false);
  check("deleteAt about a year out", Math.abs((a.deleteAt as Timestamp).toMillis() - Date.now() - svc.SAFETY_KEEP_MS) < 120_000);
  check("no nickname or birth year stored", !JSON.stringify(a).includes("Maya") && !JSON.stringify(a).includes(String(YEAR - 10)));

  const r1b = await ok("same report again", safety.reportSafetyConcern, U(2),
    { targetType: "session", targetId: "KIDS-1", reason: "inappropriate_contact" });
  check("duplicate → already_reported, nothing new", r1b?.status === "already_reported" && (await reports(db)).length === 1);

  // ── email ──
  check("alert sent once", await svc.alertOnSafetyReport(db, a.id) === true && sent.length === 1);
  const mail = sent[0];
  check("subject marks kids and reason", /Safety report \[kids\]: Inappropriate contact with a child/.test(mail?.subject ?? ""), mail?.subject);
  check("body has note, session, reporter, host", mail?.text.includes("An adult kept messaging kids.") && mail.text.includes("KIDS-1") &&
    mail.text.includes(P(2)) && mail.text.includes(U(3)) && mail.text.includes("Kids involved: yes (1 kid in it)"));
  check("retry doesn't email again", await svc.alertOnSafetyReport(db, a.id) === false && sent.length === 1);
  check("alertedAt stamped", !!(await db.collection("safetyReports").doc(a.id).get()).get("alertedAt"));
  mailer.setMailTransportForTests({ sendMail: async () => { throw new Error("smtp down"); } });
  const r2id = (await db.collection("safetyReports").add({ reason: "bullying", targetId: "X", targetType: "session", createdAt: Timestamp.now() })).id;
  check("smtp failure → false, not stamped", await svc.alertOnSafetyReport(db, r2id) === false &&
    !(await db.collection("safetyReports").doc(r2id).get()).get("alertedAt"));
  await db.collection("safetyReports").doc(r2id).delete();
  mailer.setMailTransportForTests({ sendMail: async (m) => { sent.push(m as { subject: string; text: string }); } });

  // ── everyone session, adult tournament, junior tournament ──
  await ok("report on an Everyone session", safety.reportSafetyConcern, U(2), { targetType: "session", targetId: "ALL-1", reason: "unsafe_play" });
  all = await reports(db);
  const allOne = all.find((r) => r.targetId === "ALL-1");
  check("Everyone session: no kids", allOne?.involvesKids === false && allOne?.kidCount === 0);
  await ok("report on a junior tournament", safety.reportSafetyConcern, U(2), { targetType: "tournament", targetId: "tj-1", reason: "wrong_age_group" });
  const tj = (await reports(db)).find((r) => r.targetId === "TJ-1");
  check("junior tournament: kids, organizer, title", tj?.involvesKids === true && tj?.kidCount === 1 && tj?.hostUid === U(3) &&
    tj?.targetType === "tournament" && tj?.targetTitle === "Junior Open");
  await ok("report on an adult tournament", safety.reportSafetyConcern, U(1), { targetType: "tournament", targetId: "TA-1", reason: "bullying" });
  const ta = (await reports(db)).find((r) => r.targetId === "TA-1");
  check("adult tournament: no kids", ta?.involvesKids === false);

  // ── private session access ──
  await bad("outsider can't report a private session (looks missing)", safety.reportSafetyConcern, U(2),
    { targetType: "session", targetId: "PRIV-1", reason: "bullying" }, "NOT_FOUND");
  await ok("host can report own private session", safety.reportSafetyConcern, U(3), { targetType: "session", targetId: "PRIV-1", reason: "bullying" });
  await ok("attending parent can report it", safety.reportSafetyConcern, U(1), { targetType: "session", targetId: "PRIV-1", reason: "unsafe_play" });
  const pr = (await reports(db)).find((r) => r.targetId === "PRIV-1" && r.reporterUid === U(1));
  check("private: marked private, parent has kid there", pr?.isPrivate === true && pr?.reporterHasKidThere === true && pr?.kidCount === 1);
  await db.collection("privateSessions").doc("PRIV-1").update({ invitedUids: [U(2)] });
  await ok("invited player can report it", safety.reportSafetyConcern, U(2), { targetType: "session", targetId: "PRIV-1", reason: "bullying" });

  // ── daily limit (Sam: KIDS-1, ALL-1, TJ-1, PRIV-1 = 4) ──
  await ok("5th report today", safety.reportSafetyConcern, U(2), { targetType: "session", targetId: "KIDS-1", reason: "bullying" });
  await bad("6th report today refused", safety.reportSafetyConcern, U(2), { targetType: "session", targetId: "KIDS-1", reason: "unsafe_play" }, "RATE_LIMITED");
  const dup = await ok("duplicate still answers already_reported at the limit", safety.reportSafetyConcern, U(2),
    { targetType: "session", targetId: "KIDS-1", reason: "bullying" });
  check("duplicate at limit → already_reported", dup?.status === "already_reported");

  // ── account deletion ──
  const before = (await reports(db)).filter((r) => r.reporterUid === U(2)).length;
  const summary = await cleanup.cleanupAccount(db, U(2));
  const afterAll = await reports(db);
  check("reports kept, reporter cleared", summary.safetyReportsAnonymized === before && before === 5 &&
    afterAll.filter((r) => r.reporterUid === U(2)).length === 0 &&
    afterAll.filter((r) => r.reporterDeleted === true && r.reporterPlayerId === null && r.reporterName === null).length === 5);
  check("other reporters untouched", afterAll.filter((r) => r.reporterUid === U(1)).length === 2);
  const again = await cleanup.cleanupAccount(db, U(2));
  check("cleanup is idempotent", again.safetyReportsAnonymized === 0);

  mailer.setMailTransportForTests(null);
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
