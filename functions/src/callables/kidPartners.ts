import { onCall } from "firebase-functions/v2/https";
import { DocumentData, FieldValue, Firestore, Query, Timestamp, Transaction, getFirestore } from "firebase-admin/firestore";
import { fail, FailReason } from "./errors";
import { CALLABLE_OPTS, Data, dataOf, requirePlayer, requireUid } from "./shared";
import { kidSports } from "./family";
import { openChat, sportEmoji } from "./partners";
import { FAMILY_MEMBERS, FamilyMemberDoc, requireAdult, requireOwnKid, yearIn } from "../services/family";
import { FAMILY_PROGRESS, progressId } from "../services/familyProgress";
import { PlayerRef, playerById, playerForUid } from "../services/identity";
import { notifyPlayer } from "../services/notifyPlayer";
import { countRate, overRate } from "../services/privateSessions";
import {
  ABOUT_MAX, AVAILABILITY, CARD_CONSENT_VERSION, DAY_MS, EVENTS, EVENT_LISTINGS, FINISHES, GOALS, HANDEDNESS, KID_DEFAULT_TRAVEL_MILES,
  KID_LOOKING_FOR, KID_LOOKING_FOR_MAX, KID_OPEN_REQUESTS_PER_EVENT, KID_OPEN_REQUESTS_PER_KID, KID_PARTNER_REQUESTS,
  KID_REQUESTS_PER_DAY, KID_REQUEST_MESSAGE_MAX, KID_RESULTS_MAX, KID_RATINGS_PER_SPORT, KID_HIGHLIGHTS_MAX, PARTNER_CARDS,
  PLAY_STYLES, PREFERRED_LEVELS, RATING_SYSTEMS, DIVISIONS, GAME_TYPES, Eligibility, EligibilityCode,
  ageGroupLabel, blockSet, blockedEitherWay, cardStrength, cleanLabel, cleanRatingLink, cleanText, closesAt, compact,
  fitsAgeGroup, kidAgeGroup, kidAgeGroups, ms, pickList, pickOne, requestEligibility, requestExpiry, requireKidPartnersEnabled,
  roundedMiles, shortName, sportLabel, strengthHint, MIN_ACCOUNT_AGE_MS,
} from "../services/partners";
import { eventCard, eventLabel, readListing, readListings, resolveListing } from "../services/eventListings";

/*
 * Kid partner search (tournmate-kid-partner-search-spec.md). Parents only,
 * behind config/app.kidPartners (or kidPartnersPilotUids) AND My Family.
 *
 *   getPartnerCard({ kidId, timeZone? })                       own kid → { card, consentVersion, hasConsent, ageGroups, sports, ratingSystems, coachNotes }
 *   upsertPartnerCard({ kidId, ...fields })                    -> { card }
 *   setPartnerVisibility({ kidId, sport, visible, openToRequests, consentVersion? }) -> { card }
 *   addPartnerResult / removePartnerResult                     -> { card }
 *   addLookingFor({ kidId, eventId|tournamentId, gameType, ageGroup? }) / closeLookingFor({ kidId, lookingForId }) -> { card }
 *   searchKidPartners({ kidId, sport, eventId?, gameType?, ageGroup?, division?, travelMiles?, lookingNow?, verifiedOnly? }) -> { results }
 *   getKidPartnerCard({ kidId, targetKidId, sport, eventId? }) -> { card }
 *   sendKidPartnerRequest({ kidId, targetKidId, sport, eventId, gameType, message? }) -> { requestId, expiresAt }
 *   respondKidPartnerRequest({ requestId, accept })            -> { status, chatId }
 *   withdrawKidPartnerRequest({ requestId })                   -> { ok }
 *   listKidPartnerActivity({ kidId? })                         -> { incoming, sent, found }
 *
 * Privacy (spec §4): cards are off by default per sport; only signed-in 18+
 * parents whose own kid has a card ON in that sport can search ("give to
 * get"); never shown: birth year, school, photo, exact location (metro only,
 * distance rounded to 5 mi), parent name before accept, phone, email.
 * Rating links only after an accepted request between the two families.
 * Nothing here is reachable signed out, from the website, or from MCP.
 * Storage: partnerCards/{kidId} (results kept as an array on the card, max 20),
 * kidLookingFor/{kidId}_{eventId}, kidPartnerRequests/{fromKid}_{toKid}_{eventId}.
 */

const RATE_MESSAGE = "You've done that a lot today. Try again tomorrow.";
const NOT_ELIGIBLE_MESSAGE = "Turn on your child's Partner card for this sport to search.";
const SEARCHES_PER_HOUR = 60;
const LOOKING_KEEP_MS = 7 * DAY_MS;
const KID_REQUEST_KEEP_MS = 30 * DAY_MS;

type Card = DocumentData;

function kidArg(d: Data, key = "kidId"): string {
  const v = d[key];
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(v)) fail("invalid-argument", "INVALID_ARGUMENT", `Missing ${key}.`);
  return v.toUpperCase();
}

function idArg(d: Data, key: string): string {
  const v = d[key];
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(v)) fail("invalid-argument", "INVALID_ARGUMENT", `Missing ${key}.`);
  return v;
}

const get = async (q: Query, tx?: Transaction) => (tx ? tx.get(q) : q.get());
const getDoc = async (ref: FirebaseFirestore.DocumentReference, tx?: Transaction) => (tx ? tx.get(ref) : ref.get());

/** Signed in, kid partners on, a player profile, 18+ by DOB. */
async function parentCaller(db: Firestore, uid: string): Promise<PlayerRef> {
  await requireKidPartnersEnabled(db, uid);
  const me = await requirePlayer(db, uid);
  await requireAdult(db, me, undefined, "Kid partner search is for parents and guardians aged 18 or over. Add your date of birth in your profile.");
  return me;
}

function divisionOf(fam: FamilyMemberDoc | DocumentData, card?: Card | null): string | null {
  if (card?.division === "boys" || card?.division === "girls") return card.division;
  const g = String(fam.genderRaw ?? "").toLowerCase();
  return g === "male" ? "boys" : g === "female" ? "girls" : null;
}

function kidName(fam: DocumentData): string {
  return fam.lastInitial ? `${fam.nickname} ${fam.lastInitial}.` : String(fam.nickname ?? "Player");
}

/** The parent's own view of the card. */
function myCardResponse(kidId: string, c: Card, lookingFor: DocumentData[], year: number): Record<string, unknown> {
  const sports: Record<string, unknown> = {};
  for (const [s, v] of Object.entries((c.sports ?? {}) as Record<string, DocumentData>)) {
    const g = typeof c.birthYear === "number" ? kidAgeGroup(s, c.birthYear, year) : null;
    sports[s] = {
      visible: v.visible === true,
      openToRequests: v.openToRequests === true,
      events: v.events ?? [],
      ratings: (v.ratings ?? []).map((r: DocumentData) => ({ system: r.system, value: r.value, asOf: r.asOf, url: r.url ?? null })),
      ageGroup: g?.id ?? null,
      ageGroupLabel: g?.label ?? null,
    };
  }
  const full = { ...c, lookingForCount: lookingFor.filter((l) => l.status === "looking").length };
  return {
    kidId,
    displayName: c.displayName,
    division: c.division ?? null,
    handedness: c.handedness ?? null,
    about: c.about ?? null,
    playStyle: c.playStyle ?? [],
    goals: c.goals ?? [],
    availability: c.availability ?? [],
    travelMiles: c.travelMiles ?? KID_DEFAULT_TRAVEL_MILES,
    metroLabel: c.metroLabel ?? null,
    preferredLevel: c.preferredLevel ?? null,
    coachHighlightIds: (c.coachHighlights ?? []).map((h: DocumentData) => h.noteId),
    sports,
    results: (c.results ?? []).map(resultResponse),
    lookingFor: lookingFor.map((l) => ({
      lookingForId: l.id, eventId: l.eventListingId, eventLabel: l.eventLabel, dayKey: l.dayKey ?? null,
      gameType: l.gameType, ageGroup: l.ageGroup ?? null, division: l.division ?? null, status: l.status,
    })),
    strength: cardStrength(full),
    hint: strengthHint(full),
    status: c.status ?? "active",
  };
}

function resultResponse(r: DocumentData): Record<string, unknown> {
  return { resultId: r.id, name: r.name, month: r.month, city: r.city ?? null, event: r.event, finish: r.finish, verified: r.verified === true, sport: r.sport };
}

async function lookingForOf(db: Firestore, kidId: string): Promise<DocumentData[]> {
  const snap = await db.collection(KID_LOOKING_FOR).where("kidId", "==", kidId).limit(50).get();
  return snap.docs.map((d): DocumentData => ({ id: d.id, ...d.data() })).filter((l) => l.status !== "closed");
}

async function verifiedStats(db: Firestore, kidId: string, sport: string): Promise<Record<string, unknown>> {
  const p = await db.collection(FAMILY_PROGRESS).doc(progressId(kidId, sport)).get();
  const matches = Number(p.get("matches") ?? 0);
  const wins = Number(p.get("wins") ?? 0);
  return {
    matches,
    winRate: matches >= 5 ? Math.round((wins / matches) * 100) : null,
    sessions: Number(p.get("sessions") ?? 0),
    activeWeeks: Number(p.get("bestStreakWeeks") ?? p.get("streakWeeks") ?? 0),
    lastPlayedOn: p.get("lastPlayedOn") ?? null,
  };
}

/** What another parent sees in search (never birth year, school, photo, address, parent name). */
function summary(
  c: Card, sport: string, year: number, viewerCard: Card | null, stats: Record<string, unknown>, looking: DocumentData[], eligibility: Eligibility,
): Record<string, unknown> {
  const s = (c.sports?.[sport] ?? {}) as DocumentData;
  const g = kidAgeGroup(sport, c.birthYear, year);
  return {
    kidId: c.kidId,
    displayName: c.displayName,
    avatarId: c.avatarId ?? null,
    sport,
    ageGroup: g?.id ?? null,
    ageGroupLabel: g?.label ?? null,
    division: c.division ?? null,
    level: c.level ?? null,
    metroLabel: c.metroLabel ?? null,
    distanceMiles: viewerCard ? roundedMiles(viewerCard, c) : null,
    events: s.events ?? [],
    ratings: (s.ratings ?? []).map((r: DocumentData) => ({ system: r.system, value: r.value, asOf: r.asOf })),
    verified: stats,
    lookingFor: looking.filter((l) => l.sport === sport).map((l) => ({
      eventId: l.eventListingId, eventLabel: l.eventLabel, gameType: l.gameType, ageGroup: l.ageGroup ?? null, status: l.status,
    })),
    playStyle: c.playStyle ?? [],
    handedness: c.handedness ?? null,
    strength: cardStrength({ ...c, lookingForCount: looking.filter((l) => l.status === "looking").length }),
    eligibility,
  };
}

// ─── Eligibility context ────────────────────────────────

interface Ctx {
  uid: string;
  me: PlayerRef;
  myKidId: string;
  myKid: FamilyMemberDoc;
  myCard: Card | null;
  sport: string;
}

/** The viewer's account age (ms) from the player doc's createdAt. */
function accountAgeMs(me: PlayerRef, now: number): number {
  const c = me.data.createdAt;
  return c instanceof Timestamp ? now - c.toMillis() : MIN_ACCOUNT_AGE_MS;
}

function eventYear(event: DocumentData): number {
  return Number(String(event.dayKey ?? "").slice(0, 4)) || new Date().getUTCFullYear();
}

/** The event the viewer's kid plays: explicit gameType/ageGroup, else their own "looking for" entry, else the listing. */
function eventTerms(
  eventId: string, event: DocumentData, ctx: Ctx, gameTypeArg: unknown, ageGroupArg: unknown, mine?: DocumentData | null,
): { id: string; label: string; ageGroup: string | null; gameType: string; division: string | null; year: number; closesAt: number } {
  const gameType = typeof gameTypeArg === "string" && (GAME_TYPES as readonly string[]).includes(gameTypeArg)
    ? gameTypeArg : (mine?.gameType ?? "doubles");
  const ageGroup = typeof ageGroupArg === "string" && kidAgeGroups(ctx.sport).some((g) => g.id === ageGroupArg)
    ? ageGroupArg : (mine?.ageGroup ?? event.ageGroup ?? null);
  const myDivision = divisionOf(ctx.myKid, ctx.myCard);
  return {
    id: eventId,
    label: eventLabel(event),
    ageGroup,
    gameType,
    division: gameType === "mixed" ? null : myDivision,
    year: eventYear(event),
    closesAt: closesAt(ms(event.startDate) ?? 0, ms(event.entryDeadline)),
  };
}

async function pairState(db: Firestore, a: string, b: string, eventId: string, tx?: Transaction) {
  const [ab, ba] = await Promise.all([
    getDoc(db.collection(KID_PARTNER_REQUESTS).doc(`${a}_${b}_${eventId}`), tx),
    getDoc(db.collection(KID_PARTNER_REQUESTS).doc(`${b}_${a}_${eventId}`), tx),
  ]);
  const now = Date.now();
  const pending = (s: FirebaseFirestore.DocumentSnapshot) => s.exists && s.get("status") === "pending" && (ms(s.get("expiresAt")) ?? 0) > now;
  return {
    ab,
    pendingFromViewer: pending(ab),
    pendingFromTarget: pending(ba),
    pendingExpiresAt: pending(ab) ? ms(ab.get("expiresAt")) : null,
    declinedRecently: ab.exists && ab.get("status") === "declined" && now - (ms(ab.get("respondedAt")) ?? 0) < 30 * DAY_MS,
  };
}

async function partneredKids(db: Firestore, eventId: string, kids: string[], tx?: Transaction): Promise<Set<string>> {
  const snap = await get(db.collection(KID_LOOKING_FOR).where("eventListingId", "==", eventId).where("status", "==", "found"), tx);
  return new Set(snap.docs.map((d) => String(d.get("kidId"))).filter((k) => kids.includes(k)));
}

async function overLimit(db: Firestore, uid: string, kidId: string, eventId: string | null, tx?: Transaction): Promise<boolean> {
  if (await overRate(db, uid, "kidPartnerRequests", KID_REQUESTS_PER_DAY, DAY_MS)) return true;
  const open = await get(db.collection(KID_PARTNER_REQUESTS).where("fromKidId", "==", kidId).where("status", "==", "pending"), tx);
  const now = Date.now();
  const live = open.docs.filter((r) => (ms(r.get("expiresAt")) ?? 0) > now);
  if (live.length >= KID_OPEN_REQUESTS_PER_KID) return true;
  return !!eventId && live.filter((r) => r.get("eventListingId") === eventId).length >= KID_OPEN_REQUESTS_PER_EVENT;
}

async function loadCtx(db: Firestore, uid: string, me: PlayerRef, kidId: string, sport: string, tx?: Transaction): Promise<Ctx> {
  const kid = await requireOwnKid(db, uid, kidId, tx);
  const cardSnap = await getDoc(db.collection(PARTNER_CARDS).doc(kid.id), tx);
  return { uid, me, myKidId: kid.id, myKid: kid.data, myCard: cardSnap.exists ? cardSnap.data()! : null, sport };
}

function cardOn(card: Card | null, sport: string): boolean {
  return !!card && card.status === "active" && card.sports?.[sport]?.visible === true;
}

// ─── Own card ───────────────────────────────────────────

async function requireSportFor(db: Firestore, kid: FamilyMemberDoc, raw: unknown): Promise<string> {
  const allowed = (await kidSports(db)).filter((s) => (kid.sports ?? []).includes(s));
  if (typeof raw !== "string" || !allowed.includes(raw)) {
    fail("invalid-argument", "SPORT_NOT_LIVE", "Pick one of your child's sports: pickleball, tennis or badminton.");
  }
  return raw;
}

async function cardResponse(db: Firestore, kidId: string, card: Card, timeZone: unknown) {
  return myCardResponse(kidId, card, await lookingForOf(db, kidId), yearIn(timeZone));
}

export const getPartnerCard = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  await parentCaller(db, uid);
  const d = dataOf(req);
  const kid = await requireOwnKid(db, uid, kidArg(d));
  const year = yearIn(d.timeZone);
  const allowed = (await kidSports(db)).filter((s) => (kid.data.sports ?? []).includes(s));
  const snap = await db.collection(PARTNER_CARDS).doc(kid.id).get();
  const ageGroups: Record<string, unknown> = {};
  for (const s of allowed) ageGroups[s] = kidAgeGroup(s, kid.data.birthYear, year);
  const notes = await db.collection(FAMILY_MEMBERS).doc(kid.id).collection("coachNotes").where("status", "==", "shown").limit(30).get();
  const ratingSystems: Record<string, string[]> = {};
  for (const s of allowed) ratingSystems[s] = RATING_SYSTEMS[s] ?? ["Other"];
  return {
    card: snap.exists ? myCardResponse(kid.id, snap.data()!, await lookingForOf(db, kid.id), year) : null,
    consentVersion: CARD_CONSENT_VERSION,
    hasConsent: snap.exists && snap.get("consentVersion") === CARD_CONSENT_VERSION,
    ageGroups,
    sports: allowed,
    ratingSystems,
    coachNotes: notes.docs.map((n) => ({
      noteId: n.id, text: String(n.get("text") ?? "").slice(0, 140), month: monthOf(n.get("createdAt")), sport: n.get("sport") ?? null,
    })),
  };
});

function monthOf(t: unknown): string | null {
  return t instanceof Timestamp ? t.toDate().toISOString().slice(0, 7) : null;
}

function cleanMonth(raw: unknown, key: string): string {
  if (typeof raw !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(raw)) fail("invalid-argument", "INVALID_ARGUMENT", `Pick the ${key} month.`);
  const now = new Date().toISOString().slice(0, 7);
  if (raw > now || raw < "2000-01") fail("invalid-argument", "INVALID_ARGUMENT", `Pick the ${key} month.`);
  return raw;
}

function cleanRatings(raw: unknown, sport: string): DocumentData[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > KID_RATINGS_PER_SPORT) fail("invalid-argument", "LIMIT_REACHED", `Add up to ${KID_RATINGS_PER_SPORT} ratings per sport.`);
  const systems = RATING_SYSTEMS[sport] ?? ["Other"];
  return raw.map((r) => {
    const x = (r ?? {}) as Data;
    if (typeof x.system !== "string" || !systems.includes(x.system)) fail("invalid-argument", "INVALID_ARGUMENT", "Pick a rating system.");
    return {
      system: x.system,
      value: cleanLabel(x.value, "rating", 20),
      asOf: cleanMonth(x.asOf, "rating"),
      url: cleanRatingLink(x.url),
      selfReported: true,
    };
  });
}

export const upsertPartnerCard = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  await parentCaller(db, uid);
  const d = dataOf(req);
  const kid = await requireOwnKid(db, uid, kidArg(d));
  const allowed = (await kidSports(db)).filter((s) => (kid.data.sports ?? []).includes(s));
  const rawSports = (d.sports ?? {}) as Record<string, Data>;
  if (typeof rawSports !== "object" || Array.isArray(rawSports) || Object.keys(rawSports).length === 0) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Pick at least one sport.");
  }
  const division = pickOne(d.division, DIVISIONS, "Boys or Girls");
  const handedness = pickOne(d.handedness, HANDEDNESS, "handedness");
  const about = cleanText(d.about, "About", ABOUT_MAX);
  const playStyle = pickList(d.playStyle, PLAY_STYLES, "play style");
  const goals = pickList(d.goals, GOALS, "goals");
  const availability = pickList(d.availability, AVAILABILITY, "availability");
  const preferredLevel = pickOne(d.preferredLevel, PREFERRED_LEVELS, "preferred level");
  let travelMiles = KID_DEFAULT_TRAVEL_MILES;
  if (d.travelMiles !== undefined && d.travelMiles !== null) {
    if (![10, 25, 50, 100].includes(d.travelMiles as number)) fail("invalid-argument", "INVALID_ARGUMENT", "Pick how far you can travel.");
    travelMiles = d.travelMiles as number;
  }
  const metroLabel = cleanLabel(d.metroLabel, "metro area", 40);
  // Metro centre only, rounded to 0.1° (~10 km): never a home or school.
  const metro = (v: unknown, lim: number) => (typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= lim ? Math.round(v * 10) / 10 : null);
  const lat = metro(d.lat, 90);
  const lng = metro(d.lng, 180);

  const highlightIds = Array.isArray(d.coachHighlightIds) ? [...new Set(d.coachHighlightIds as unknown[])] : [];
  if (highlightIds.length > KID_HIGHLIGHTS_MAX) fail("invalid-argument", "LIMIT_REACHED", `Pick up to ${KID_HIGHLIGHTS_MAX} coach notes.`);
  const coachHighlights: DocumentData[] = [];
  for (const id of highlightIds) {
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) fail("invalid-argument", "INVALID_ARGUMENT", "Pick a coach note.");
    const n = await db.collection(FAMILY_MEMBERS).doc(kid.id).collection("coachNotes").doc(id).get();
    if (!n.exists || n.get("status") !== "shown") fail("invalid-argument", "INVALID_ARGUMENT", "Pick a note you've approved.");
    coachHighlights.push({ noteId: id, text: String(n.get("text") ?? "").slice(0, 140), month: monthOf(n.get("createdAt")) });
  }

  const ref = db.collection(PARTNER_CARDS).doc(kid.id);
  const card = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const prev = snap.exists ? snap.data()! : null;
    const sports: Record<string, DocumentData> = {};
    for (const [s, v] of Object.entries(rawSports)) {
      if (!allowed.includes(s)) fail("invalid-argument", "SPORT_NOT_LIVE", "Pick one of your child's sports: pickleball, tennis or badminton.");
      const events = pickList((v ?? {}).events, EVENTS, "events");
      if (events.length === 0) fail("invalid-argument", "INVALID_ARGUMENT", `Pick the events your child plays in ${sportLabel(s)}.`);
      const before = (prev?.sports?.[s] ?? {}) as DocumentData;
      sports[s] = {
        visible: before.visible === true,
        openToRequests: before.openToRequests === true,
        events,
        ratings: cleanRatings((v ?? {}).ratings, s),
      };
    }
    const next = compact({
      ownerUid: uid,
      kidId: kid.id,
      displayName: kidName(kid.data),
      avatarId: kid.data.avatarId ?? null,
      birthYear: kid.data.birthYear,
      level: kid.data.level ?? null,
      division,
      handedness,
      about: about || null,
      playStyle,
      goals,
      availability,
      travelMiles,
      metroLabel,
      lat,
      lng,
      preferredLevel,
      coachHighlights,
      sports,
      results: prev?.results ?? [],
      status: prev?.status ?? "active",
      consentVersion: prev?.consentVersion ?? null,
      consentAt: prev?.consentAt ?? null,
      reportCount: prev?.reportCount ?? 0,
      createdAt: prev?.createdAt ?? Timestamp.now(),
      updatedAt: Timestamp.now(),
      lastActiveAt: Timestamp.now(),
    });
    tx.set(ref, next);
    return next;
  });
  return { card: await cardResponse(db, kid.id, card, d.timeZone) };
});

export const setPartnerVisibility = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  await parentCaller(db, uid);
  const d = dataOf(req);
  const kid = await requireOwnKid(db, uid, kidArg(d));
  if (typeof d.visible !== "boolean" || typeof d.openToRequests !== "boolean") fail("invalid-argument", "INVALID_ARGUMENT", "Choose on or off.");
  const sport = typeof d.sport === "string" ? d.sport : "";
  const visible = d.visible;
  const open = visible && d.openToRequests; // hidden cards can't take requests
  const ref = db.collection(PARTNER_CARDS).doc(kid.id);
  const card = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || !snap.get(`sports.${sport}`)) fail("failed-precondition", "NOT_FOUND", "Fill in the Partner card for this sport first.");
    const c = snap.data()!;
    const update: DocumentData = {
      [`sports.${sport}.visible`]: visible,
      [`sports.${sport}.openToRequests`]: open,
      updatedAt: Timestamp.now(),
      lastActiveAt: Timestamp.now(),
    };
    if (visible && c.consentVersion !== CARD_CONSENT_VERSION) {
      if (d.consentVersion !== CARD_CONSENT_VERSION) {
        fail("failed-precondition", "CONSENT_REQUIRED", "Please read and agree to how the Partner card is shared.");
      }
      update.consentVersion = CARD_CONSENT_VERSION;
      update.consentAt = Timestamp.now();
    }
    if (visible && c.status === "review") fail("failed-precondition", "NOT_AVAILABLE", "This card is paused while we review a report.");
    if (visible && c.status === "paused") update.status = "active";
    tx.update(ref, update);
    const next: DocumentData = { ...c, ...update, sports: { ...c.sports, [sport]: { ...c.sports[sport], visible, openToRequests: open } } };
    if (update.status) next.status = update.status;
    return next;
  });
  return { card: await cardResponse(db, kid.id, card, d.timeZone) };
});

export const addPartnerResult = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  await parentCaller(db, uid);
  const d = dataOf(req);
  const kid = await requireOwnKid(db, uid, kidArg(d));
  const sport = await requireSportFor(db, kid.data, d.sport);
  const name = cleanLabel(d.name, "tournament name", 80);
  const month = cleanMonth(d.month, "tournament");
  const city = cleanLabel(d.city, "city", 60, false) || null;
  const event = pickOne(d.event, EVENTS, "event") ?? "doubles";
  const finish = pickOne(d.finish, FINISHES, "finish") ?? "played";
  let verified = false;
  let eventListingId: string | null = null;
  if (typeof d.eventId === "string" && d.eventId.startsWith("t_") && /^[A-Za-z0-9_-]{3,130}$/.test(d.eventId)) {
    eventListingId = d.eventId;
    const tid = d.eventId.slice(2);
    const ids = [kid.id, kid.id.toLowerCase()];
    const asPlayer = await db.collection("registrations").where("tournamentId", "==", tid).where("playerId", "in", ids).limit(1).get();
    const asPartner = asPlayer.empty ? await db.collection("registrations").where("tournamentId", "==", tid).where("partnerId", "in", ids).limit(1).get() : asPlayer;
    verified = !asPartner.empty; // only a TournMate entry counts as Verified; the finish itself is still what the parent says
  }
  const ref = db.collection(PARTNER_CARDS).doc(kid.id);
  const card = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) fail("failed-precondition", "NOT_FOUND", "Fill in the Partner card first.");
    const results = (snap.get("results") ?? []) as DocumentData[];
    if (results.length >= KID_RESULTS_MAX) fail("resource-exhausted", "LIMIT_REACHED", `You can add up to ${KID_RESULTS_MAX} tournaments.`);
    const row = { id: db.collection("_").doc().id, name, month, city, sport, event, finish, verified, eventListingId, createdAt: Timestamp.now() };
    const next = [...results, row].sort((a, b) => String(b.month).localeCompare(String(a.month)));
    tx.update(ref, { results: next, updatedAt: Timestamp.now(), lastActiveAt: Timestamp.now() });
    return { ...snap.data()!, results: next };
  });
  return { card: await cardResponse(db, kid.id, card, d.timeZone) };
});

export const removePartnerResult = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  await parentCaller(db, uid);
  const d = dataOf(req);
  const kid = await requireOwnKid(db, uid, kidArg(d));
  const resultId = idArg(d, "resultId");
  const ref = db.collection(PARTNER_CARDS).doc(kid.id);
  const card = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) fail("not-found", "NOT_FOUND", "We couldn't find that.");
    const next = ((snap.get("results") ?? []) as DocumentData[]).filter((r) => r.id !== resultId);
    tx.update(ref, { results: next, updatedAt: Timestamp.now() });
    return { ...snap.data()!, results: next };
  });
  return { card: await cardResponse(db, kid.id, card, d.timeZone) };
});

export const addLookingFor = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  await parentCaller(db, uid);
  const d = dataOf(req);
  const kid = await requireOwnKid(db, uid, kidArg(d));
  const gameType = pickOne(d.gameType, GAME_TYPES, "event type") ?? "doubles";
  const live = await kidSports(db);
  const cardRef = db.collection(PARTNER_CARDS).doc(kid.id);
  const card = await db.runTransaction(async (tx) => {
    const cardSnap = await tx.get(cardRef);
    if (!cardSnap.exists) fail("failed-precondition", "NOT_FOUND", "Fill in the Partner card first.");
    const c = cardSnap.data()!;
    const listing = await resolveListing(db, tx, {
      eventId: typeof d.eventId === "string" ? d.eventId : undefined,
      tournamentId: typeof d.tournamentId === "string" ? d.tournamentId : undefined,
    }, live);
    const sport = listing.data.sport as string;
    if (!c.sports?.[sport]) fail("failed-precondition", "SPORT_NOT_LIVE", `Add ${sportLabel(sport)} to the Partner card first.`);
    const year = eventYear(listing.data);
    const ageGroup = typeof d.ageGroup === "string" && kidAgeGroups(sport).some((g) => g.id === d.ageGroup)
      ? d.ageGroup : (listing.data.ageGroup && kidAgeGroups(sport).some((g) => g.id === listing.data.ageGroup)
        ? listing.data.ageGroup : kidAgeGroup(sport, kid.data.birthYear, year)?.id ?? null);
    if (!ageGroup || !fitsAgeGroup(sport, ageGroup, kid.data.birthYear, year)) {
      fail("failed-precondition", "AGE_NOT_ELIGIBLE", `Your child isn't in the ${ageGroupLabel(sport, ageGroup) ?? "right"} age group for this event.`);
    }
    const id = `${kid.id}_${listing.id}`;
    const ref = db.collection(KID_LOOKING_FOR).doc(id);
    const existing = await tx.get(ref);
    const open = await tx.get(db.collection(KID_LOOKING_FOR).where("kidId", "==", kid.id).where("status", "==", "looking"));
    if (!existing.exists && open.size >= KID_LOOKING_FOR_MAX) fail("resource-exhausted", "LIMIT_REACHED", `Up to ${KID_LOOKING_FOR_MAX} tournaments at a time.`);
    if (existing.exists && existing.get("status") === "found") fail("failed-precondition", "ALREADY_PARTNERED", "Your child already has a partner for this event.");
    const start = ms(listing.data.startDate) ?? Date.now();
    tx.set(ref, {
      kidId: kid.id,
      ownerUid: uid,
      sport,
      eventListingId: listing.id,
      eventLabel: eventLabel(listing.data),
      dayKey: listing.data.dayKey,
      gameType,
      ageGroup,
      division: gameType === "mixed" ? null : divisionOf(kid.data, c),
      status: "looking",
      createdAt: existing.exists ? existing.get("createdAt") : Timestamp.now(),
      updatedAt: Timestamp.now(),
      deleteAt: Timestamp.fromMillis(start + LOOKING_KEEP_MS),
    });
    if (!existing.exists || existing.get("status") !== "looking") {
      tx.set(db.collection(EVENT_LISTINGS).doc(listing.id), { kidLookingCount: FieldValue.increment(1) }, { merge: true });
    }
    tx.update(cardRef, { lastActiveAt: Timestamp.now() });
    return c;
  });
  return { card: await cardResponse(db, kid.id, card, d.timeZone) };
});

export const closeLookingFor = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  await parentCaller(db, uid);
  const d = dataOf(req);
  const kid = await requireOwnKid(db, uid, kidArg(d));
  const id = idArg(d, "lookingForId");
  const ref = db.collection(KID_LOOKING_FOR).doc(id);
  const snap = await ref.get();
  if (!snap.exists || snap.get("kidId") !== kid.id) fail("not-found", "NOT_FOUND", "We couldn't find that.");
  if (snap.get("status") === "looking") {
    await ref.update({ status: "closed", updatedAt: Timestamp.now() });
    await db.collection(EVENT_LISTINGS).doc(snap.get("eventListingId")).set({ kidLookingCount: FieldValue.increment(-1) }, { merge: true });
  }
  const card = await db.collection(PARTNER_CARDS).doc(kid.id).get();
  return { card: card.exists ? await cardResponse(db, kid.id, card.data()!, d.timeZone) : null };
});

// ─── Search ─────────────────────────────────────────────

export const searchKidPartners = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const me = await parentCaller(db, uid);
  const d = dataOf(req);
  const kidId = kidArg(d);
  const allowedSports = await kidSports(db);
  if (typeof d.sport !== "string" || !allowedSports.includes(d.sport)) fail("invalid-argument", "SPORT_NOT_LIVE", "Pick pickleball, tennis or badminton.");
  const sport = d.sport;
  const ctx = await loadCtx(db, uid, me, kidId, sport);
  if (!cardOn(ctx.myCard, sport)) {
    fail("failed-precondition", "NOT_ELIGIBLE_TO_SEARCH", `Turn on ${ctx.myKid.nickname}'s ${sportLabel(sport)} Partner card to search.`);
  }
  await countRate(db, uid, "kidPartnerSearch", SEARCHES_PER_HOUR, 3600_000, "Too many searches. Try again in a little while.");

  const eventId = typeof d.eventId === "string" && /^[A-Za-z0-9_-]{1,130}$/.test(d.eventId) ? d.eventId : null;
  const listing = eventId ? await readListing(db, eventId) : null;
  const year = listing ? eventYear(listing.data) : yearIn(d.timeZone);
  const myLooking = await lookingForOf(db, kidId);
  const myEntry = listing ? myLooking.find((l) => l.eventListingId === listing.id) ?? null : null;
  const terms = listing ? eventTerms(listing.id, listing.data, ctx, d.gameType, d.ageGroup, myEntry) : null;
  // An event's (or chosen) age group: anyone young enough to play in it. No group given: kids in my kid's own group.
  const explicitGroup = terms?.ageGroup
    ?? (typeof d.ageGroup === "string" && kidAgeGroups(sport).some((g) => g.id === d.ageGroup) ? d.ageGroup : null);
  const ownGroup = kidAgeGroup(sport, ctx.myKid.birthYear, year)?.id ?? null;
  const ageGroup = explicitGroup ?? ownGroup;
  const division = pickOne(d.division, DIVISIONS, "division");
  const lookingNow = d.lookingNow !== false;
  const verifiedOnly = d.verifiedOnly === true;
  const myMiles = ctx.myCard?.travelMiles ?? KID_DEFAULT_TRAVEL_MILES;
  const maxMiles = typeof d.travelMiles === "number" && [10, 25, 50, 100].includes(d.travelMiles) ? d.travelMiles : myMiles;

  const [cards, blocked, lookingSnap] = await Promise.all([
    db.collection(PARTNER_CARDS).where(`sports.${sport}.visible`, "==", true).limit(300).get(),
    blockSet(db, uid),
    db.collection(KID_LOOKING_FOR).where("sport", "==", sport).where("status", "in", ["looking", "found"]).limit(1000).get(),
  ]);
  const lookingByKid = new Map<string, DocumentData[]>();
  lookingSnap.docs.forEach((l) => {
    const k = String(l.get("kidId"));
    lookingByKid.set(k, [...(lookingByKid.get(k) ?? []), { id: l.id, ...l.data() }]);
  });
  const partnered = new Set(lookingSnap.docs.filter((l) => l.get("status") === "found" && listing && l.get("eventListingId") === listing.id).map((l) => String(l.get("kidId"))));

  const candidates = cards.docs
    .map((c) => c.data())
    .filter((c) => c.status === "active" && c.ownerUid !== uid && !blocked.has(c.ownerUid))
    .filter((c) => typeof c.birthYear === "number")
    .filter((c) => explicitGroup ? fitsAgeGroup(sport, explicitGroup, c.birthYear, year) : kidAgeGroup(sport, c.birthYear, year)?.id === ownGroup)
    .filter((c) => !division || c.division === division)
    .filter((c) => {
      const miles = roundedMiles(ctx.myCard ?? {}, c);
      if (miles === null) return String(c.metroLabel ?? "").toLowerCase() === String(ctx.myCard?.metroLabel ?? "").toLowerCase();
      return miles <= Math.min(maxMiles, c.travelMiles ?? KID_DEFAULT_TRAVEL_MILES);
    })
    .filter((c) => {
      if (!lookingNow) return true;
      const l = (lookingByKid.get(c.kidId) ?? []).filter((x) => x.status === "looking");
      return listing ? l.some((x) => x.eventListingId === listing.id) : l.length > 0;
    })
    .slice(0, 120);

  const limited = await overLimit(db, uid, kidId, listing?.id ?? null);
  const now = Date.now();
  const rows: { c: DocumentData; out: Record<string, unknown>; sameEvent: boolean; exactAge: boolean; levelGap: number; miles: number }[] = [];
  for (const c of candidates) {
    const stats = await verifiedStats(db, c.kidId, sport);
    if (verifiedOnly && !(Number(stats.matches) > 0)) continue;
    const pair = listing ? await pairState(db, kidId, c.kidId, listing.id) : null;
    const eligibility = requestEligibility({
      signedIn: true,
      viewerAdult: true,
      viewerAccountAgeMs: accountAgeMs(me, now),
      viewerKid: { id: kidId, nickname: ctx.myKid.nickname, birthYear: ctx.myKid.birthYear, division: divisionOf(ctx.myKid, ctx.myCard), level: ctx.myKid.level, cardOnInSport: true },
      sport, sportLabel: sportLabel(sport),
      blocked: false,
      target: { id: c.kidId, birthYear: c.birthYear, division: c.division ?? null, level: c.level ?? null, openToRequests: c.sports?.[sport]?.openToRequests === true },
      event: terms,
      targetPartnered: partnered.has(c.kidId),
      viewerKidPartnered: partnered.has(kidId),
      pendingFromViewer: pair?.pendingFromViewer ?? false,
      pendingFromTarget: pair?.pendingFromTarget ?? false,
      pendingExpiresAt: pair?.pendingExpiresAt ?? null,
      declinedRecently: pair?.declinedRecently ?? false,
      overLimit: limited,
      now,
    });
    const looking = lookingByKid.get(c.kidId) ?? [];
    const levels = ["starting", "learning", "matches"];
    rows.push({
      c,
      out: summary(c, sport, year, ctx.myCard, stats, looking, eligibility),
      sameEvent: !!listing && looking.some((l) => l.eventListingId === listing.id && l.status === "looking"),
      exactAge: kidAgeGroup(sport, c.birthYear, year)?.id === ageGroup,
      levelGap: Math.abs(levels.indexOf(c.level ?? "") - levels.indexOf(ctx.myKid.level ?? "")),
      miles: roundedMiles(ctx.myCard ?? {}, c) ?? 999,
    });
  }
  rows.sort((a, b) =>
    Number(b.sameEvent) - Number(a.sameEvent) || Number(b.exactAge) - Number(a.exactAge) || a.levelGap - b.levelGap
    || a.miles - b.miles || Number((b.out.strength as number) > 60) - Number((a.out.strength as number) > 60)
    || (ms(b.c.lastActiveAt) ?? 0) - (ms(a.c.lastActiveAt) ?? 0));
  return { results: rows.slice(0, 50).map((r) => r.out) };
});

export const getKidPartnerCard = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const me = await parentCaller(db, uid);
  const d = dataOf(req);
  const kidId = kidArg(d);
  const targetKidId = kidArg(d, "targetKidId");
  const sport = typeof d.sport === "string" ? d.sport : "";
  const ctx = await loadCtx(db, uid, me, kidId, sport);
  if (!cardOn(ctx.myCard, sport)) fail("failed-precondition", "NOT_ELIGIBLE_TO_SEARCH", NOT_ELIGIBLE_MESSAGE);
  const snap = await db.collection(PARTNER_CARDS).doc(targetKidId).get();
  const notFound = (): never => fail("not-found", "NOT_FOUND", "This card isn't available.");
  const c = snap.data() ?? notFound();
  if (!snap.exists || c.ownerUid === uid || c.status !== "active" || c.sports?.[sport]?.visible !== true) notFound();
  // A pending or accepted request between the families keeps the card readable for them.
  if (await blockedEitherWay(db, uid, c.ownerUid)) notFound();
  const eventId = typeof d.eventId === "string" && /^[A-Za-z0-9_-]{1,130}$/.test(d.eventId) ? d.eventId : null;
  const listing = eventId ? await readListing(db, eventId) : null;
  const year = listing ? eventYear(listing.data) : yearIn(d.timeZone);
  const myLooking = listing ? await lookingForOf(db, kidId) : [];
  const terms = listing ? eventTerms(listing.id, listing.data, ctx, d.gameType, d.ageGroup, myLooking.find((l) => l.eventListingId === listing.id)) : null;
  const [stats, looking, pair, part, limited, accepted] = await Promise.all([
    verifiedStats(db, targetKidId, sport),
    lookingForOf(db, targetKidId),
    listing ? pairState(db, kidId, targetKidId, listing.id) : Promise.resolve(null),
    listing ? partneredKids(db, listing.id, [kidId, targetKidId]) : Promise.resolve(new Set<string>()),
    overLimit(db, uid, kidId, listing?.id ?? null),
    acceptedBetween(db, uid, c.ownerUid),
  ]);
  const eligibility = requestEligibility({
    signedIn: true, viewerAdult: true, viewerAccountAgeMs: accountAgeMs(me, Date.now()),
    viewerKid: { id: kidId, nickname: ctx.myKid.nickname, birthYear: ctx.myKid.birthYear, division: divisionOf(ctx.myKid, ctx.myCard), level: ctx.myKid.level, cardOnInSport: true },
    sport, sportLabel: sportLabel(sport), blocked: false,
    target: { id: targetKidId, birthYear: c.birthYear, division: c.division ?? null, level: c.level ?? null, openToRequests: c.sports?.[sport]?.openToRequests === true },
    event: terms, targetPartnered: part.has(targetKidId), viewerKidPartnered: part.has(kidId),
    pendingFromViewer: pair?.pendingFromViewer ?? false, pendingFromTarget: pair?.pendingFromTarget ?? false,
    pendingExpiresAt: pair?.pendingExpiresAt ?? null, declinedRecently: pair?.declinedRecently ?? false, overLimit: limited, now: Date.now(),
  });
  const s = (c.sports?.[sport] ?? {}) as DocumentData;
  return {
    card: {
      ...summary(c, sport, year, ctx.myCard, stats, looking, eligibility),
      about: c.about ?? null,
      goals: c.goals ?? [],
      availability: c.availability ?? [],
      travelMiles: c.travelMiles ?? KID_DEFAULT_TRAVEL_MILES,
      preferredLevel: c.preferredLevel ?? null,
      results: (c.results ?? []).filter((r: DocumentData) => r.sport === sport).map(resultResponse),
      coachHighlights: (c.coachHighlights ?? []).map((h: DocumentData) => ({ text: h.text, month: h.month })),
      ratingLinks: accepted ? (s.ratings ?? []).filter((r: DocumentData) => r.url).map((r: DocumentData) => ({ system: r.system, url: r.url })) : [],
    },
  };
});

async function acceptedBetween(db: Firestore, a: string, b: string): Promise<boolean> {
  for (const [from, to] of [[a, b], [b, a]]) {
    const s = await db.collection(KID_PARTNER_REQUESTS).where("fromUid", "==", from).where("toUid", "==", to).where("status", "==", "accepted").limit(1).get();
    if (!s.empty) return true;
  }
  return false;
}

// ─── Requests ───────────────────────────────────────────

export const sendKidPartnerRequest = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const me = await parentCaller(db, uid);
  const d = dataOf(req);
  const kidId = kidArg(d);
  const targetKidId = kidArg(d, "targetKidId");
  const sport = typeof d.sport === "string" ? d.sport : "";
  const eventId = idArg(d, "eventId");
  const message = cleanText(d.message, "message", KID_REQUEST_MESSAGE_MAX);
  if (kidId === targetKidId) fail("failed-precondition", "SELF_REQUEST", "Pick another player.");
  const requestId = `${kidId}_${targetKidId}_${eventId}`;
  const limited = await overLimit(db, uid, kidId, eventId);

  const out = await db.runTransaction(async (tx) => {
    const ctx = await loadCtx(db, uid, me, kidId, sport, tx);
    const targetSnap = await tx.get(db.collection(PARTNER_CARDS).doc(targetKidId));
    const c = targetSnap.data();
    if (!targetSnap.exists || !c || c.ownerUid === uid || c.status !== "active" || c.sports?.[sport]?.visible !== true) {
      fail("not-found", "NOT_FOUND", "This card isn't available.");
    }
    const listingSnap = await tx.get(db.collection(EVENT_LISTINGS).doc(eventId));
    if (!listingSnap.exists || listingSnap.get("status") !== "active" || listingSnap.get("sport") !== sport) {
      fail("failed-precondition", "CHOOSE_EVENT", "Choose a tournament to request.");
    }
    const listing = listingSnap.data()!;
    const blocked = await blockedEitherWay(db, uid, c.ownerUid, tx);
    const pair = await pairState(db, kidId, targetKidId, eventId, tx);
    const part = await partneredKids(db, eventId, [kidId, targetKidId], tx);
    const myEntry = await tx.get(db.collection(KID_LOOKING_FOR).doc(`${kidId}_${eventId}`));
    const terms = eventTerms(eventId, listing, ctx, d.gameType, d.ageGroup, myEntry.exists ? myEntry.data() : null);
    const now = Date.now();
    const e = requestEligibility({
      signedIn: true, viewerAdult: true, viewerAccountAgeMs: accountAgeMs(me, now),
      viewerKid: { id: kidId, nickname: ctx.myKid.nickname, birthYear: ctx.myKid.birthYear, division: divisionOf(ctx.myKid, ctx.myCard), level: ctx.myKid.level, cardOnInSport: cardOn(ctx.myCard, sport) },
      sport, sportLabel: sportLabel(sport), blocked,
      target: { id: targetKidId, birthYear: c.birthYear, division: c.division ?? null, level: c.level ?? null, openToRequests: c.sports?.[sport]?.openToRequests === true },
      event: terms, targetPartnered: part.has(targetKidId), viewerKidPartnered: part.has(kidId),
      pendingFromViewer: pair.pendingFromViewer, pendingFromTarget: pair.pendingFromTarget, pendingExpiresAt: pair.pendingExpiresAt,
      declinedRecently: pair.declinedRecently, overLimit: limited, now,
    });
    if (!e.canRequest) {
      const code: EligibilityCode = e.code;
      fail(code === "BLOCKED" ? "not-found" : "failed-precondition", code as FailReason, code === "BLOCKED" ? "This card isn't available." : e.label);
    }
    const start = ms(listing.startDate) ?? now;
    const expiresAt = requestExpiry(now, start, ms(listing.entryDeadline));
    const fam = await tx.get(db.collection(FAMILY_MEMBERS).doc(targetKidId));
    tx.set(db.collection(KID_PARTNER_REQUESTS).doc(requestId), {
      fromKidId: kidId,
      fromKidName: kidName(ctx.myKid),
      fromUid: uid,
      fromParentName: shortName(me.data.name),
      toKidId: targetKidId,
      toKidName: c.displayName,
      toUid: c.ownerUid,
      toParentName: null,
      sport,
      eventListingId: eventId,
      eventLabel: eventLabel(listing),
      gameType: terms.gameType,
      ageGroup: terms.ageGroup,
      message: message || null,
      status: "pending",
      chatId: null,
      createdAt: Timestamp.fromMillis(now),
      respondedAt: null,
      expiresAt: Timestamp.fromMillis(expiresAt),
      deleteAt: Timestamp.fromMillis(start + KID_REQUEST_KEEP_MS),
    });
    return { expiresAt, eventLabel: eventLabel(listing), terms, toNickname: fam.get("nickname") ?? c.displayName };
  });
  await countRate(db, uid, "kidPartnerRequests", KID_REQUESTS_PER_DAY + 1, DAY_MS, RATE_MESSAGE);
  const target = await playerById(db, targetKidId);
  await notifyPlayer(db, target?.data, {
    type: "kid_partner_request",
    title: `${sportEmoji(sport)} New partner request`,
    body: `${out.eventLabel}${out.terms.ageGroup ? `, ${ageGroupLabel(sport, out.terms.ageGroup)}` : ""} ${out.terms.gameType === "mixed" ? "Mixed Doubles" : "Doubles"}`,
    data: { requestId, kidId: targetKidId, sport },
  }, targetKidId);
  return { requestId, expiresAt: out.expiresAt };
});

export const respondKidPartnerRequest = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const me = await parentCaller(db, uid);
  const d = dataOf(req);
  const requestId = idArg(d, "requestId");
  if (typeof d.accept !== "boolean") fail("invalid-argument", "INVALID_ARGUMENT", "Accept or decline.");
  const accept = d.accept;
  const ref = db.collection(KID_PARTNER_REQUESTS).doc(requestId);
  const out = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get("toUid") !== uid) fail("permission-denied", "NOT_YOURS", "That request isn't for you.");
    const r = snap.data()!;
    const now = Date.now();
    if (r.status !== "pending" || (ms(r.expiresAt) ?? 0) <= now) fail("failed-precondition", "REQUEST_CLOSED", "This request is no longer open.");
    if (!accept) {
      tx.update(ref, { status: "declined", respondedAt: Timestamp.fromMillis(now) });
      return { status: "declined", chatId: null as string | null, r };
    }
    if (await blockedEitherWay(db, uid, r.fromUid, tx)) fail("failed-precondition", "REQUEST_CLOSED", "This request is no longer open.");
    const kids = [r.fromKidId, r.toKidId];
    const part = await partneredKids(db, r.eventListingId, kids, tx);
    if (part.size > 0) fail("failed-precondition", "ALREADY_PARTNERED", "One of the kids already has a partner for this event.");
    const others: FirebaseFirestore.QueryDocumentSnapshot[] = [];
    for (const field of ["fromKidId", "toKidId"]) {
      const s = await tx.get(db.collection(KID_PARTNER_REQUESTS).where(field, "in", kids).where("eventListingId", "==", r.eventListingId).where("status", "==", "pending"));
      others.push(...s.docs);
    }
    const entries = await Promise.all(kids.map((k) => tx.get(db.collection(KID_LOOKING_FOR).doc(`${k}_${r.eventListingId}`))));
    const listing = (await tx.get(db.collection(EVENT_LISTINGS).doc(r.eventListingId))).data();
    const chatId = `k_${requestId}`;
    const toParentName = shortName(me.data.name);
    openChat(db, tx, chatId, {
      kind: "kid", a: r.fromUid, b: uid,
      names: { [r.fromUid]: r.fromParentName, [uid]: toParentName },
      kidNames: { [r.fromUid]: r.fromKidName, [uid]: r.toKidName },
      kidIds: kids, title: r.eventLabel, eventId: r.eventListingId, sport: r.sport, requestId,
    });
    tx.update(ref, { status: "accepted", respondedAt: Timestamp.fromMillis(now), chatId, toParentName });
    const start = ms(listing?.startDate) ?? now;
    kids.forEach((k, i) => {
      const e = entries[i];
      const owner = k === r.fromKidId ? r.fromUid : uid;
      tx.set(e.ref, {
        kidId: k, ownerUid: owner, sport: r.sport, eventListingId: r.eventListingId, eventLabel: r.eventLabel,
        dayKey: listing?.dayKey ?? null, gameType: r.gameType, ageGroup: r.ageGroup ?? null,
        division: e.exists ? e.get("division") ?? null : null, status: "found",
        createdAt: e.exists ? e.get("createdAt") : Timestamp.fromMillis(now), updatedAt: Timestamp.fromMillis(now),
        deleteAt: Timestamp.fromMillis(start + LOOKING_KEEP_MS),
      });
    });
    const seen = new Set<string>([requestId]);
    for (const o of others) {
      if (seen.has(o.id)) continue;
      seen.add(o.id);
      tx.update(o.ref, { status: "closed", closedReason: "found_partner", respondedAt: Timestamp.fromMillis(now) });
    }
    return { status: "accepted", chatId, r };
  });
  const fromKid = await playerById(db, out.r.fromKidId);
  if (out.status === "accepted") {
    await notifyPlayer(db, fromKid?.data, {
      type: "kid_partner_accepted",
      title: "✅ Partner found",
      body: `${out.r.toKidName} is in for ${out.r.eventLabel}. Say hi in chat.`,
      data: { requestId, chatId: out.chatId!, kidId: out.r.fromKidId, sport: out.r.sport },
    }, out.r.fromKidId);
  } else {
    await notifyPlayer(db, fromKid?.data, {
      type: "kid_partner_declined",
      title: "Not available this time",
      body: `${out.r.toKidName} isn't available for ${out.r.eventLabel}. See other partners.`,
      data: { requestId, kidId: out.r.fromKidId, sport: out.r.sport },
    }, out.r.fromKidId);
  }
  return { status: out.status, chatId: out.chatId };
});

export const withdrawKidPartnerRequest = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const requestId = idArg(dataOf(req), "requestId");
  const ref = db.collection(KID_PARTNER_REQUESTS).doc(requestId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get("fromUid") !== uid) fail("permission-denied", "NOT_YOURS", "That isn't your request.");
    if (snap.get("status") !== "pending") fail("failed-precondition", "REQUEST_CLOSED", "This request is no longer open.");
    tx.update(ref, { status: "withdrawn", respondedAt: FieldValue.serverTimestamp() });
  });
  return { ok: true };
});

function kidRequestItem(id: string, r: DocumentData, event: DocumentData | undefined, direction: "incoming" | "outgoing"): Record<string, unknown> {
  const mine = direction === "incoming" ? { kidId: r.toKidId, name: r.toKidName } : { kidId: r.fromKidId, name: r.fromKidName };
  const other = direction === "incoming"
    ? { kidId: r.fromKidId, name: r.fromKidName, ageGroupLabel: ageGroupLabel(r.sport, r.ageGroup) }
    : { kidId: r.toKidId, name: r.toKidName, ageGroupLabel: ageGroupLabel(r.sport, r.ageGroup) };
  const status = r.status === "pending" && (ms(r.expiresAt) ?? 0) <= Date.now() ? "expired" : r.status;
  return {
    requestId: id,
    status,
    myKid: mine,
    otherKid: other,
    sport: r.sport,
    event: event ? eventCard(r.eventListingId, event) : null,
    gameType: r.gameType,
    message: r.message ?? null,
    createdAt: ms(r.createdAt),
    expiresAt: ms(r.expiresAt),
    chatId: r.chatId ?? null,
    direction,
  };
}

export const listKidPartnerActivity = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  await parentCaller(db, uid);
  const d = dataOf(req);
  const kidId = typeof d.kidId === "string" ? d.kidId.toUpperCase() : null;
  const [inc, out] = await Promise.all([
    db.collection(KID_PARTNER_REQUESTS).where("toUid", "==", uid).orderBy("createdAt", "desc").limit(50).get(),
    db.collection(KID_PARTNER_REQUESTS).where("fromUid", "==", uid).orderBy("createdAt", "desc").limit(50).get(),
  ]);
  const events = await readListings(db, [...inc.docs, ...out.docs].map((r) => String(r.get("eventListingId"))));
  const keep = (r: FirebaseFirestore.QueryDocumentSnapshot, field: string) => !kidId || r.get(field) === kidId;
  const incoming = inc.docs.filter((r) => keep(r, "toKidId")).map((r) => kidRequestItem(r.id, r.data(), events.get(r.get("eventListingId")), "incoming"));
  const sent = out.docs.filter((r) => keep(r, "fromKidId")).map((r) => kidRequestItem(r.id, r.data(), events.get(r.get("eventListingId")), "outgoing"));
  return {
    incoming: incoming.filter((r) => r.status !== "accepted"),
    sent: sent.filter((r) => r.status !== "accepted"),
    found: [...incoming, ...sent].filter((r) => r.status === "accepted"),
  };
});

// ─── Cleanup helpers (account deletion, removeKid, scheduled) ──

/** Deletes a kid's Partner card, looking-for entries and requests, and closes their chats. */
export async function deleteKidPartnerData(db: Firestore, kidId: string): Promise<number> {
  const id = kidId.toUpperCase();
  let n = 0;
  const card = db.collection(PARTNER_CARDS).doc(id);
  if ((await card.get()).exists) {
    await card.delete();
    n++;
  }
  for (const [col, field] of [[KID_LOOKING_FOR, "kidId"], [KID_PARTNER_REQUESTS, "fromKidId"], [KID_PARTNER_REQUESTS, "toKidId"]] as const) {
    for (;;) {
      const snap = await db.collection(col).where(field, "==", id).limit(300).get();
      if (snap.empty) break;
      const batch = db.batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      n += snap.size;
      if (snap.size < 300) break;
    }
  }
  const chats = await db.collection("partnerChats").where("kidIds", "array-contains", id).get();
  for (const c of chats.docs) if (c.get("closed") !== true) await c.ref.update({ closed: true, closedBy: "system", closedAt: FieldValue.serverTimestamp() });
  return n;
}
