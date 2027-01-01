/**
 * Emulator checks for partner search (tournmate-partner-search-spec.md,
 * tournmate-kid-partner-search-spec.md): switches, pure helpers (name
 * dedupe, age groups, eligibility order), adult posts / requests / accept →
 * chat, share preview (signed out, no kid data), blocks, kid Partner cards
 * ("give to get", consent, search, eligibility, request → accept → chat),
 * reports pausing a card, daily jobs and account deletion. Runs handlers
 * directly against the Firestore emulator with a demo-* project; never a
 * real project.
 *
 * Usage (from tournmate-server/functions):
 *   npm run test:emulator-partners
 *
 * Exits non-zero if any case fails.
 */

import { initializeApp, getApps } from "firebase-admin/app";
import { Firestore, Timestamp, getFirestore } from "firebase-admin/firestore";

const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
if (!process.env.FIRESTORE_EMULATOR_HOST || !projectId.startsWith("demo-")) {
  console.error("Refusing to run: needs the Firestore emulator and a demo-* project (use npm run test:emulator-partners).");
  process.exit(1);
}
if (getApps().length === 0) initializeApp({ projectId });

/* eslint-disable @typescript-eslint/no-var-requires */
const family = require("../callables/family") as typeof import("../callables/family");
const partners = require("../callables/partners") as typeof import("../callables/partners");
const kids = require("../callables/kidPartners") as typeof import("../callables/kidPartners");
const safety = require("../callables/safetyReports") as typeof import("../callables/safetyReports");
const svc = require("../services/partners") as typeof import("../services/partners");
const jobs = require("../triggers/partnerJobs") as typeof import("../triggers/partnerJobs");
const cleanup = require("../services/accountCleanup") as typeof import("../services/accountCleanup");

let failures = 0;
let passes = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (ok) passes++; else failures++;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fn = { run: (req: any) => any };
let ipCounter = 1;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(fn: Fn, uid: string | null, data: unknown, ip?: string): Promise<any> {
  return await fn.run({ data, auth: uid ? { uid, token: {} } : undefined, rawRequest: { ip: ip ?? `10.0.0.${ipCounter}` }, acceptsStreaming: false });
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
    check(name, false, `expected ${reason}, got ${JSON.stringify(r).slice(0, 200)}`);
  } catch (e) {
    const err = e as { message?: string; code?: string; details?: { reason?: string } };
    check(name, err.details?.reason === reason, `${err.code} ${err.details?.reason}: ${err.message}`);
  }
}

const P = (n: number) => `EEEEEEEE-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
const U = (n: number) => `uid-${n}`;
const YEAR = new Date().getUTCFullYear();
const DAY = 86400_000;
const dobYearsAgo = (years: number) => Timestamp.fromDate(new Date(Date.UTC(YEAR - years, 0, 1)));
const dayKey = (offsetDays: number) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);

const COLLECTIONS = ["players", "playerPrivate", "familyMembers", "notifications", "config", "tournaments", "registrations",
  "safetyReports", "familyProgress", "rateLimits", "eventListings", "partnerPosts", "partnerRequests", "partnerShareCodes",
  "partnerChats", "partnerBlocks", "partnerCards", "kidLookingFor", "kidPartnerRequests"];

async function clear(db: Firestore): Promise<void> {
  for (const c of COLLECTIONS) {
    for (const d of (await db.collection(c).get()).docs) {
      for (const sub of await d.ref.listCollections()) for (const s of (await sub.get()).docs) await s.ref.delete();
      await d.ref.delete();
    }
  }
}

async function seed(db: Firestore): Promise<void> {
  const people: [number, string, number][] = [[1, "Priya Rao", 40], [2, "Sam Lee", 35], [3, "Hal Host", 50], [4, "Teen Tim", 16], [5, "Nora Kim", 38]];
  for (const [n, name, age] of people) {
    await db.collection("players").doc(P(n)).set({
      name, firebaseUid: U(n), genderRaw: "female", avatarId: "flame", elo: 1200, eloRatings: { pickleball: 1350 }, streak: 0, email: "",
      createdAt: Timestamp.fromMillis(Date.now() - 30 * DAY),
    });
    await db.collection("playerPrivate").doc(P(n)).set({ firebaseUid: U(n), dateOfBirth: dobYearsAgo(age), email: `p${n}@example.com`, phone: "5125550100" });
  }
}

function pureChecks(): void {
  const k = svc.nameKey("The 3rd Annual Austin Winter Open 2027!");
  check("nameKey drops filler, years, ordinals", k === "austin winter", k);
  check("similar names merge", svc.nameSimilarity(svc.nameKey("Austin Winter Open"), svc.nameKey("austin winter pickleball open")) >= svc.SAME_EVENT_SCORE);
  check("different names don't", svc.nameSimilarity(svc.nameKey("Austin Winter Open"), svc.nameKey("Dallas Spring Classic")) < svc.SAME_EVENT_SCORE);
  const base = { name: "Austin Winter Open", nameKey: "austin winter", dayKey: "2027-01-17", city: "Austin" };
  check("same event ±1 day same city", svc.sameEvent(base, { ...base, dayKey: "2027-01-18", name: "Austin Winter Open 2027" }));
  check("2 days apart is different", !svc.sameEvent(base, { ...base, dayKey: "2027-01-19" }));
  check("other city, no coords, is different", !svc.sameEvent(base, { ...base, city: "Dallas" }));
  check("nearby by coords counts", svc.sameEvent({ ...base, city: "Round Rock", lat: 30.51, lng: -97.68 }, { ...base, city: "Austin", lat: 30.27, lng: -97.74 }));
  check("badminton 12 in the year → U13", svc.kidAgeGroup("badminton", 2015, 2027)?.id === "u13");
  check("badminton 10 → U11", svc.kidAgeGroup("badminton", 2017, 2027)?.id === "u11");
  check("badminton 13 in the year → U15 (year boundary)", svc.kidAgeGroup("badminton", 2014, 2027)?.id === "u15");
  check("tennis 12 → 12 & under", svc.kidAgeGroup("tennis", 2015, 2027)?.label === "12 & under");
  check("pickleball 15 → 18U", svc.kidAgeGroup("pickleball", 2012, 2027)?.id === "u18");
  check("fits older group", svc.fitsAgeGroup("badminton", "u15", 2015, 2027) && !svc.fitsAgeGroup("badminton", "u11", 2015, 2027));
  check("mixed needs one of each", svc.divisionsFit(null, "mixed", "boys", "girls") && !svc.divisionsFit(null, "mixed", "boys", "boys"));
  check("boys' doubles needs two boys", svc.divisionsFit("boys", "doubles", "boys", "boys") && !svc.divisionsFit("boys", "doubles", "boys", "girls"));
  check("level gap note only at 2 steps", svc.levelGapNote("starting", "matches") !== null && svc.levelGapNote("learning", "matches") === null);
  check("rounded miles never below 5", svc.roundedMiles({ lat: 30.27, lng: -97.74 }, { lat: 30.27, lng: -97.74 }) === 5);
  check("short name is first + initial", svc.shortName("Priya  Rao") === "Priya R." && svc.shortName("Cher") === "Cher");
  check("rating link allow-list", svc.cleanRatingLink("https://app.utrsports.net/profiles/1") !== null);
  let threw = false;
  try { svc.cleanRatingLink("https://evil.example.com/utrsports.net"); } catch { threw = true; }
  check("other hosts refused", threw);
  threw = false;
  try { svc.cleanText("call me 512 555 0100", "note", 140); } catch { threw = true; }
  check("phone number in note refused", threw);
  check("chat allows contact with a warning", svc.cleanChatText("my email is a@b.com").contactWarning === true);
  const kid = { id: "A", nickname: "Arjun", birthYear: 2015, division: "boys", level: "matches", cardOnInSport: true };
  const target = { id: "B", birthYear: 2015, division: "boys", level: "starting", openToRequests: true };
  const event = { id: "E", label: "Junior Open", ageGroup: "u13", gameType: "doubles", division: "boys", year: 2027, closesAt: Date.now() + 10 * DAY };
  const base2 = { signedIn: true, viewerAdult: true, viewerAccountAgeMs: 10 * DAY, viewerKid: kid, sport: "badminton", sportLabel: "badminton",
    blocked: false, target, event, targetPartnered: false, viewerKidPartnered: false, pendingFromViewer: false, pendingFromTarget: false,
    declinedRecently: false, overLimit: false, now: Date.now() };
  const e = svc.requestEligibility(base2);
  check("eligible with level note", e.canRequest && e.note === "Level gap: Plays matches vs Just starting", JSON.stringify(e));
  check("order: new account → finish profile", svc.requestEligibility({ ...base2, viewerAccountAgeMs: DAY }).code === "FINISH_PROFILE");
  check("no card → turn on", svc.requestEligibility({ ...base2, viewerKid: { ...kid, cardOnInSport: false } }).label === "Turn on Arjun's badminton card to send requests");
  check("no event → choose", svc.requestEligibility({ ...base2, event: null }).code === "CHOOSE_EVENT");
  check("age group", svc.requestEligibility({ ...base2, target: { ...target, birthYear: 2013 } }).label === "Not in the U13 age group for this event");
  check("division", svc.requestEligibility({ ...base2, target: { ...target, division: "girls" } }).code === "DIVISION");
  check("declined shows 'Not available'", svc.requestEligibility({ ...base2, declinedRecently: true }).label === "Not available");
  check("closed entries", svc.requestEligibility({ ...base2, event: { ...event, closesAt: Date.now() - 1 } }).code === "ENTRIES_CLOSED");
  check("expiry = min(7d, deadline, start-2d)", svc.requestExpiry(0, 5 * DAY, null) === 3 * DAY && svc.requestExpiry(0, 30 * DAY, 4 * DAY) === 4 * DAY);
  check("card strength adds up", svc.cardStrength({
    sports: { badminton: { events: ["doubles"], level: "x", ratings: [{ asOf: "2026-12" }] } }, division: "boys", results: [1, 2],
    about: "x".repeat(60), playStyle: ["net", "power"], availability: ["weekends"], travelMiles: 25, lookingForCount: 1,
  }) === 100);
}

async function main(): Promise<void> {
  pureChecks();
  const db = getFirestore();
  await clear(db);
  await seed(db);

  // ── switches off ──
  await bad("adult search off by default", partners.createPartnerPost, U(1), { tournamentId: "T1", gameType: "mixed", divisionLabel: "Mixed 3.5", level: "3.5" }, "PARTNERS_DISABLED");
  const st0 = await ok("partnerStatus works while off", partners.partnerStatus, U(1), {});
  check("status all off", st0?.partners === false && st0?.kidPartners === false && Array.isArray(st0?.sports) && !st0.sports.includes("cricket"));
  await bad("signed out refused", partners.partnerStatus, null, {}, "UNAUTHENTICATED");
  await db.collection("config").doc("app").set({ partnersPilotUids: [U(1), U(2), U(3), U(4)] });
  await bad("pilot list doesn't cover others", partners.listPartnerPosts, U(5), { sport: "pickleball" }, "PARTNERS_DISABLED");

  // ── events ──
  const start = Timestamp.fromMillis(Date.now() + 10 * DAY);
  await db.collection("tournaments").doc("T1").set({ title: "Austin Winter Open", sportType: "pickleball", date: start, statusRaw: "scheduled",
    location: "Austin", locationLatitude: 30.2672, locationLongitude: -97.7431, timeZone: "America/Chicago", createdBy: U(3),
    registrationDeadline: Timestamp.fromMillis(Date.now() + 8 * DAY), ageGroupRaw: "open" });
  await db.collection("tournaments").doc("T-CRICKET").set({ title: "Cricket Cup", sportType: "cricket", date: start, statusRaw: "scheduled" });
  const sug = await ok("suggestEvents lists TournMate tournaments", partners.suggestEvents, U(1), { sport: "pickleball", query: "winter" });
  check("suggest shows t_T1", sug?.events?.some((e: { eventId: string }) => e.eventId === "t_T1"));
  await bad("cricket refused", partners.suggestEvents, U(1), { sport: "cricket" }, "SPORT_NOT_LIVE");
  const ext = await ok("add an outside event", partners.addExternalEvent, U(2), {
    sport: "pickleball", name: "Round Rock Classic", date: dayKey(12), timeZone: "America/Chicago", city: "Round Rock", lat: 30.5083, lng: -97.6789 });
  check("new outside event", ext?.merged === false && typeof ext?.event?.eventId === "string");
  const ext2 = await ok("same event typed differently merges", partners.addExternalEvent, U(1), {
    sport: "pickleball", name: "The Round Rock Classic 2027", date: dayKey(13), timeZone: "America/Chicago", city: "round rock" });
  check("merged into the first", ext2?.merged === true && ext2?.event?.eventId === ext?.event?.eventId);
  await bad("past date refused", partners.addExternalEvent, U(1), { sport: "pickleball", name: "Old Open", date: dayKey(-5), timeZone: "America/Chicago", city: "Austin" }, "EVENT_IN_PAST");
  await bad("link in event name refused", partners.addExternalEvent, U(1), { sport: "pickleball", name: "www.spam.com", date: dayKey(5), timeZone: "America/Chicago", city: "Austin" }, "INVALID_ARGUMENT");

  // ── adult posts ──
  await bad("under 18 refused", partners.createPartnerPost, U(4), { tournamentId: "T1", gameType: "mixed", divisionLabel: "Mixed 3.5", level: "3.5" }, "ADULT_REQUIRED");
  await bad("cricket tournament refused", partners.createPartnerPost, U(1), { tournamentId: "T-CRICKET", gameType: "doubles", divisionLabel: "Open", level: "A" }, "SPORT_NOT_LIVE");
  await bad("note with email refused", partners.createPartnerPost, U(1), { tournamentId: "T1", gameType: "mixed", divisionLabel: "Mixed 3.5", level: "3.5", note: "mail me x@y.com" }, "TEXT_REJECTED");
  const post1 = await ok("Priya posts for Austin Winter Open", partners.createPartnerPost, U(1), { tournamentId: "T1", gameType: "mixed", divisionLabel: "Mixed 3.5", level: "3.5", note: "Steady at the kitchen line" });
  const postId = post1?.post?.postId as string;
  check("post card shape: short name, rating, share link, no uid", post1?.post?.displayName === "Priya R." && post1?.post?.rating === 1350 &&
    /^https:\/\/www\.tournmate\.com\/partner\/[0-9A-Z]{10}$/.test(post1?.post?.shareUrl) && !JSON.stringify(post1).includes(U(1)));
  check("listing created with t_ key", (await db.collection("eventListings").doc("t_T1").get()).get("postCount") === 1);
  const pdoc = (await db.collection("partnerPosts").doc(postId).get()).data()!;
  check("post TTL = event + 7 days", Math.abs(pdoc.deleteAt.toMillis() - (start.toMillis() + 7 * DAY)) < 1000);
  await bad("one open post per event", partners.createPartnerPost, U(1), { eventId: "t_T1", gameType: "mixed", divisionLabel: "Mixed 3.5", level: "3.5" }, "ALREADY_POSTED");
  const post2 = await ok("Sam posts for the same event", partners.createPartnerPost, U(2), { eventId: "t_T1", gameType: "mixed", divisionLabel: "Mixed 3.5", level: "3.0" });
  check("Sam sees Priya as a match", post2?.matches?.length === 1 && post2.matches[0].postId === postId);
  const list = await ok("list by event", partners.listPartnerPosts, U(3), { eventId: "t_T1" });
  check("host sees both posts", list?.posts?.length === 2);
  const near = await ok("nearby browse", partners.listPartnerPosts, U(3), { sport: "pickleball", lat: 30.3, lng: -97.7, travelMiles: 30 });
  check("nearby finds both", near?.posts?.length === 2 && near.posts.every((p: { distanceMiles: number }) => p.distanceMiles % 5 === 0));
  const far = await ok("far away browse", partners.listPartnerPosts, U(3), { sport: "pickleball", lat: 40.7, lng: -74.0, travelMiles: 60 });
  check("far away finds none", far?.posts?.length === 0);

  // ── share preview (signed out) ──
  const code = (post1.post.shareUrl as string).split("/").pop()!;
  const prev = await ok("signed-out preview", partners.previewPartnerShare, null, { code }, "9.9.9.9");
  check("preview has event, no name", prev?.eventName === "Austin Winter Open" && prev?.status === "open" && !JSON.stringify(prev).includes("Priya"));
  await bad("unknown code", partners.previewPartnerShare, null, { code: "ZZZZZZZZZZ" }, "SHARE_INVALID", "9.9.9.9");
  for (let i = 0; i < 10; i++) { try { await call(partners.previewPartnerShare, null, { code: "YYYYYYYYYY" }, "8.8.8.8"); } catch { /* counted */ } }
  await bad("guessing codes gets rate limited", partners.previewPartnerShare, null, { code }, "RATE_LIMITED", "8.8.8.8");

  // ── requests ──
  await bad("can't request own post", partners.sendPartnerRequest, U(1), { postId }, "SELF_REQUEST");
  const rq = await ok("Sam requests Priya", partners.sendPartnerRequest, U(2), { postId, message: "Let's team up!" });
  await bad("no double request", partners.sendPartnerRequest, U(2), { postId }, "ALREADY_REQUESTED");
  const rq3 = await ok("Hal requests Priya", partners.sendPartnerRequest, U(3), { postId });
  const notif = await db.collection("notifications").where("recipientId", "==", U(1)).where("type", "==", "partner_request").get();
  check("Priya notified with sport", notif.size === 2 && notif.docs[0].get("sport") === "pickleball");
  const act = await ok("Priya's activity", partners.myPartnerActivity, U(1), {});
  check("2 incoming, Sam's level shown", act?.incoming?.length === 2 && act.incoming.some((r: { level: string }) => r.level === "3.0"));
  await bad("only the owner responds", partners.respondPartnerRequest, U(3), { requestId: rq.requestId, accept: true }, "NOT_YOURS");
  const acc = await ok("Priya accepts Sam", partners.respondPartnerRequest, U(1), { requestId: rq.requestId, accept: true });
  check("chat opened", typeof acc?.chatId === "string" && acc.chatId.startsWith("a_"));
  check("post matched, Sam's own post matched too", (await db.collection("partnerPosts").doc(postId).get()).get("status") === "matched" &&
    (await db.collection("partnerPosts").doc(post2.post.postId).get()).get("status") === "matched");
  check("other request closed", (await db.collection("partnerRequests").doc(rq3.requestId).get()).get("status") === "closed");
  await bad("accepting twice fails", partners.respondPartnerRequest, U(1), { requestId: rq.requestId, accept: true }, "REQUEST_CLOSED");
  const prev2 = await ok("preview after match", partners.previewPartnerShare, null, { code }, "7.7.7.7");
  check("matched link reads as closed… or invalid once revoked", prev2 === null || prev2?.status === "closed");

  // ── chat ──
  const chatId = acc.chatId as string;
  const m1 = await ok("Sam says hi", partners.sendPartnerChatMessage, U(2), { chatId, text: "Hi Priya! Practice Thursday?" });
  check("no contact warning", m1?.contactWarning === false);
  const m2 = await ok("number allowed with a warning", partners.sendPartnerChatMessage, U(1), { chatId, text: "Sure, text me 512 555 0100" });
  check("contact warning", m2?.contactWarning === true);
  await bad("bad words refused", partners.sendPartnerChatMessage, U(1), { chatId, text: "shit" }, "TEXT_REJECTED");
  await bad("strangers can't read", partners.listPartnerChat, U(3), { chatId }, "NOT_FOUND");
  const thread = await ok("Sam reads the chat", partners.listPartnerChat, U(2), { chatId });
  check("2 messages, oldest first, names", thread?.messages?.length === 2 && thread.messages[0].mine === true && thread.chat.otherName === "Priya R.");
  const chatDoc = (await db.collection("partnerChats").doc(chatId).get()).data()!;
  check("chat holds no phone/email from profiles", !JSON.stringify(chatDoc).includes("p1@example.com"));

  // ── block ──
  await ok("Priya blocks Sam", partners.blockPartnerUser, U(1), { chatId });
  await bad("chat ended after block", partners.sendPartnerChatMessage, U(2), { chatId, text: "hello?" }, "CHAT_CLOSED");
  const post3 = await ok("Hal posts", partners.createPartnerPost, U(3), { eventId: ext.event.eventId, gameType: "doubles", divisionLabel: "Men's 4.0", level: "4.0" });
  const samSees = await ok("Sam lists Hal's event", partners.listPartnerPosts, U(2), { eventId: ext.event.eventId });
  check("Sam sees Hal", samSees?.posts?.length === 1);
  await ok("Priya posts on Hal's event", partners.createPartnerPost, U(1), { eventId: ext.event.eventId, gameType: "doubles", divisionLabel: "Women's 3.5", level: "3.5" });
  const samSees2 = await ok("Sam lists again", partners.listPartnerPosts, U(2), { eventId: ext.event.eventId });
  check("blocked Priya hidden from Sam", samSees2?.posts?.length === 1 && samSees2.posts[0].postId === post3.post.postId);

  // ── reports ──
  const rep = await ok("report a post", safety.reportSafetyConcern, U(2), { targetType: "partner_post", targetId: post3.post.postId, reason: "other", note: "Spammy post" });
  check("report stored", rep?.status === "reported");
  await bad("can't report a chat you're not in", safety.reportSafetyConcern, U(3), { targetType: "partner_chat", targetId: chatId, reason: "bullying" }, "NOT_FOUND");

  // ── kids ──
  await db.collection("config").doc("app").set({ partnersPilotUids: [U(1), U(2), U(3)], family: true }, { merge: true });
  const arjun = (await call(family.addKid, U(1), { nickname: "Arjun", lastInitial: "P", birthYear: YEAR - 12, sports: ["badminton"], level: "matches", genderRaw: "male", consent: true })).playerId as string;
  const ravi = (await call(family.addKid, U(2), { nickname: "Ravi", lastInitial: "S", birthYear: YEAR - 12, sports: ["badminton"], level: "learning", genderRaw: "male", consent: true })).playerId as string;
  const mia = (await call(family.addKid, U(3), { nickname: "Mia", lastInitial: "H", birthYear: YEAR - 16, sports: ["badminton"], level: "learning", genderRaw: "female", consent: true })).playerId as string;
  await bad("kid partners off by default", kids.getPartnerCard, U(1), { kidId: arjun }, "KID_PARTNERS_DISABLED");
  await db.collection("config").doc("app").set({ kidPartnersPilotUids: [U(1), U(2), U(3)] }, { merge: true });
  await bad("not your kid", kids.getPartnerCard, U(2), { kidId: arjun }, "NOT_YOUR_KID");
  const g = await ok("Arjun's empty card", kids.getPartnerCard, U(1), { kidId: arjun, timeZone: "America/Chicago" });
  check("no card yet, age group computed", g?.card === null && g?.ageGroups?.badminton?.id === "u13" && g?.hasConsent === false);
  const cardIn = (metro: string, lat: number, lng: number, about = "Lefty net player who loves fast exchanges and doubles tactics.") => ({
    division: "boys", handedness: "left", about, playStyle: ["net", "lefty_friendly"], goals: ["ranked"], availability: ["weekends"],
    travelMiles: 50, metroLabel: metro, lat, lng, sports: { badminton: { events: ["doubles", "mixed"], ratings: [{ system: "USA Badminton junior ranking", value: "#42", asOf: "2026-12", url: "https://usabadminton.org/rankings/x" }] } },
  });
  await bad("about with a phone number refused", kids.upsertPartnerCard, U(1), { kidId: arjun, ...cardIn("Austin metro", 30.27, -97.74, "call 512 555 0100") }, "TEXT_REJECTED");
  await bad("tennis isn't Arjun's sport", kids.upsertPartnerCard, U(1), { kidId: arjun, ...cardIn("Austin metro", 30.27, -97.74), sports: { tennis: { events: ["doubles"] } } }, "SPORT_NOT_LIVE");
  const c1 = await ok("Arjun's card saved", kids.upsertPartnerCard, U(1), { kidId: arjun, ...cardIn("Austin metro", 30.2672, -97.7431) });
  check("card starts hidden and closed", c1?.card?.sports?.badminton?.visible === false && c1.card.sports.badminton.openToRequests === false);
  const stored = (await db.collection("partnerCards").doc(arjun).get()).data()!;
  check("metro rounded to 0.1°", stored.lat === 30.3 && stored.lng === -97.7);
  await bad("turning on needs consent", kids.setPartnerVisibility, U(1), { kidId: arjun, sport: "badminton", visible: true, openToRequests: true }, "CONSENT_REQUIRED");
  await ok("Arjun's card on with consent", kids.setPartnerVisibility, U(1), { kidId: arjun, sport: "badminton", visible: true, openToRequests: true, consentVersion: 1 });
  await ok("Ravi's card saved", kids.upsertPartnerCard, U(2), { kidId: ravi, ...cardIn("Austin metro", 30.4, -97.7) });
  await bad("Ravi's parent can't search yet (give to get)", kids.searchKidPartners, U(2), { kidId: ravi, sport: "badminton", lookingNow: false }, "NOT_ELIGIBLE_TO_SEARCH");
  await ok("Ravi on", kids.setPartnerVisibility, U(2), { kidId: ravi, sport: "badminton", visible: true, openToRequests: true, consentVersion: 1 });
  await ok("Mia's card", kids.upsertPartnerCard, U(3), { kidId: mia, ...cardIn("Austin metro", 30.3, -97.7), division: "girls" });
  await ok("Mia on", kids.setPartnerVisibility, U(3), { kidId: mia, sport: "badminton", visible: true, openToRequests: true, consentVersion: 1 });

  // A junior badminton tournament outside TournMate.
  const jr = await ok("outside junior event", partners.addExternalEvent, U(1), { sport: "badminton", name: "Austin Junior Open", date: dayKey(20), timeZone: "America/Chicago", city: "Austin", ageGroup: "u13" });
  const ev = jr.event.eventId as string;
  await ok("Arjun looking for a partner", kids.addLookingFor, U(1), { kidId: arjun, eventId: ev, gameType: "doubles" });
  await bad("Mia (16) isn't U13", kids.addLookingFor, U(3), { kidId: mia, eventId: ev, gameType: "doubles", ageGroup: "u13" }, "AGE_NOT_ELIGIBLE");
  await ok("Ravi looking too", kids.addLookingFor, U(2), { kidId: ravi, eventId: ev, gameType: "doubles" });

  const s1 = await ok("Ravi's parent searches", kids.searchKidPartners, U(2), { kidId: ravi, sport: "badminton", eventId: ev });
  const hit = s1?.results?.[0];
  check("finds Arjun only (Mia wrong age group)", s1?.results?.length === 1 && hit?.kidId === arjun);
  check("card summary: no birth year, no parent name, no raw location", hit && !("birthYear" in hit) && !JSON.stringify(hit).includes("Priya") &&
    !JSON.stringify(hit).includes("30.3") && hit.ageGroupLabel === "U13" && hit.distanceMiles % 5 === 0);
  check("eligible, level note soft", hit?.eligibility?.canRequest === true, JSON.stringify(hit?.eligibility));
  const full = await ok("full card", kids.getKidPartnerCard, U(2), { kidId: ravi, targetKidId: arjun, sport: "badminton", eventId: ev });
  check("rating link hidden before accept", Array.isArray(full?.card?.ratingLinks) && full.card.ratingLinks.length === 0 && full.card.about);
  const s2 = await ok("Mia's parent searches without an event", kids.searchKidPartners, U(3), { kidId: mia, sport: "badminton", lookingNow: false });
  check("Mia's parent sees nobody in U17 boys' doubles… (different age group)", s2?.results?.length === 0, JSON.stringify(s2?.results?.map((r: { kidId: string }) => r.kidId)));
  await bad("request without event refused", kids.sendKidPartnerRequest, U(2), { kidId: ravi, targetKidId: arjun, sport: "badminton", eventId: "nope" }, "CHOOSE_EVENT");
  const kr = await ok("Ravi's parent requests Arjun", kids.sendKidPartnerRequest, U(2), { kidId: ravi, targetKidId: arjun, sport: "badminton", eventId: ev, gameType: "doubles", message: "Hi! I'm Sam, Ravi's parent. Want to team up?" });
  await bad("second request shows pending", kids.sendKidPartnerRequest, U(2), { kidId: ravi, targetKidId: arjun, sport: "badminton", eventId: ev, gameType: "doubles" }, "REQUEST_PENDING");
  await bad("reverse request: respond to theirs", kids.sendKidPartnerRequest, U(1), { kidId: arjun, targetKidId: ravi, sport: "badminton", eventId: ev, gameType: "doubles" }, "RESPOND_TO_THEM");
  const kn = await db.collection("notifications").where("recipientId", "==", U(1)).where("type", "==", "kid_partner_request").get();
  check("Arjun's parent notified, nickname prefix, sport", kn.size === 1 && String(kn.docs[0].get("title")).startsWith("Arjun:") && kn.docs[0].get("sport") === "badminton");
  const ka = await ok("Arjun's parent accepts", kids.respondKidPartnerRequest, U(1), { requestId: kr.requestId, accept: true });
  check("kid chat opened", typeof ka?.chatId === "string" && ka.chatId.startsWith("k_"));
  const found = await db.collection("kidLookingFor").where("eventListingId", "==", ev).where("status", "==", "found").get();
  check("both kids marked Partner found", found.size === 2);
  const full2 = await ok("full card after accept", kids.getKidPartnerCard, U(2), { kidId: ravi, targetKidId: arjun, sport: "badminton" });
  check("rating link shown after accept", full2?.card?.ratingLinks?.length === 1);
  const kact = await ok("kid activity", kids.listKidPartnerActivity, U(2), {});
  check("found list", kact?.found?.length === 1 && kact.found[0].otherKid.name === "Arjun P.");
  await ok("parent chat works", partners.sendPartnerChatMessage, U(2), { chatId: ka.chatId, text: "Great, see you at practice!" });
  const pact = await ok("chat in Priya's activity", partners.myPartnerActivity, U(1), {});
  check("kid chat listed with kid names", pact?.chats?.some((c: { kind: string; kidNames: string[] }) => c.kind === "kid" && c.kidNames[0] === "Arjun P."));

  // Two reports from different parents pause a card.
  await ok("report 1 on Mia's card", safety.reportSafetyConcern, U(1), { targetType: "partner_card", targetId: mia, reason: "other", note: "Looks fake" });
  check("one report doesn't pause", (await db.collection("partnerCards").doc(mia).get()).get("status") === "active");
  await ok("report 2 on Mia's card", safety.reportSafetyConcern, U(2), { targetType: "partner_card", targetId: mia, reason: "wrong_age_group" });
  check("two reports put the card in review", (await db.collection("partnerCards").doc(mia).get()).get("status") === "review");
  await bad("a reviewed card can't be turned on", kids.setPartnerVisibility, U(3), { kidId: mia, sport: "badminton", visible: true, openToRequests: true }, "NOT_AVAILABLE");

  // ── daily jobs ──
  await db.collection("partnerPosts").doc(post3.post.postId).update({ dayKey: dayKey(-5) });
  const out = await jobs.runPartnerJobs(db);
  check("past posts expire", out.postsExpired >= 1 && (await db.collection("partnerPosts").doc(post3.post.postId).get()).get("status") === "expired");

  // ── removing a kid and deleting an account ──
  await ok("remove Ravi", family.removeKid, U(2), { playerId: ravi });
  check("Ravi's card and entries gone", !(await db.collection("partnerCards").doc(ravi).get()).exists &&
    (await db.collection("kidLookingFor").where("kidId", "==", ravi).get()).empty &&
    (await db.collection("kidPartnerRequests").where("fromKidId", "==", ravi).get()).empty);
  check("kid chat closed", (await db.collection("partnerChats").doc(ka.chatId).get()).get("closed") === true);
  const sum = await cleanup.cleanupAccount(db, U(1));
  check("account deletion clears partner data", sum.partnerDeleted > 0 &&
    (await db.collection("partnerPosts").where("ownerUid", "==", U(1)).get()).empty &&
    (await db.collection("partnerRequests").where("toUid", "==", U(1)).get()).empty &&
    (await db.collection("partnerCards").where("ownerUid", "==", U(1)).get()).empty);
  const chatAfter = (await db.collection("partnerChats").doc(chatId).get());
  check("chat closed and messages gone", chatAfter.get("closed") === true && (await chatAfter.ref.collection("messages").get()).empty);

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
