import { onCall } from "firebase-functions/v2/https";
import { logger } from "firebase-functions/v2";
import { DocumentData, FieldValue, Firestore, Timestamp, getFirestore } from "firebase-admin/firestore";
import { fail } from "./errors";
import { CALLABLE_OPTS, Data, dataOf, requirePlayer, requireUid } from "./shared";
import { kidSports } from "./family";
import { PlayerRef, playerForUid } from "../services/identity";
import { FAMILY_MEMBERS, requireAdult } from "../services/family";
import { notifyPlayer } from "../services/notifyPlayer";
import {
  BAD_SHARE_LIMIT, BAD_SHARE_WINDOW_MS, CHAT_MESSAGES, CHAT_MESSAGES_PER_DAY, DAY_MS, DEFAULT_TRAVEL_MILES, DECLINE_COOLDOWN_MS,
  EVENT_NAME_MAX, EXTERNAL_EVENTS_PER_DAY, GAME_TYPES, KID_PARTNER_REQUESTS, MAX_OPEN_POSTS, NOTE_MAX, PARTNER_BLOCKS,
  PARTNER_CARDS, PARTNER_CHATS, PARTNER_POSTS, PARTNER_REQUESTS, PARTNER_SHARE_CODES, POSTS_PER_DAY, REQUESTS_PER_DAY,
  REQUEST_MESSAGE_MAX, SHARE_CALLS_LIMIT, SHARE_CALLS_WINDOW_MS, DIVISION_MAX, EVENT_LISTINGS,
  blockSet, blockedEitherWay, cleanChatText, cleanLabel, cleanLevel, cleanText, coarse, dayKeyOf, kidPartnersEnabled,
  levelNumber, liveSports, ms, nameKey, partnersEnabled, requestExpiry, requirePartnersEnabled, requireSport, roundedMiles,
  shareUrl, shortName, sportLabel, compact,
} from "../services/partners";
import { eventCard, eventLabel, findSameEvent, readListing, readListings, resolveListing, suggestListings } from "../services/eventListings";
import { countRate, newInviteCode, normalizeInviteCode, overRate, rateSubject } from "../services/privateSessions";
import { validTimeZone } from "../services/familyProgress";

/*
 * Partner search for adults (tournmate-partner-search-spec.md) plus the
 * partner chat both adults and parents use. Everything goes through these
 * callables; the collections are server-only in firestore.rules.
 *
 *   partnerStatus({})                                          -> { partners, kidPartners, sports, kids }
 *   suggestEvents({ sport, query?, date?, lat?, lng? })         -> { events }
 *   addExternalEvent({ sport, name, date, startTime?, timeZone, city, venue?, countryCode?, postalCode?, lat?, lng?, entryDeadline?, ageGroup? })
 *                                                               -> { event, merged }
 *   createPartnerPost({ eventId | tournamentId, gameType, divisionLabel, level, note?, travelMiles? }) -> { post, matches }
 *   listPartnerPosts({ eventId? | sport + lat/lng, travelMiles? }) -> { posts }
 *   getPartnerPost({ postId | code })                           -> { post }
 *   myPartnerActivity({})                                       -> { posts, incoming, outgoing, chats }
 *   sendPartnerRequest({ postId, message? })                    -> { requestId }
 *   respondPartnerRequest({ requestId, accept })                -> { status, chatId }
 *   withdrawPartnerRequest({ requestId })                       -> { ok }
 *   closePartnerPost({ postId, reason })                        -> { ok }
 *   previewPartnerShare({ code })   signed out OK, adults only  -> { sport, eventName, dayKey, startAt, timeZone, city, divisionLabel, gameType, status, postId }
 *   blockPartnerUser({ requestId | kidRequestId | postId | chatId | targetKidId }) -> { ok }
 *   listPartnerChat({ chatId, after? })                         -> { chat, messages }
 *   sendPartnerChatMessage({ chatId, text })                    -> { message, contactWarning }
 *   closePartnerChat({ chatId })                                -> { ok }
 *
 * Decision (2027-01-01): after both sides accept, an in-app text chat opens.
 * TournMate never reveals a phone number or email, for adults or parents.
 * Adult posts are adults only (18+ by DOB); kids use Partner cards
 * (kidPartners.ts), so junior and adult search never mix.
 */

const RATE_MESSAGE = "You've done that a lot today. Try again tomorrow.";
const SHARE_RATE_MESSAGE = "Too many tries. Wait a few minutes and try again.";
const SHARE_INVALID_MESSAGE = "This link doesn't work any more.";
const ADULT_MESSAGE = "Partner search is for players aged 18 or over. Add your date of birth in your profile.";
const POST_KEEP_MS = 7 * DAY_MS;
const REQUEST_KEEP_MS = 30 * DAY_MS;
export const CHAT_KEEP_MS = 90 * DAY_MS;
const CHAT_PUSH_GAP_MS = 60_000;

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function travelMiles(raw: unknown, allowed: readonly number[], fallback: number): number {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "number" || !allowed.includes(raw)) fail("invalid-argument", "INVALID_ARGUMENT", "Pick how far you can travel.");
  return raw;
}

function idArg(d: Data, key: string, required = true): string {
  const v = d[key];
  if (typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v)) return v;
  if (!required && (v === undefined || v === null)) return "";
  fail("invalid-argument", "INVALID_ARGUMENT", `Missing ${key}.`);
}

/** Signed in, flag on, a player profile and 18+. */
async function adultCaller(db: Firestore, uid: string): Promise<PlayerRef> {
  await requirePartnersEnabled(db, uid);
  const me = await requirePlayer(db, uid);
  await requireAdult(db, me, undefined, ADULT_MESSAGE);
  return me;
}

function adultRating(player: DocumentData | undefined, sport: string): number | null {
  const r = player?.eloRatings?.[sport];
  if (typeof r === "number" && Number.isFinite(r)) return Math.round(r);
  if (sport === "badminton" && typeof player?.elo === "number") return Math.round(player.elo);
  return null;
}

// ─── Cards ──────────────────────────────────────────────

interface Viewer { uid: string; lat?: number | null; lng?: number | null; requested?: Set<string> }

export function postCard(id: string, p: DocumentData, event: DocumentData | undefined, viewer: Viewer): Record<string, unknown> {
  const from = typeof viewer.lat === "number" && typeof viewer.lng === "number" ? { lat: viewer.lat, lng: viewer.lng } : null;
  return {
    postId: id,
    displayName: p.displayName ?? "Player",
    sport: p.sport,
    gameType: p.gameType,
    divisionLabel: p.divisionLabel,
    level: p.level,
    note: p.note || null,
    rating: p.rating ?? null,
    distanceMiles: from ? roundedMiles(from, p) : null,
    event: event ? eventCard(p.eventId, event) : null,
    alreadyRequested: viewer.requested?.has(id) ?? false,
    mine: p.ownerUid === viewer.uid,
    createdAt: ms(p.createdAt),
  };
}

function myPost(id: string, p: DocumentData, event: DocumentData | undefined, uid: string): Record<string, unknown> {
  return {
    ...postCard(id, p, event, { uid }),
    status: p.status,
    shareCode: p.shareCode,
    shareUrl: shareUrl(p.shareCode),
    travelMiles: p.travelMiles,
    requestCount: p.requestCount ?? 0,
  };
}

function requestItem(id: string, r: DocumentData, event: DocumentData | undefined, direction: "incoming" | "outgoing"): Record<string, unknown> {
  return {
    requestId: id,
    postId: r.postId,
    status: r.status,
    message: r.message || null,
    otherName: direction === "incoming" ? r.fromName : r.toName,
    event: event ? eventCard(r.eventId, event) : null,
    divisionLabel: r.divisionLabel ?? null,
    level: direction === "incoming" ? (r.fromLevel ?? null) : null,
    createdAt: ms(r.createdAt),
    expiresAt: ms(r.expiresAt),
    chatId: r.chatId ?? null,
    direction,
  };
}

export function chatSummary(id: string, c: DocumentData, uid: string): Record<string, unknown> {
  const other = (c.memberUids as string[]).find((u) => u !== uid) ?? "";
  const lastAt = ms(c.lastMessageAt);
  const readAt = ms(c.lastReadAt?.[uid]) ?? 0;
  return {
    chatId: id,
    kind: c.kind === "kid" ? "kid" : "adult",
    title: c.title ?? "Partner chat",
    otherName: c.names?.[other] ?? "Partner",
    kidNames: c.kind === "kid" ? [c.kidNames?.[uid] ?? "", c.kidNames?.[other] ?? ""] : [],
    lastMessage: c.lastMessage ?? null,
    lastMessageAt: lastAt,
    unread: !!lastAt && lastAt > readAt && c.lastSenderUid !== uid,
    closed: c.closed === true,
    sport: c.sport ?? null,
  };
}

/** The viewer's pending outgoing requests, as post ids. */
async function requestedPostIds(db: Firestore, uid: string): Promise<Set<string>> {
  const snap = await db.collection(PARTNER_REQUESTS).where("fromUid", "==", uid).where("status", "in", ["pending", "accepted"]).limit(200).get();
  return new Set(snap.docs.map((d) => String(d.get("postId"))));
}

/** Open posts for an event, minus mine and blocked people, best first. */
async function postsForEvent(
  db: Firestore, eventId: string, event: DocumentData | undefined, viewer: Viewer, mine?: DocumentData | null,
): Promise<Record<string, unknown>[]> {
  const [snap, blocked] = await Promise.all([
    db.collection(PARTNER_POSTS).where("eventId", "==", eventId).where("status", "==", "open").limit(100).get(),
    blockSet(db, viewer.uid),
  ]);
  const myLevel = levelNumber(mine?.level);
  const rows = snap.docs
    .filter((d) => d.get("ownerUid") !== viewer.uid && !blocked.has(d.get("ownerUid")) && d.get("isJunior") !== true)
    .map((d) => ({ d, sameType: mine ? d.get("gameType") === mine.gameType : true, gap: myLevel === null ? 0 : Math.abs((levelNumber(d.get("level")) ?? myLevel) - myLevel) }));
  rows.sort((a, b) => Number(b.sameType) - Number(a.sameType) || a.gap - b.gap || (ms(b.d.get("createdAt")) ?? 0) - (ms(a.d.get("createdAt")) ?? 0));
  return rows.map((r) => postCard(r.d.id, r.d.data(), event, viewer));
}

// ─── Status ─────────────────────────────────────────────

export const partnerStatus = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const [partners, kidPartners, sports] = await Promise.all([partnersEnabled(db, uid), kidPartnersEnabled(db, uid), liveSports(db)]);
  const kids: Record<string, unknown>[] = [];
  if (kidPartners) {
    const allowed = await kidSports(db);
    const snap = await db.collection(FAMILY_MEMBERS).where("managedByUid", "==", uid).get();
    const cards = snap.empty ? [] : await db.getAll(...snap.docs.map((k) => db.collection(PARTNER_CARDS).doc(k.id)));
    snap.docs.forEach((k, i) => {
      const card = cards[i];
      const cardSports = (card?.exists ? card.get("sports") : null) as Record<string, DocumentData> | null;
      kids.push({
        kidId: k.id,
        name: k.get("lastInitial") ? `${k.get("nickname")} ${k.get("lastInitial")}.` : k.get("nickname"),
        sports: ((k.get("sports") as string[]) ?? []).filter((s) => allowed.includes(s)),
        cardOn: !!cardSports && Object.values(cardSports).some((s) => s.visible === true) && card.get("status") === "active",
      });
    });
  }
  return { partners, kidPartners, sports, kids };
});

// ─── Events ─────────────────────────────────────────────

export const suggestEvents = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  if (!(await partnersEnabled(db, uid)) && !(await kidPartnersEnabled(db, uid))) {
    fail("failed-precondition", "PARTNERS_DISABLED", "Partner search isn't available yet.");
  }
  const d = dataOf(req);
  const live = await liveSports(db);
  const sport = requireSport(d.sport, live);
  const query = typeof d.query === "string" ? d.query.slice(0, EVENT_NAME_MAX) : undefined;
  const dayKey = typeof d.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d.date) ? d.date : undefined;
  const events = await suggestListings(db, sport, {
    query, dayKey, lat: coarse(d.lat, -90, 90), lng: coarse(d.lng, -180, 180), limit: 10,
  }, live);
  return { events };
});

/** "YYYY-MM-DD" + optional "HH:mm" in an IANA zone → Date. */
export function zonedDate(day: string, time: string | undefined, timeZone: string): Date {
  const [y, m, dd] = day.split("-").map(Number);
  const [hh, mm] = (time ?? "09:00").split(":").map(Number);
  const guess = Date.UTC(y, m - 1, dd, hh, mm);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(guess));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asZone = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return new Date(guess - (asZone - guess));
}

export const addExternalEvent = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  if (!(await partnersEnabled(db, uid)) && !(await kidPartnersEnabled(db, uid))) {
    fail("failed-precondition", "PARTNERS_DISABLED", "Partner search isn't available yet.");
  }
  await requirePlayer(db, uid);
  const d = dataOf(req);
  const live = await liveSports(db);
  const sport = requireSport(d.sport, live);
  const name = cleanLabel(d.name, "tournament name", EVENT_NAME_MAX);
  if (typeof d.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d.date)) fail("invalid-argument", "INVALID_ARGUMENT", "Pick the tournament date.");
  const time = typeof d.startTime === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(d.startTime) ? d.startTime : undefined;
  const timeZone = validTimeZone(d.timeZone) ? d.timeZone : "America/Chicago";
  const start = zonedDate(d.date, time, timeZone);
  if (Number.isNaN(start.getTime())) fail("invalid-argument", "INVALID_ARGUMENT", "Pick the tournament date.");
  const now = Date.now();
  if (start.getTime() + DAY_MS <= now) fail("invalid-argument", "EVENT_IN_PAST", "That date has passed.");
  if (start.getTime() > now + 366 * DAY_MS) fail("invalid-argument", "INVALID_ARGUMENT", "Pick a date within the next year.");
  const city = cleanLabel(d.city, "city", 60);
  const venue = cleanLabel(d.venue, "venue", 80, false) || null;
  let entryDeadline: Timestamp | null = null;
  if (typeof d.entryDeadline === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d.entryDeadline)) {
    const dl = zonedDate(d.entryDeadline, "23:59", timeZone);
    if (!Number.isNaN(dl.getTime()) && dl.getTime() <= start.getTime()) entryDeadline = Timestamp.fromDate(dl);
  }
  const ageGroup = typeof d.ageGroup === "string" && /^u\d{2}$/.test(d.ageGroup) ? d.ageGroup : null;
  const lat = coarse(d.lat, -90, 90);
  const lng = coarse(d.lng, -180, 180);
  const key = nameKey(name);
  const dayKey = d.date;

  const existing = await findSameEvent(db, sport, { name, nameKey: key, dayKey, city, lat, lng });
  if (existing) return { event: eventCard(existing.id, existing.data), merged: true };

  await countRate(db, uid, "partnerEvents", EXTERNAL_EVENTS_PER_DAY, DAY_MS, RATE_MESSAGE);
  const fields = compact({
    source: "external",
    tournamentId: null,
    name,
    nameKey: key,
    sport,
    startDate: Timestamp.fromDate(start),
    dayKey,
    timeZone,
    city,
    venue,
    region: cleanLabel(d.region, "state", 40, false) || null,
    countryCode: typeof d.countryCode === "string" && /^[A-Za-z]{2}$/.test(d.countryCode) ? d.countryCode.toUpperCase() : null,
    postalCode: typeof d.postalCode === "string" && /^[A-Za-z0-9 -]{3,10}$/.test(d.postalCode) ? d.postalCode : null,
    lat,
    lng,
    entryDeadline,
    ageGroup,
    status: "active",
    createdByUid: uid,
    postCount: 0,
    kidLookingCount: 0,
    createdAt: FieldValue.serverTimestamp(),
    deleteAt: Timestamp.fromMillis(start.getTime() + 30 * DAY_MS),
  });
  const ref = await db.collection(EVENT_LISTINGS).add(fields);
  return { event: eventCard(ref.id, { ...fields, createdAt: null }), merged: false };
});

// ─── Posts ──────────────────────────────────────────────

export const createPartnerPost = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const me = await adultCaller(db, uid);
  const d = dataOf(req);
  const gameType = d.gameType;
  if (typeof gameType !== "string" || !(GAME_TYPES as readonly string[]).includes(gameType)) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Pick doubles or mixed doubles.");
  }
  const divisionLabel = cleanLabel(d.divisionLabel, "division", DIVISION_MAX);
  const level = cleanLevel(d.level);
  const note = cleanText(d.note, "note", NOTE_MAX);
  const miles = travelMiles(d.travelMiles, [10, 30, 60], DEFAULT_TRAVEL_MILES);
  const eventId = idArg(d, "eventId", false);
  const tournamentId = idArg(d, "tournamentId", false);
  if (!eventId && !tournamentId) fail("invalid-argument", "INVALID_ARGUMENT", "Pick a tournament.");
  const live = await liveSports(db);
  await countRate(db, uid, "partnerPosts", POSTS_PER_DAY, DAY_MS, RATE_MESSAGE);

  const postRef = db.collection(PARTNER_POSTS).doc();
  const code = newInviteCode();
  const result = await db.runTransaction(async (tx) => {
    const listing = await resolveListing(db, tx, { eventId: eventId || undefined, tournamentId: tournamentId || undefined }, live);
    const mineOpen = await tx.get(db.collection(PARTNER_POSTS).where("ownerUid", "==", uid).where("status", "==", "open"));
    if (mineOpen.docs.some((p) => p.get("eventId") === listing.id)) {
      fail("already-exists", "ALREADY_POSTED", "You already have an open post for this tournament.");
    }
    if (mineOpen.size >= MAX_OPEN_POSTS) fail("resource-exhausted", "LIMIT_REACHED", `You can have ${MAX_OPEN_POSTS} open posts at a time. Close one first.`);
    const codeSnap = await tx.get(db.collection(PARTNER_SHARE_CODES).doc(code));
    if (codeSnap.exists) fail("aborted", "RATE_LIMITED", "Please try again.");
    const start = ms(listing.data.startDate) ?? Date.now();
    const post = {
      eventId: listing.id,
      sport: listing.data.sport,
      dayKey: listing.data.dayKey,
      gameType,
      divisionLabel,
      level,
      note: note || null,
      travelMiles: miles,
      ownerUid: uid,
      forPlayerId: me.id,
      isJunior: false,
      displayName: shortName(me.data.name),
      rating: adultRating(me.data, listing.data.sport),
      lat: listing.data.lat ?? null,
      lng: listing.data.lng ?? null,
      shareCode: code,
      status: "open",
      requestCount: 0,
      createdAt: Timestamp.now(),
      updatedAt: FieldValue.serverTimestamp(),
      deleteAt: Timestamp.fromMillis(start + POST_KEEP_MS),
    };
    tx.set(postRef, post);
    tx.set(db.collection(PARTNER_SHARE_CODES).doc(code), { postId: postRef.id, ownerUid: uid, createdAt: FieldValue.serverTimestamp(), deleteAt: post.deleteAt });
    tx.set(db.collection(EVENT_LISTINGS).doc(listing.id), { postCount: FieldValue.increment(1) }, { merge: true });
    return { post, listing };
  });
  const event = { ...result.listing.data, postCount: (result.listing.data.postCount ?? 0) + 1 };
  const matches = await postsForEvent(db, result.listing.id, event, { uid, requested: await requestedPostIds(db, uid) }, result.post);
  return { post: myPost(postRef.id, result.post, event, uid), matches };
});

export const listPartnerPosts = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  await adultCaller(db, uid);
  const d = dataOf(req);
  const requested = await requestedPostIds(db, uid);
  const eventId = idArg(d, "eventId", false);
  if (eventId) {
    const listing = await readListing(db, eventId);
    if (!listing) return { posts: [] };
    const mine = await db.collection(PARTNER_POSTS).where("ownerUid", "==", uid).where("status", "==", "open").get();
    const myPostHere = mine.docs.find((p) => p.get("eventId") === listing.id)?.data() ?? null;
    return { posts: await postsForEvent(db, listing.id, listing.data, { uid, requested }, myPostHere) };
  }
  const live = await liveSports(db);
  const sport = requireSport(d.sport, live);
  const lat = num(d.lat);
  const lng = num(d.lng);
  const miles = travelMiles(d.travelMiles, [10, 30, 60], DEFAULT_TRAVEL_MILES);
  const today = dayKeyOf(new Date(Date.now() - DAY_MS));
  const [snap, blocked] = await Promise.all([
    db.collection(PARTNER_POSTS).where("sport", "==", sport).where("status", "==", "open").limit(300).get(),
    blockSet(db, uid),
  ]);
  const rows = snap.docs
    .filter((p) => p.get("ownerUid") !== uid && !blocked.has(p.get("ownerUid")) && p.get("isJunior") !== true && String(p.get("dayKey")) >= today)
    .map((p) => {
      const dist = lat !== null && lng !== null ? roundedMiles({ lat, lng }, p.data()) : null;
      return { p, dist };
    })
    .filter((x) => x.dist === null ? lat === null : x.dist <= Math.min(miles, x.p.get("travelMiles") ?? miles));
  rows.sort((a, b) => String(a.p.get("dayKey")).localeCompare(String(b.p.get("dayKey"))) || (a.dist ?? 0) - (b.dist ?? 0));
  const top = rows.slice(0, 50);
  const events = await readListings(db, top.map((x) => String(x.p.get("eventId"))));
  return { posts: top.map((x) => postCard(x.p.id, x.p.data(), events.get(String(x.p.get("eventId"))), { uid, lat, lng, requested })) };
});

async function postByCode(db: Firestore, raw: unknown): Promise<string | null> {
  const code = normalizeInviteCode(raw);
  if (!code) return null;
  const snap = await db.collection(PARTNER_SHARE_CODES).doc(code).get();
  if (!snap.exists || snap.get("revokedAt")) return null;
  return str(snap.get("postId"));
}

export const getPartnerPost = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  await adultCaller(db, uid);
  const d = dataOf(req);
  let postId = idArg(d, "postId", false);
  if (!postId && d.code !== undefined) {
    const subject = rateSubject(uid, req.rawRequest?.ip);
    await countRate(db, subject, "partnerShareCalls", SHARE_CALLS_LIMIT, SHARE_CALLS_WINDOW_MS, SHARE_RATE_MESSAGE);
    postId = (await postByCode(db, d.code)) ?? "";
  }
  if (!postId) fail("not-found", "SHARE_INVALID", SHARE_INVALID_MESSAGE);
  const snap = await db.collection(PARTNER_POSTS).doc(postId).get();
  if (!snap.exists || snap.get("isJunior") === true || snap.get("status") === "removed") fail("not-found", "NOT_FOUND", "We couldn't find that post.");
  if (await blockedEitherWay(db, uid, snap.get("ownerUid"))) fail("not-found", "NOT_FOUND", "We couldn't find that post.");
  const event = (await readListing(db, snap.get("eventId")))?.data;
  const card = postCard(snap.id, snap.data()!, event, { uid, requested: await requestedPostIds(db, uid) });
  return { post: { ...card, status: snap.get("status") } };
});

export const closePartnerPost = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const d = dataOf(req);
  const postId = idArg(d, "postId");
  const reason = d.reason === "found" ? "found" : "not_needed";
  const ref = db.collection(PARTNER_POSTS).doc(postId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get("ownerUid") !== uid) fail("permission-denied", "NOT_YOURS", "That isn't your post.");
    if (snap.get("status") !== "open") return;
    const pending = await tx.get(db.collection(PARTNER_REQUESTS).where("postId", "==", postId).where("status", "==", "pending"));
    tx.update(ref, { status: "closed", closedReason: reason, updatedAt: FieldValue.serverTimestamp() });
    tx.set(db.collection(PARTNER_SHARE_CODES).doc(snap.get("shareCode")), { revokedAt: FieldValue.serverTimestamp() }, { merge: true });
    pending.docs.forEach((r) => tx.update(r.ref, { status: "closed", respondedAt: FieldValue.serverTimestamp() }));
  });
  return { ok: true };
});

// ─── Requests ───────────────────────────────────────────

export const sendPartnerRequest = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const me = await adultCaller(db, uid);
  const d = dataOf(req);
  const postId = idArg(d, "postId");
  const message = cleanText(d.message, "message", REQUEST_MESSAGE_MAX);
  await countRate(db, uid, "partnerRequests", REQUESTS_PER_DAY, DAY_MS, RATE_MESSAGE);
  const requestId = `${postId}_${uid}`;
  const reqRef = db.collection(PARTNER_REQUESTS).doc(requestId);
  const out = await db.runTransaction(async (tx) => {
    const postSnap = await tx.get(db.collection(PARTNER_POSTS).doc(postId));
    if (!postSnap.exists || postSnap.get("isJunior") === true) fail("not-found", "NOT_FOUND", "We couldn't find that post.");
    const post = postSnap.data()!;
    if (post.ownerUid === uid) fail("failed-precondition", "SELF_REQUEST", "That's your own post.");
    if (await blockedEitherWay(db, uid, post.ownerUid, tx)) fail("not-found", "BLOCKED", "This player isn't available.");
    if (post.status !== "open") fail("failed-precondition", "POST_CLOSED", "This player isn't looking any more.");
    const eventSnap = await tx.get(db.collection(EVENT_LISTINGS).doc(post.eventId));
    const event = eventSnap.data();
    const start = ms(event?.startDate) ?? 0;
    const now = Date.now();
    const expiresAt = requestExpiry(now, start, ms(event?.entryDeadline));
    if (expiresAt <= now) fail("failed-precondition", "POST_CLOSED", "It's too close to the tournament to send requests.");
    const existing = await tx.get(reqRef);
    if (existing.exists) {
      const s = existing.get("status");
      if (s === "pending" || s === "accepted") fail("already-exists", "ALREADY_REQUESTED", "You already asked this player.");
      if (s === "declined" && now - (ms(existing.get("respondedAt")) ?? 0) < DECLINE_COOLDOWN_MS) {
        fail("failed-precondition", "NOT_AVAILABLE", "This player isn't available.");
      }
    }
    const mine = await tx.get(db.collection(PARTNER_POSTS).where("ownerUid", "==", uid).where("status", "==", "open"));
    const myPostHere = mine.docs.find((p) => p.get("eventId") === post.eventId);
    const owner = await playerForUid(db, post.ownerUid, tx);
    tx.set(reqRef, {
      postId,
      eventId: post.eventId,
      sport: post.sport,
      divisionLabel: post.divisionLabel,
      fromPostId: myPostHere?.id ?? null,
      fromLevel: myPostHere?.get("level") ?? null,
      fromUid: uid,
      fromPlayerId: me.id,
      fromName: shortName(me.data.name),
      toUid: post.ownerUid,
      toName: post.displayName ?? shortName(owner?.data.name),
      status: "pending",
      message: message || null,
      chatId: null,
      createdAt: Timestamp.now(),
      respondedAt: null,
      expiresAt: Timestamp.fromMillis(expiresAt),
      deleteAt: Timestamp.fromMillis(start + REQUEST_KEEP_MS),
    });
    tx.update(postSnap.ref, { requestCount: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() });
    return { owner, eventName: eventLabel(event), sport: post.sport as string };
  });
  await notifyPlayer(db, out.owner?.data, {
    type: "partner_request",
    title: `${sportEmoji(out.sport)} Someone wants to be your partner`,
    body: `${shortName(me.data.name)} asked to team up for ${out.eventName}.`,
    data: { postId, requestId, sport: out.sport },
  });
  return { requestId };
});

export function sportEmoji(sport: string): string {
  return sport === "tennis" ? "🎾" : sport === "badminton" ? "🏸" : "🏓";
}

/** Creates a partner chat in `tx` (doc id = `a_{requestId}` or `k_{requestId}`). */
export function openChat(
  db: Firestore, tx: FirebaseFirestore.Transaction, id: string,
  f: { kind: "adult" | "kid"; a: string; b: string; names: Record<string, string>; kidNames?: Record<string, string>; title: string; eventId: string; sport: string; requestId: string; kidIds?: string[] },
): void {
  const now = Date.now();
  tx.set(db.collection(PARTNER_CHATS).doc(id), {
    kind: f.kind,
    memberUids: [f.a, f.b],
    names: f.names,
    kidNames: f.kidNames ?? null,
    kidIds: f.kidIds ?? [],
    title: f.title,
    eventId: f.eventId,
    sport: f.sport,
    requestId: f.requestId,
    closed: false,
    lastMessage: null,
    lastMessageAt: null,
    lastSenderUid: null,
    lastActivityAt: Timestamp.fromMillis(now),
    lastReadAt: {},
    createdAt: Timestamp.fromMillis(now),
    deleteAt: Timestamp.fromMillis(now + CHAT_KEEP_MS),
  });
}

export const respondPartnerRequest = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  await requirePartnersEnabled(db, uid);
  const d = dataOf(req);
  const requestId = idArg(d, "requestId");
  if (typeof d.accept !== "boolean") fail("invalid-argument", "INVALID_ARGUMENT", "Accept or decline.");
  const accept = d.accept;
  const ref = db.collection(PARTNER_REQUESTS).doc(requestId);
  const out = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get("toUid") !== uid) fail("permission-denied", "NOT_YOURS", "That request isn't for you.");
    const r = snap.data()!;
    const now = Date.now();
    if (r.status !== "pending" || (ms(r.expiresAt) ?? 0) <= now) fail("failed-precondition", "REQUEST_CLOSED", "This request is no longer open.");
    const postRef = db.collection(PARTNER_POSTS).doc(r.postId);
    const post = await tx.get(postRef);
    if (!accept) {
      tx.update(ref, { status: "declined", respondedAt: Timestamp.fromMillis(now) });
      return { status: "declined", chatId: null, r, eventName: "" };
    }
    if (!post.exists || post.get("status") !== "open") fail("failed-precondition", "REQUEST_CLOSED", "This post is no longer open.");
    if (await blockedEitherWay(db, uid, r.fromUid, tx)) fail("failed-precondition", "REQUEST_CLOSED", "This request is no longer open.");
    const others = await tx.get(db.collection(PARTNER_REQUESTS).where("postId", "==", r.postId).where("status", "==", "pending"));
    const fromPost = r.fromPostId ? await tx.get(db.collection(PARTNER_POSTS).doc(r.fromPostId)) : null;
    const event = (await tx.get(db.collection(EVENT_LISTINGS).doc(r.eventId))).data();
    const chatId = `a_${requestId}`;
    openChat(db, tx, chatId, {
      kind: "adult", a: r.fromUid, b: uid, names: { [r.fromUid]: r.fromName, [uid]: r.toName },
      title: eventLabel(event), eventId: r.eventId, sport: r.sport, requestId,
    });
    tx.update(ref, { status: "accepted", respondedAt: Timestamp.fromMillis(now), chatId });
    tx.update(postRef, { status: "matched", updatedAt: FieldValue.serverTimestamp() });
    tx.set(db.collection(PARTNER_SHARE_CODES).doc(post.get("shareCode")), { revokedAt: FieldValue.serverTimestamp() }, { merge: true });
    if (fromPost?.exists && fromPost.get("status") === "open") {
      tx.update(fromPost.ref, { status: "matched", updatedAt: FieldValue.serverTimestamp() });
      tx.set(db.collection(PARTNER_SHARE_CODES).doc(fromPost.get("shareCode")), { revokedAt: FieldValue.serverTimestamp() }, { merge: true });
    }
    others.docs.filter((o) => o.id !== requestId).forEach((o) => tx.update(o.ref, { status: "closed", respondedAt: Timestamp.fromMillis(now) }));
    return { status: "accepted", chatId, r, eventName: eventLabel(event) };
  });
  if (out.status === "accepted") {
    const requester = await playerForUid(db, out.r.fromUid);
    await notifyPlayer(db, requester?.data, {
      type: "partner_accepted",
      title: "✅ You've got a partner",
      body: `${out.r.toName} accepted for ${out.eventName}. Say hi in chat.`,
      data: { requestId, chatId: out.chatId!, sport: out.r.sport },
    });
  }
  return { status: out.status, chatId: out.chatId };
});

export const withdrawPartnerRequest = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const requestId = idArg(dataOf(req), "requestId");
  const ref = db.collection(PARTNER_REQUESTS).doc(requestId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get("fromUid") !== uid) fail("permission-denied", "NOT_YOURS", "That isn't your request.");
    if (snap.get("status") !== "pending") fail("failed-precondition", "REQUEST_CLOSED", "This request is no longer open.");
    tx.update(ref, { status: "withdrawn", respondedAt: FieldValue.serverTimestamp() });
  });
  return { ok: true };
});

export const myPartnerActivity = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const [adult, kid] = await Promise.all([partnersEnabled(db, uid), kidPartnersEnabled(db, uid)]);
  if (!adult && !kid) fail("failed-precondition", "PARTNERS_DISABLED", "Partner search isn't available yet.");
  const chatsSnap = await db.collection(PARTNER_CHATS).where("memberUids", "array-contains", uid).orderBy("lastActivityAt", "desc").limit(30).get();
  const chats = chatsSnap.docs
    .filter((c) => (c.get("kind") === "kid" ? kid : adult))
    .map((c) => chatSummary(c.id, c.data(), uid));
  if (!adult) return { posts: [], incoming: [], outgoing: [], chats };
  const [posts, incoming, outgoing] = await Promise.all([
    db.collection(PARTNER_POSTS).where("ownerUid", "==", uid).orderBy("createdAt", "desc").limit(30).get(),
    db.collection(PARTNER_REQUESTS).where("toUid", "==", uid).orderBy("createdAt", "desc").limit(50).get(),
    db.collection(PARTNER_REQUESTS).where("fromUid", "==", uid).orderBy("createdAt", "desc").limit(50).get(),
  ]);
  const events = await readListings(db, [...posts.docs, ...incoming.docs, ...outgoing.docs].map((x) => String(x.get("eventId"))));
  const now = Date.now();
  const live = (r: DocumentData) => (r.status === "pending" && (ms(r.expiresAt) ?? 0) <= now ? { ...r, status: "expired" } : r);
  return {
    posts: posts.docs.filter((p) => p.get("status") !== "removed").map((p) => myPost(p.id, p.data(), events.get(p.get("eventId")), uid)),
    incoming: incoming.docs.map((r) => requestItem(r.id, live(r.data()), events.get(r.get("eventId")), "incoming")),
    outgoing: outgoing.docs.map((r) => requestItem(r.id, live(r.data()), events.get(r.get("eventId")), "outgoing")),
    chats,
  };
});

// ─── Share link (signed out) ────────────────────────────

export const previewPartnerShare = onCall(CALLABLE_OPTS, async (req) => {
  const db = getFirestore();
  const subject = rateSubject(req.auth?.uid ?? null, req.rawRequest?.ip);
  if (await overRate(db, subject, "badPartnerCode", BAD_SHARE_LIMIT, BAD_SHARE_WINDOW_MS)) {
    fail("resource-exhausted", "RATE_LIMITED", SHARE_RATE_MESSAGE);
  }
  await countRate(db, subject, "partnerShareCalls", SHARE_CALLS_LIMIT, SHARE_CALLS_WINDOW_MS, SHARE_RATE_MESSAGE);
  const postId = await postByCode(db, dataOf(req).code);
  const snap = postId ? await db.collection(PARTNER_POSTS).doc(postId).get() : null;
  // Kid data never leaves through a link: junior posts don't exist here, and any flagged one reads as invalid.
  if (!snap || !snap.exists || snap.get("isJunior") === true || snap.get("status") === "removed" || !(await partnersEnabled(db, snap.get("ownerUid")))) {
    await countRate(db, subject, "badPartnerCode", BAD_SHARE_LIMIT + 1, BAD_SHARE_WINDOW_MS, SHARE_RATE_MESSAGE);
    fail("not-found", "SHARE_INVALID", SHARE_INVALID_MESSAGE);
  }
  const p = snap.data()!;
  const event = (await readListing(db, p.eventId))?.data;
  const start = ms(event?.startDate) ?? 0;
  const status = p.status === "open" ? (start + DAY_MS <= Date.now() ? "expired" : "open") : p.status === "expired" ? "expired" : "closed";
  return {
    sport: p.sport,
    eventName: eventLabel(event),
    dayKey: event?.dayKey ?? p.dayKey ?? null,
    startAt: start || null,
    timeZone: event?.timeZone ?? null,
    city: event?.city ?? null,
    divisionLabel: p.divisionLabel,
    gameType: p.gameType,
    status,
    postId: snap.id,
  };
});

// ─── Block ──────────────────────────────────────────────

/** Closes open requests (both kinds) and chats between two accounts. */
export async function separate(db: Firestore, a: string, b: string): Promise<void> {
  const pairs: [string, string][] = [[a, b], [b, a]];
  for (const [from, to] of pairs) {
    for (const col of [PARTNER_REQUESTS, KID_PARTNER_REQUESTS]) {
      const snap = await db.collection(col).where("fromUid", "==", from).where("toUid", "==", to).where("status", "==", "pending").get();
      for (const r of snap.docs) await r.ref.update({ status: "closed", respondedAt: FieldValue.serverTimestamp() });
    }
  }
  const chats = await db.collection(PARTNER_CHATS).where("memberUids", "array-contains", a).get();
  for (const c of chats.docs) {
    if ((c.get("memberUids") as string[]).includes(b) && c.get("closed") !== true) {
      await c.ref.update({ closed: true, closedBy: a, closedAt: FieldValue.serverTimestamp() });
    }
  }
}

export const blockPartnerUser = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const d = dataOf(req);
  let other: string | null = null;
  const requestId = idArg(d, "requestId", false);
  const kidRequestId = idArg(d, "kidRequestId", false);
  const postId = idArg(d, "postId", false);
  const chatId = idArg(d, "chatId", false);
  const targetKidId = idArg(d, "targetKidId", false);
  if (requestId || kidRequestId) {
    const s = await db.collection(requestId ? PARTNER_REQUESTS : KID_PARTNER_REQUESTS).doc(requestId || kidRequestId).get();
    if (s.exists && (s.get("fromUid") === uid || s.get("toUid") === uid)) other = s.get("fromUid") === uid ? s.get("toUid") : s.get("fromUid");
  } else if (postId) {
    const s = await db.collection(PARTNER_POSTS).doc(postId).get();
    if (s.exists) other = s.get("ownerUid");
  } else if (chatId) {
    const s = await db.collection(PARTNER_CHATS).doc(chatId).get();
    const members = (s.get("memberUids") as string[] | undefined) ?? [];
    if (members.includes(uid)) other = members.find((m) => m !== uid) ?? null;
  } else if (targetKidId) {
    if (await kidPartnersEnabled(db, uid)) {
      const s = await db.collection(PARTNER_CARDS).doc(targetKidId.toUpperCase()).get();
      if (s.exists) other = s.get("ownerUid");
    }
  }
  if (!other || other === uid) fail("not-found", "NOT_FOUND", "We couldn't find that.");
  await db.collection(PARTNER_BLOCKS).doc(uid).set({ blockedUids: FieldValue.arrayUnion(other), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  await separate(db, uid, other);
  logger.info(`blockPartnerUser: ${uid} blocked someone`);
  return { ok: true };
});

// ─── Chat ───────────────────────────────────────────────

async function memberChat(db: Firestore, uid: string, chatId: string) {
  const ref = db.collection(PARTNER_CHATS).doc(chatId);
  const snap = await ref.get();
  const members = (snap.get("memberUids") as string[] | undefined) ?? [];
  if (!snap.exists || !members.includes(uid)) fail("not-found", "NOT_FOUND", "We couldn't find that chat.");
  const kind = snap.get("kind");
  const on = kind === "kid" ? await kidPartnersEnabled(db, uid) : await partnersEnabled(db, uid);
  if (!on) fail("failed-precondition", kind === "kid" ? "KID_PARTNERS_DISABLED" : "PARTNERS_DISABLED", "Partner search isn't available yet.");
  return { ref, data: snap.data()!, other: members.find((m) => m !== uid)! };
}

export const listPartnerChat = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const d = dataOf(req);
  const chat = await memberChat(db, uid, idArg(d, "chatId"));
  let q = chat.ref.collection(CHAT_MESSAGES).orderBy("sentAt", "desc").limit(200);
  const after = num(d.after);
  if (after !== null) q = chat.ref.collection(CHAT_MESSAGES).where("sentAt", ">", Timestamp.fromMillis(after)).orderBy("sentAt", "desc").limit(200);
  const snap = await q.get();
  const messages = snap.docs.reverse().map((m) => ({
    id: m.id,
    mine: m.get("senderUid") === uid,
    text: m.get("text"),
    sentAt: ms(m.get("sentAt")),
    senderName: chat.data.names?.[m.get("senderUid")] ?? "Partner",
  }));
  await chat.ref.update({ [`lastReadAt.${uid}`]: Timestamp.now() });
  return { chat: chatSummary(chat.ref.id, { ...chat.data, lastReadAt: { ...(chat.data.lastReadAt ?? {}), [uid]: Timestamp.now() } }, uid), messages };
});

export const sendPartnerChatMessage = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const d = dataOf(req);
  const chat = await memberChat(db, uid, idArg(d, "chatId"));
  if (chat.data.closed === true) fail("failed-precondition", "CHAT_CLOSED", "This chat has ended.");
  if (await blockedEitherWay(db, uid, chat.other)) fail("failed-precondition", "CHAT_CLOSED", "This chat has ended.");
  const { text, contactWarning } = cleanChatText(d.text);
  await countRate(db, uid, "partnerChat", CHAT_MESSAGES_PER_DAY, DAY_MS, RATE_MESSAGE);
  const now = Timestamp.now();
  const msgRef = chat.ref.collection(CHAT_MESSAGES).doc();
  const lastPush = ms(chat.data.lastPushAt?.[chat.other]) ?? 0;
  const push = now.toMillis() - lastPush >= CHAT_PUSH_GAP_MS;
  const batch = db.batch();
  batch.set(msgRef, { senderUid: uid, text, contactFlag: contactWarning, sentAt: now, deleteAt: Timestamp.fromMillis(now.toMillis() + CHAT_KEEP_MS) });
  batch.update(chat.ref, {
    lastMessage: text.slice(0, 80),
    lastMessageAt: now,
    lastActivityAt: now,
    lastSenderUid: uid,
    [`lastReadAt.${uid}`]: now,
    ...(push ? { [`lastPushAt.${chat.other}`]: now } : {}),
    deleteAt: Timestamp.fromMillis(now.toMillis() + CHAT_KEEP_MS),
  });
  await batch.commit();
  if (push) {
    const other = await playerForUid(db, chat.other);
    await notifyPlayer(db, other?.data, {
      type: "partner_chat_message",
      title: `New message from ${chat.data.names?.[uid] ?? "your partner"}`,
      body: `About ${chat.data.title ?? "your tournament"}`,
      data: { chatId: chat.ref.id, sport: String(chat.data.sport ?? "") },
    });
  }
  return {
    message: { id: msgRef.id, mine: true, text, sentAt: now.toMillis(), senderName: chat.data.names?.[uid] ?? "" },
    contactWarning,
  };
});

export const closePartnerChat = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const db = getFirestore();
  const chat = await memberChat(db, uid, idArg(dataOf(req), "chatId"));
  if (chat.data.closed !== true) await chat.ref.update({ closed: true, closedBy: uid, closedAt: FieldValue.serverTimestamp() });
  return { ok: true };
});

export { sportLabel };
