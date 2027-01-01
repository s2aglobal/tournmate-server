import { DocumentData, FieldValue, Firestore, Timestamp, Transaction } from "firebase-admin/firestore";
import { fail } from "../callables/errors";
import {
  EVENT_LISTINGS, DAY_MS, EventCandidate, closesAt, coarse, dayKeyOf, ms, nameKey, nameSimilarity, sameEvent, roundedMiles,
} from "./partners";

/*
 * The shared tournament calendar for partner search (adult spec §4, kid spec §8).
 * TournMate tournaments get a listing on first use, keyed `t_{tournamentId}`,
 * so they never duplicate. Outside tournaments typed by players are matched
 * against existing listings (same sport, ±1 day, same city or within 40 km,
 * similar name) before a new one is made.
 *
 * Location is the event's (venue/city centre sent by the app, rounded to
 * ~1 km), never anyone's home.
 */

export const LISTING_KEEP_MS = 30 * DAY_MS;

export interface Listing { id: string; data: DocumentData }

export function tournamentListingId(tournamentId: string): string {
  return `t_${tournamentId}`;
}

/** The app-facing event card. */
export function eventCard(id: string, d: DocumentData): Record<string, unknown> {
  const start = ms(d.startDate) ?? 0;
  return {
    eventId: id,
    source: d.source === "tournmate" ? "tournmate" : "external",
    tournamentId: d.tournamentId ?? null,
    name: d.name ?? "Tournament",
    sport: d.sport,
    dayKey: d.dayKey,
    startAt: start,
    timeZone: d.timeZone ?? null,
    city: d.city ?? null,
    venue: d.venue ?? null,
    ageGroup: d.ageGroup ?? null,
    closesAt: closesAt(start, ms(d.entryDeadline)),
    postCount: d.postCount ?? 0,
    kidLookingCount: d.kidLookingCount ?? 0,
  };
}

/** The event's label for notifications and chats: "Austin Winter Open". */
export function eventLabel(d: DocumentData | undefined): string {
  return typeof d?.name === "string" && d.name ? d.name : "your tournament";
}

/** Listing fields for a TournMate tournament (null when it isn't a live-sport, upcoming, scheduled event). */
export function listingFromTournament(tournamentId: string, t: DocumentData, live: readonly string[]): DocumentData | null {
  const sport = typeof t.sportType === "string" ? t.sportType : "badminton";
  if (!live.includes(sport)) return null;
  if (!(t.date instanceof Timestamp)) return null;
  if ((t.statusRaw ?? "scheduled") !== "scheduled") return null;
  const tz = typeof t.timeZone === "string" ? t.timeZone : undefined;
  const name = typeof t.title === "string" && t.title.trim() ? t.title.trim().slice(0, 80) : "Tournament";
  const ageGroup = typeof t.ageGroupRaw === "string" && t.ageGroupRaw !== "open" ? t.ageGroupRaw : null;
  return {
    source: "tournmate",
    tournamentId,
    name,
    nameKey: nameKey(name),
    sport,
    startDate: t.date,
    dayKey: dayKeyOf(t.date.toDate(), tz),
    timeZone: tz ?? null,
    city: typeof t.location === "string" ? t.location.slice(0, 60) : null,
    venue: null,
    countryCode: typeof t.countryCode === "string" ? t.countryCode : null,
    postalCode: typeof t.postalCode === "string" ? t.postalCode : null,
    lat: coarse(t.locationLatitude, -90, 90),
    lng: coarse(t.locationLongitude, -180, 180),
    entryDeadline: t.registrationDeadline instanceof Timestamp ? t.registrationDeadline : null,
    ageGroup,
    status: "active",
    postCount: 0,
    kidLookingCount: 0,
    deleteAt: Timestamp.fromMillis(t.date.toMillis() + LISTING_KEEP_MS),
  };
}

/**
 * The listing for `eventId`, or for a TournMate `tournamentId` (created on
 * first use inside `tx`). Fails NOT_FOUND, SPORT_NOT_LIVE or EVENT_IN_PAST.
 * Merged listings resolve to the one they were merged into.
 */
export async function resolveListing(
  db: Firestore, tx: Transaction, input: { eventId?: string; tournamentId?: string }, live: readonly string[], now = Date.now(),
): Promise<Listing> {
  let id = input.eventId ?? (input.tournamentId ? tournamentListingId(input.tournamentId) : "");
  if (!id || id.length > 120 || id.includes("/")) fail("invalid-argument", "INVALID_ARGUMENT", "Pick a tournament.");
  let snap = await tx.get(db.collection(EVENT_LISTINGS).doc(id));
  if (snap.exists && snap.get("status") === "merged" && typeof snap.get("mergedInto") === "string") {
    id = snap.get("mergedInto");
    snap = await tx.get(db.collection(EVENT_LISTINGS).doc(id));
  }
  let data = snap.exists ? snap.data()! : null;
  if (!data && id.startsWith("t_")) {
    const tid = id.slice(2);
    let t = await tx.get(db.collection("tournaments").doc(tid));
    if (!t.exists && tid !== tid.toLowerCase()) t = await tx.get(db.collection("tournaments").doc(tid.toLowerCase()));
    if (!t.exists) fail("not-found", "NOT_FOUND", "We couldn't find that tournament.");
    const fields = listingFromTournament(t.id, t.data()!, live);
    if (!fields) {
      const sport = t.get("sportType") ?? "badminton";
      if (!live.includes(sport)) fail("failed-precondition", "SPORT_NOT_LIVE", "Partner search is for pickleball, tennis and badminton.");
      fail("failed-precondition", "EVENT_IN_PAST", "This tournament isn't taking partners any more.");
    }
    id = tournamentListingId(t.id);
    tx.set(db.collection(EVENT_LISTINGS).doc(id), { ...fields, createdAt: FieldValue.serverTimestamp() });
    data = fields;
  }
  if (!data || data.status === "hidden") fail("not-found", "NOT_FOUND", "We couldn't find that tournament.");
  if (!live.includes(data.sport)) fail("failed-precondition", "SPORT_NOT_LIVE", "Partner search is for pickleball, tennis and badminton.");
  const start = ms(data.startDate) ?? 0;
  if (start + DAY_MS <= now) fail("failed-precondition", "EVENT_IN_PAST", "This tournament has already happened.");
  return { id, data };
}

/** Plain read (no create) for lists; null when missing or hidden. */
export async function readListing(db: Firestore, id: string): Promise<Listing | null> {
  if (!id || id.includes("/")) return null;
  const snap = await db.collection(EVENT_LISTINGS).doc(id).get();
  if (!snap.exists || snap.get("status") === "hidden") return null;
  return { id: snap.id, data: snap.data()! };
}

export async function readListings(db: Firestore, ids: string[]): Promise<Map<string, DocumentData>> {
  const out = new Map<string, DocumentData>();
  const unique = [...new Set(ids.filter((x) => x && !x.includes("/")))];
  for (let i = 0; i < unique.length; i += 100) {
    const refs = unique.slice(i, i + 100).map((id) => db.collection(EVENT_LISTINGS).doc(id));
    for (const s of await db.getAll(...refs)) if (s.exists) out.set(s.id, s.data()!);
  }
  return out;
}

function neighbourDays(dayKey: string): string[] {
  const t = Date.parse(`${dayKey}T00:00:00Z`);
  return [t - DAY_MS, t, t + DAY_MS].map((x) => new Date(x).toISOString().slice(0, 10));
}

/** An existing active listing that is the same event, or null. */
export async function findSameEvent(db: Firestore, sport: string, cand: EventCandidate): Promise<Listing | null> {
  const snap = await db.collection(EVENT_LISTINGS)
    .where("sport", "==", sport)
    .where("dayKey", "in", neighbourDays(cand.dayKey))
    .limit(200)
    .get();
  let best: { l: Listing; score: number } | null = null;
  for (const d of snap.docs) {
    const x = d.data();
    if (x.status !== "active") continue;
    const other: EventCandidate = { name: x.name, nameKey: x.nameKey ?? nameKey(x.name ?? ""), dayKey: x.dayKey, city: x.city ?? undefined, lat: x.lat, lng: x.lng };
    if (!sameEvent(cand, other)) continue;
    const score = nameSimilarity(cand.nameKey, other.nameKey) + (cand.dayKey === other.dayKey ? 0.1 : 0);
    if (!best || score > best.score) best = { l: { id: d.id, data: x }, score };
  }
  return best?.l ?? null;
}

/**
 * Up to `limit` upcoming events for a sport: active listings plus TournMate
 * tournaments not listed yet, filtered by a typed query and sorted by name
 * match, then date, then distance.
 */
export async function suggestListings(
  db: Firestore, sport: string, opts: { query?: string; dayKey?: string; lat?: number | null; lng?: number | null; limit?: number },
  live: readonly string[], now = Date.now(),
): Promise<Record<string, unknown>[]> {
  const today = new Date(now - DAY_MS).toISOString().slice(0, 10);
  const listings = await db.collection(EVENT_LISTINGS)
    .where("sport", "==", sport)
    .where("dayKey", ">=", opts.dayKey ? neighbourDays(opts.dayKey)[0] : today)
    .orderBy("dayKey")
    .limit(200)
    .get();
  const rows: { id: string; d: DocumentData }[] = [];
  const seen = new Set<string>();
  for (const doc of listings.docs) {
    const d = doc.data();
    if (d.status !== "active") continue;
    if (opts.dayKey && !neighbourDays(opts.dayKey).includes(d.dayKey)) continue;
    rows.push({ id: doc.id, d });
    if (d.tournamentId) seen.add(String(d.tournamentId));
  }
  // TournMate tournaments coming up that have no listing yet (shown, created on first post).
  const tSnap = await db.collection("tournaments")
    .where("date", ">=", Timestamp.fromMillis(now))
    .where("statusRaw", "==", "scheduled")
    .orderBy("date")
    .limit(200)
    .get();
  for (const t of tSnap.docs) {
    if (seen.has(t.id)) continue;
    const fields = listingFromTournament(t.id, t.data(), live);
    if (!fields || fields.sport !== sport) continue;
    if (opts.dayKey && !neighbourDays(opts.dayKey).includes(fields.dayKey)) continue;
    rows.push({ id: tournamentListingId(t.id), d: fields });
  }
  const q = opts.query ? nameKey(opts.query) : "";
  const scored = rows
    .map((r) => {
      const score = q ? nameSimilarity(q, r.d.nameKey ?? nameKey(r.d.name ?? "")) : 0;
      const miles = typeof opts.lat === "number" && typeof opts.lng === "number" ? roundedMiles({ lat: opts.lat, lng: opts.lng }, r.d) : null;
      return { r, score, miles };
    })
    .filter((x) => !q || x.score > 0 || String(x.r.d.name ?? "").toLowerCase().includes((opts.query ?? "").toLowerCase().trim()))
    .filter((x) => x.miles === null || x.miles <= 100);
  scored.sort((a, b) => b.score - a.score || String(a.r.d.dayKey).localeCompare(String(b.r.d.dayKey)) || (a.miles ?? 999) - (b.miles ?? 999));
  return scored.slice(0, opts.limit ?? 10).map((x) => eventCard(x.r.id, x.r.d));
}
