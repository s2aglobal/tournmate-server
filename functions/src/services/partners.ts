import { DocumentData, Firestore, Timestamp, Transaction } from "firebase-admin/firestore";
import { fail } from "../callables/errors";
import { DEFAULT_SPORTS_CONFIG, SPORTS_CONFIG_COLLECTION, SPORTS_CONFIG_DOC_ID } from "../config/sportsCatalog";
import { familyEnabled } from "./family";
import { hasProfanity, ratingTextProblem } from "./ratingText";

/*
 * Partner search (tournmate-partner-search-spec.md, adults, and
 * tournmate-kid-partner-search-spec.md, kids). Pure helpers and the reads
 * the partner callables share.
 *
 * Every collection here is server-only (firestore.rules: read, write false).
 * Apps and the website only talk to the callables.
 *
 *   eventListings/{eventId}      shared tournament calendar. `t_{tournamentId}` for
 *                                TournMate tournaments, random id for outside events.
 *   partnerPosts/{postId}        adults only: "I need a partner for this event".
 *   partnerRequests/{id}         adult request on a post.
 *   partnerShareCodes/{code}     share link → post (adults only; kids never get a link).
 *   partnerCards/{kidId}         kid Partner card, parent-managed, off by default.
 *   kidLookingFor/{id}           a kid's "needs a partner for this event".
 *   kidPartnerRequests/{id}      parent → parent request for one event.
 *   partnerChats/{chatId}        in-app text chat opened when a request is accepted
 *     /messages/{id}             (adult and kid). Nobody's phone or email is shared.
 *   partnerBlocks/{uid}          { blockedUids: [] } both directions are checked.
 *
 * Switches (config/app), both default off:
 *   partners === true or uid in partnersPilotUids          → adult partner search
 *   kidPartners === true or uid in kidPartnersPilotUids,
 *     AND familyEnabled(uid)                                → kid partner search
 */

export const EVENT_LISTINGS = "eventListings";
export const PARTNER_POSTS = "partnerPosts";
export const PARTNER_REQUESTS = "partnerRequests";
export const PARTNER_SHARE_CODES = "partnerShareCodes";
export const PARTNER_CARDS = "partnerCards";
export const KID_LOOKING_FOR = "kidLookingFor";
export const KID_PARTNER_REQUESTS = "kidPartnerRequests";
export const PARTNER_CHATS = "partnerChats";
export const CHAT_MESSAGES = "messages";
export const PARTNER_BLOCKS = "partnerBlocks";

export const DAY_MS = 24 * 3600_000;
export const MILE_KM = 1.609344;

export const PARTNERS_DISABLED_MESSAGE = "Partner search isn't available yet.";
export const KID_PARTNERS_DISABLED_MESSAGE = "Kid partner search isn't available yet.";

// ─── Limits ─────────────────────────────────────────────
export const NOTE_MAX = 140;
export const REQUEST_MESSAGE_MAX = 140;
export const KID_REQUEST_MESSAGE_MAX = 200;
export const ABOUT_MAX = 300;
export const CHAT_MESSAGE_MAX = 500;
export const EVENT_NAME_MAX = 80;
export const DIVISION_MAX = 40;
export const POSTS_PER_DAY = 5;
export const MAX_OPEN_POSTS = 3;
export const REQUESTS_PER_DAY = 20;
export const EXTERNAL_EVENTS_PER_DAY = 10;
export const CHAT_MESSAGES_PER_DAY = 200;
export const KID_REQUESTS_PER_DAY = 10;
export const KID_OPEN_REQUESTS_PER_KID = 5;
export const KID_OPEN_REQUESTS_PER_EVENT = 3;
export const KID_RESULTS_MAX = 20;
export const KID_RATINGS_PER_SPORT = 4;
export const KID_LOOKING_FOR_MAX = 10;
export const KID_HIGHLIGHTS_MAX = 2;
export const DECLINE_COOLDOWN_MS = 30 * DAY_MS;
export const REQUEST_TTL_MS = 7 * DAY_MS;
export const CLOSE_BEFORE_EVENT_MS = 2 * DAY_MS;
export const MIN_ACCOUNT_AGE_MS = 3 * DAY_MS;
export const CARD_CONSENT_VERSION = 1;
export const TRAVEL_MILES = [10, 25, 30, 50, 60, 100] as const;
export const DEFAULT_TRAVEL_MILES = 30;
export const KID_DEFAULT_TRAVEL_MILES = 25;
/** Share previews per caller per 10 minutes, and unknown codes per hour. */
export const SHARE_CALLS_LIMIT = 30;
export const SHARE_CALLS_WINDOW_MS = 10 * 60_000;
export const BAD_SHARE_LIMIT = 10;
export const BAD_SHARE_WINDOW_MS = 3600_000;

export const GAME_TYPES = ["doubles", "mixed"] as const;
export type GameType = (typeof GAME_TYPES)[number];
export const DIVISIONS = ["boys", "girls"] as const;
export type Division = (typeof DIVISIONS)[number];

// ─── Switches ───────────────────────────────────────────

async function appConfig(db: Firestore, tx?: Transaction): Promise<DocumentData | undefined> {
  const ref = db.collection("config").doc("app");
  const snap = tx ? await tx.get(ref) : await ref.get();
  return snap.exists ? snap.data() : undefined;
}

function flagOn(cfg: DocumentData | undefined, flag: string, pilotKey: string, uid: string | null): boolean {
  if (!cfg) return false;
  if (cfg[flag] === true) return true;
  const pilot = cfg[pilotKey];
  return !!uid && Array.isArray(pilot) && pilot.includes(uid);
}

/** Adult partner search: `config/app.partners === true` or uid in `partnersPilotUids`. */
export async function partnersEnabled(db: Firestore, uid: string | null, tx?: Transaction): Promise<boolean> {
  return flagOn(await appConfig(db, tx), "partners", "partnersPilotUids", uid);
}

export async function requirePartnersEnabled(db: Firestore, uid: string, tx?: Transaction): Promise<void> {
  if (!(await partnersEnabled(db, uid, tx))) fail("failed-precondition", "PARTNERS_DISABLED", PARTNERS_DISABLED_MESSAGE);
}

/** Kid partner search: its own flag / pilot list AND My Family on for the uid. */
export async function kidPartnersEnabled(db: Firestore, uid: string | null, tx?: Transaction): Promise<boolean> {
  if (!flagOn(await appConfig(db, tx), "kidPartners", "kidPartnersPilotUids", uid)) return false;
  return familyEnabled(db, uid, tx);
}

export async function requireKidPartnersEnabled(db: Firestore, uid: string, tx?: Transaction): Promise<void> {
  if (!(await kidPartnersEnabled(db, uid, tx))) fail("failed-precondition", "KID_PARTNERS_DISABLED", KID_PARTNERS_DISABLED_MESSAGE);
}

// ─── Sports ─────────────────────────────────────────────

/** Live sports from `config/sports` (pickleball, badminton, tennis by default). Never "generic". */
export async function liveSports(db: Firestore): Promise<string[]> {
  const snap = await db.collection(SPORTS_CONFIG_COLLECTION).doc(SPORTS_CONFIG_DOC_ID).get();
  const live = snap.get("live");
  const raw = Array.isArray(live) ? live.filter((s): s is string => typeof s === "string") : [];
  return (raw.length > 0 ? raw : [...DEFAULT_SPORTS_CONFIG.live]).filter((s) => s !== "generic");
}

export function requireSport(raw: unknown, allowed: readonly string[]): string {
  if (typeof raw !== "string" || !allowed.includes(raw)) {
    fail("invalid-argument", "SPORT_NOT_LIVE", "Pick pickleball, tennis or badminton. Other sports are coming soon.");
  }
  return raw;
}

// ─── Text ───────────────────────────────────────────────

export const TEXT_REJECTED_MESSAGE = "Please remove links, emails, phone numbers or bad words.";

/** Trimmed, whitespace-squeezed, length-checked and moderated text. "" when absent. */
export function cleanText(raw: unknown, key: string, max: number): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") fail("invalid-argument", "INVALID_ARGUMENT", `${key} must be text.`);
  const s = raw.trim().replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n");
  if (s.length > max) fail("invalid-argument", "INVALID_ARGUMENT", `Keep the ${key} to ${max} characters.`);
  if (!s) return "";
  const problem = ratingTextProblem(s);
  if (problem) fail("invalid-argument", "TEXT_REJECTED", TEXT_REJECTED_MESSAGE, { textReason: problem });
  return s;
}

/**
 * Chat text after both sides accepted: bad words are refused; contact
 * details are allowed (people may choose to swap numbers) but flagged so the
 * app can show a one-time safety tip.
 */
export function cleanChatText(raw: unknown): { text: string; contactWarning: boolean } {
  if (typeof raw !== "string" || !raw.trim()) fail("invalid-argument", "INVALID_ARGUMENT", "Write a message.");
  const text = raw.trim().replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n");
  if (text.length > CHAT_MESSAGE_MAX) fail("invalid-argument", "INVALID_ARGUMENT", `Keep messages to ${CHAT_MESSAGE_MAX} characters.`);
  if (hasProfanity(text)) fail("invalid-argument", "TEXT_REJECTED", "Please keep it friendly.", { textReason: "profanity" });
  const problem = ratingTextProblem(text);
  return { text, contactWarning: problem === "contact" || problem === "phone" || problem === "link" };
}

/** A short plain label (division, city, venue): letters, digits, spaces and . , ' & / ( ) + - only. */
export function cleanLabel(raw: unknown, key: string, max: number, required = true): string {
  if (raw === undefined || raw === null || raw === "") {
    if (required) fail("invalid-argument", "INVALID_ARGUMENT", `Add the ${key}.`);
    return "";
  }
  if (typeof raw !== "string") fail("invalid-argument", "INVALID_ARGUMENT", `${key} must be text.`);
  const s = raw.trim().replace(/\s+/g, " ");
  if (!s && required) fail("invalid-argument", "INVALID_ARGUMENT", `Add the ${key}.`);
  if (s.length > max) fail("invalid-argument", "INVALID_ARGUMENT", `Keep the ${key} to ${max} characters.`);
  if (s && !/^[\p{L}\p{N} .,'’&/()+#:-]+$/u.test(s)) fail("invalid-argument", "INVALID_ARGUMENT", `Use letters and numbers for the ${key}.`);
  if (s && ratingTextProblem(s)) fail("invalid-argument", "TEXT_REJECTED", TEXT_REJECTED_MESSAGE);
  return s;
}

// ─── Event dedupe ───────────────────────────────────────

const STOP_WORDS = new Set(["the", "a", "an", "of", "and", "annual", "tournament", "tourney", "open", "championship",
  "championships", "classic", "cup", "event", "presented", "by"]);

/** Lower case, accents/punctuation/years/ordinals and filler words dropped: "The 3rd Annual Austin Winter Open 2027" → "austin winter". */
export function nameKey(name: string): string {
  return name
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w && !STOP_WORDS.has(w) && !/^(19|20)\d\d$/.test(w) && !/^\d+(st|nd|rd|th)$/.test(w))
    .join(" ");
}

/** Token Jaccard similarity of two name keys; 1 when one contains the other. */
export function nameSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b || a.includes(b) || b.includes(a)) return 1;
  const ta = new Set(a.split(" "));
  const tb = new Set(b.split(" "));
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
}

export const SAME_EVENT_SCORE = 0.6;
export const SAME_EVENT_KM = 40;

/** "YYYY-MM-DD" in `timeZone` (UTC when missing/invalid). */
export function dayKeyOf(date: Date, timeZone?: string): string {
  const fmt = (tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
  try {
    return fmt(timeZone || "UTC");
  } catch {
    return fmt("UTC");
  }
}

export function dayDiff(a: string, b: string): number {
  return Math.round(Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS);
}

export function distanceKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const r = 6371;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLng = ((bLng - aLng) * Math.PI) / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(x));
}

/** Miles rounded to the nearest 5 (never an exact distance), or null when either side has no location. */
export function roundedMiles(a: { lat?: unknown; lng?: unknown }, b: { lat?: unknown; lng?: unknown }): number | null {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const [aLat, aLng, bLat, bLng] = [n(a.lat), n(a.lng), n(b.lat), n(b.lng)];
  if (aLat === null || aLng === null || bLat === null || bLng === null) return null;
  const miles = distanceKm(aLat, aLng, bLat, bLng) / MILE_KM;
  return Math.max(5, Math.round(miles / 5) * 5);
}

/** Coordinates kept to 2 decimals (~1 km): the event or metro centre, never a home. */
export function coarse(v: unknown, min: number, max: number): number | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) return null;
  return Math.round(v * 100) / 100;
}

export interface EventCandidate { name: string; nameKey: string; dayKey: string; city?: string; lat?: number | null; lng?: number | null }

/** Whether a typed event is the same as an existing listing: same sport (caller filters), ±1 day, nearby or same city, similar name. */
export function sameEvent(a: EventCandidate, b: EventCandidate): boolean {
  if (dayDiff(a.dayKey, b.dayKey) > 1) return false;
  const sameCity = !!a.city && !!b.city && a.city.toLowerCase() === b.city.toLowerCase();
  const near = typeof a.lat === "number" && typeof a.lng === "number" && typeof b.lat === "number" && typeof b.lng === "number"
    ? distanceKm(a.lat, a.lng, b.lat, b.lng) <= SAME_EVENT_KM : false;
  if (!sameCity && !near) return false;
  return nameSimilarity(a.nameKey, b.nameKey) >= SAME_EVENT_SCORE;
}

// ─── Kid age groups ─────────────────────────────────────

/**
 * Junior age groups per sport, youngest first (kid spec §3.1). `max`: the
 * age reached during the event's year must be below it (same rule as
 * types/index.ts isAgeEligible: u13 → under 13 that year). Exact cut-off
 * dates per governing body are still to be checked.
 */
export const KID_AGE_GROUPS: Record<string, { id: string; label: string; max: number }[]> = {
  badminton: [
    { id: "u11", label: "U11", max: 11 }, { id: "u13", label: "U13", max: 13 }, { id: "u15", label: "U15", max: 15 },
    { id: "u17", label: "U17", max: 17 }, { id: "u19", label: "U19", max: 19 },
  ],
  tennis: [
    { id: "u12", label: "12 & under", max: 13 }, { id: "u14", label: "14 & under", max: 15 },
    { id: "u16", label: "16 & under", max: 17 }, { id: "u18", label: "18 & under", max: 19 },
  ],
  pickleball: [
    { id: "u12", label: "12U", max: 13 }, { id: "u14", label: "14U", max: 15 }, { id: "u18", label: "18U", max: 19 },
  ],
};

export function kidAgeGroups(sport: string): { id: string; label: string; max: number }[] {
  return KID_AGE_GROUPS[sport] ?? KID_AGE_GROUPS.badminton;
}

/** The youngest group a kid fits in `year`, e.g. 2015-born badminton in 2027 (age 12) → u13. */
export function kidAgeGroup(sport: string, birthYear: number, year: number): { id: string; label: string } | null {
  const age = year - birthYear;
  const g = kidAgeGroups(sport).find((x) => age < x.max);
  return g ? { id: g.id, label: g.label } : null;
}

export function fitsAgeGroup(sport: string, groupId: string, birthYear: number, year: number): boolean {
  const g = kidAgeGroups(sport).find((x) => x.id === groupId);
  return !!g && year - birthYear < g.max;
}

export function ageGroupLabel(sport: string, groupId: string | undefined | null): string | null {
  if (!groupId) return null;
  return kidAgeGroups(sport).find((x) => x.id === groupId)?.label ?? null;
}

/** Whether two kids' divisions fit an event: boys' → two boys, girls' → two girls, mixed → one of each. */
export function divisionsFit(eventDivision: string | null | undefined, gameType: string, a?: string | null, b?: string | null): boolean {
  if (gameType === "mixed") return !!a && !!b && a !== b;
  if (eventDivision === "boys" || eventDivision === "girls") return a === eventDivision && b === eventDivision;
  return true;
}

// ─── Levels ─────────────────────────────────────────────

export const KID_LEVEL_ORDER = ["starting", "learning", "matches"];

/** A soft note when two kids' levels are two steps apart. Never blocks. */
export function levelGapNote(a?: string | null, b?: string | null): string | null {
  const ia = KID_LEVEL_ORDER.indexOf(a ?? "");
  const ib = KID_LEVEL_ORDER.indexOf(b ?? "");
  if (ia < 0 || ib < 0 || Math.abs(ia - ib) < 2) return null;
  const label = (i: number) => ["Just starting", "Learning", "Plays matches"][i];
  return `Level gap: ${label(ia)} vs ${label(ib)}`;
}

/** Adult level label ("3.5", "Intermediate"): 1–16 characters, letters/digits/.+- */
export function cleanLevel(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) fail("invalid-argument", "INVALID_ARGUMENT", "Add your level.");
  const s = raw.trim();
  if (s.length > 16 || !/^[\p{L}\p{N} .+/-]+$/u.test(s)) fail("invalid-argument", "INVALID_ARGUMENT", "Use a short level like 3.5 or Intermediate.");
  return s;
}

/** Numeric value of an adult level ("3.5+" → 3.5), or null for words. */
export function levelNumber(level: unknown): number | null {
  if (typeof level !== "string") return null;
  const m = level.match(/\d+(\.\d+)?/);
  return m ? Number(m[0]) : null;
}

// ─── Kid card ───────────────────────────────────────────

export const PLAY_STYLES = ["net", "baseline", "power", "consistent", "all_court", "lefty_friendly"] as const;
export const GOALS = ["fun", "ranked", "nationals", "college"] as const;
export const AVAILABILITY = ["weekends", "weekday_evenings", "school_holidays"] as const;
export const HANDEDNESS = ["right", "left"] as const;
export const PREFERRED_LEVELS = ["similar", "stronger_ok", "any"] as const;
export const EVENTS = ["singles", "doubles", "mixed"] as const;
export const FINISHES = ["winner", "finalist", "semifinal", "quarterfinal", "r16", "group", "played"] as const;

/** Rating / ranking systems offered per sport (self-reported). */
export const RATING_SYSTEMS: Record<string, string[]> = {
  tennis: ["UTR", "WTN", "USTA junior ranking", "Other"],
  pickleball: ["DUPR", "UTR-P", "Junior PPA ranking", "Other"],
  badminton: ["USA Badminton junior ranking", "BWF junior ranking", "Other"],
};

/** Hosts a rating link may point to (https only). Hidden until both parents accept. */
export const RATING_LINK_HOSTS = [
  "utrsports.net", "app.utrsports.net", "worldtennisnumber.com", "usta.com", "playtennis.usta.com",
  "dupr.com", "mydupr.com", "ppatour.com", "usapickleball.org",
  "usabadminton.org", "bwfbadminton.com", "tournamentsoftware.com", "usabadminton.tournamentsoftware.com",
];

export function cleanRatingLink(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || raw.length > 300) fail("invalid-argument", "INVALID_ARGUMENT", "That link doesn't look right.");
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    fail("invalid-argument", "INVALID_ARGUMENT", "That link doesn't look right.");
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== "https:" || !RATING_LINK_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Use a link from the rating or ranking's official site.");
  }
  return u.toString();
}

/** Card strength 0–100 (kid spec §3.3). */
export function cardStrength(card: DocumentData): number {
  let score = 0;
  const sports = Object.values((card.sports ?? {}) as Record<string, DocumentData>);
  if (sports.some((s) => Array.isArray(s.events) && s.events.length > 0 && s.level)) score += 20;
  if (card.division) score += 10;
  if (sports.some((s) => Array.isArray(s.ratings) && s.ratings.some((r: DocumentData) => r.asOf))) score += 20;
  if (Array.isArray(card.results) && card.results.length >= 2) score += 15;
  if (typeof card.about === "string" && card.about.length >= 50 && Array.isArray(card.playStyle) && card.playStyle.length >= 2) score += 15;
  if (Array.isArray(card.availability) && card.availability.length > 0 && card.travelMiles) score += 10;
  if ((card.lookingForCount ?? 0) > 0) score += 10;
  return score;
}

/** The next best step hint for the card meter. */
export function strengthHint(card: DocumentData): string | null {
  const sports = Object.values((card.sports ?? {}) as Record<string, DocumentData>);
  if (!sports.some((s) => Array.isArray(s.events) && s.events.length > 0)) return "Pick the events your child plays";
  if (!card.division) return "Add Boys or Girls to match gendered events";
  if (!sports.some((s) => Array.isArray(s.ratings) && s.ratings.length > 0)) return "Add a rating to show up higher";
  if (!Array.isArray(card.results) || card.results.length < 2) return "Add past tournaments";
  if (!card.about || (card.about as string).length < 50) return "Tell other parents a little more in About";
  if (!Array.isArray(card.availability) || card.availability.length === 0) return "Add when your child can play";
  if ((card.lookingForCount ?? 0) === 0) return "Add a tournament that needs a partner";
  return null;
}

/** Each value must be one of `allowed`; duplicates dropped. */
export function pickList(raw: unknown, allowed: readonly string[], key: string, max = allowed.length): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > max) fail("invalid-argument", "INVALID_ARGUMENT", `Check ${key}.`);
  const out = [...new Set(raw as unknown[])];
  for (const v of out) if (typeof v !== "string" || !allowed.includes(v)) fail("invalid-argument", "INVALID_ARGUMENT", `Check ${key}.`);
  return out as string[];
}

export function pickOne(raw: unknown, allowed: readonly string[], key: string): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || !allowed.includes(raw)) fail("invalid-argument", "INVALID_ARGUMENT", `Check ${key}.`);
  return raw;
}

// ─── Kid request eligibility (kid spec §6) ─────────────

export type EligibilityCode =
  | "OK" | "SIGN_IN" | "FINISH_PROFILE" | "TURN_ON_CARD" | "BLOCKED" | "NOT_OPEN" | "CHOOSE_EVENT" | "AGE_GROUP"
  | "DIVISION" | "ALREADY_PARTNERED" | "REQUEST_PENDING" | "RESPOND_TO_THEM" | "NOT_AVAILABLE" | "ENTRIES_CLOSED"
  | "RATE_LIMITED";

export interface Eligibility { canRequest: boolean; code: EligibilityCode; label: string; note?: string | null }

export interface EligibilityInput {
  signedIn: boolean;
  viewerAdult: boolean;
  viewerAccountAgeMs: number;
  viewerKid?: { id: string; nickname: string; birthYear: number; division?: string | null; level?: string | null; cardOnInSport: boolean } | null;
  sport: string;
  sportLabel: string;
  blocked: boolean;
  target: { id: string; birthYear: number; division?: string | null; level?: string | null; openToRequests: boolean };
  event?: { id: string; label: string; ageGroup?: string | null; gameType: string; division?: string | null; year: number; closesAt: number } | null;
  targetPartnered: boolean;
  viewerKidPartnered: boolean;
  pendingFromViewer: boolean;
  pendingFromTarget: boolean;
  declinedRecently: boolean;
  overLimit: boolean;
  now: number;
  pendingExpiresAt?: number | null;
}

/** One ordered check; the search list and sendKidPartnerRequest both use it, so the button and the server agree. */
export function requestEligibility(i: EligibilityInput): Eligibility {
  const no = (code: EligibilityCode, label: string): Eligibility => ({ canRequest: false, code, label });
  if (!i.signedIn) return no("SIGN_IN", "Sign in to connect");
  if (!i.viewerAdult || i.viewerAccountAgeMs < MIN_ACCOUNT_AGE_MS) return no("FINISH_PROFILE", "Finish your profile to send requests");
  if (!i.viewerKid || !i.viewerKid.cardOnInSport) {
    return no("TURN_ON_CARD", `Turn on ${i.viewerKid?.nickname ?? "your child"}'s ${i.sportLabel} card to send requests`);
  }
  if (i.blocked) return no("BLOCKED", "Not available");
  if (!i.target.openToRequests) return no("NOT_OPEN", "Not taking requests right now");
  if (!i.event) return no("CHOOSE_EVENT", "Choose a tournament to request");
  const e = i.event;
  if (e.ageGroup) {
    const label = ageGroupLabel(i.sport, e.ageGroup) ?? e.ageGroup.toUpperCase();
    if (!fitsAgeGroup(i.sport, e.ageGroup, i.target.birthYear, e.year) || !fitsAgeGroup(i.sport, e.ageGroup, i.viewerKid.birthYear, e.year)) {
      return no("AGE_GROUP", `Not in the ${label} age group for this event`);
    }
  }
  if (!divisionsFit(e.division, e.gameType, i.viewerKid.division, i.target.division)) {
    return no("DIVISION", `Doesn't fit ${e.gameType === "mixed" ? "Mixed Doubles" : e.division === "girls" ? "Girls' Doubles" : "Boys' Doubles"}`);
  }
  if (i.targetPartnered || i.viewerKidPartnered) return no("ALREADY_PARTNERED", "Already has a partner for this event");
  if (i.pendingFromTarget) return no("RESPOND_TO_THEM", "Respond to their request");
  if (i.pendingFromViewer) {
    const days = i.pendingExpiresAt ? Math.max(1, Math.ceil((i.pendingExpiresAt - i.now) / DAY_MS)) : null;
    return no("REQUEST_PENDING", days ? `Request sent · expires in ${days} day${days === 1 ? "" : "s"}` : "Request sent");
  }
  if (i.declinedRecently) return no("NOT_AVAILABLE", "Not available");
  if (e.closesAt <= i.now) return no("ENTRIES_CLOSED", "Entries closed for this event");
  if (i.overLimit) return no("RATE_LIMITED", "You've reached today's request limit");
  return { canRequest: true, code: "OK", label: "Request partner", note: levelGapNote(i.viewerKid.level, i.target.level) };
}

/** When a request stops: 7 days, the entry deadline, or 2 days before the event, whichever is first. */
export function requestExpiry(now: number, eventStart: number, entryDeadline?: number | null): number {
  const options = [now + REQUEST_TTL_MS, eventStart - CLOSE_BEFORE_EVENT_MS];
  if (entryDeadline && entryDeadline > 0) options.push(entryDeadline);
  return Math.min(...options);
}

/** When an event stops taking new requests: the entry deadline, else 2 days before it starts. */
export function closesAt(eventStart: number, entryDeadline?: number | null): number {
  const before = eventStart - CLOSE_BEFORE_EVENT_MS;
  return entryDeadline && entryDeadline > 0 ? Math.min(entryDeadline, before) : before;
}

// ─── Blocks ─────────────────────────────────────────────

/** Whether either uid blocked the other. */
export async function blockedEitherWay(db: Firestore, a: string, b: string, tx?: Transaction): Promise<boolean> {
  const refs = [db.collection(PARTNER_BLOCKS).doc(a), db.collection(PARTNER_BLOCKS).doc(b)];
  const [sa, sb] = tx ? await Promise.all(refs.map((r) => tx.get(r))) : await Promise.all(refs.map((r) => r.get()));
  const has = (snap: FirebaseFirestore.DocumentSnapshot, uid: string) => {
    const list = snap.get("blockedUids");
    return Array.isArray(list) && list.includes(uid);
  };
  return has(sa, b) || has(sb, a);
}

/** Every uid `uid` blocked or was blocked by (for filtering lists). */
export async function blockSet(db: Firestore, uid: string): Promise<Set<string>> {
  const out = new Set<string>();
  const mine = await db.collection(PARTNER_BLOCKS).doc(uid).get();
  const list = mine.get("blockedUids");
  if (Array.isArray(list)) list.forEach((u) => typeof u === "string" && out.add(u));
  const theirs = await db.collection(PARTNER_BLOCKS).where("blockedUids", "array-contains", uid).limit(500).get();
  theirs.docs.forEach((d) => out.add(d.id));
  return out;
}

// ─── Misc ───────────────────────────────────────────────

export const ms = (v: unknown): number | null => (v instanceof Timestamp ? v.toMillis() : null);

/** "Priya R." from "Priya Rao": first name + last initial, never the full name. */
export function shortName(name: unknown): string {
  if (typeof name !== "string" || !name.trim()) return "Player";
  const parts = name.trim().split(/\s+/);
  const first = parts[0];
  if (parts.length < 2) return first;
  const initial = [...parts[parts.length - 1]][0] ?? "";
  return /^\p{L}$/u.test(initial) ? `${first} ${initial.toLocaleUpperCase()}.` : first;
}

export function sportLabel(sport: string): string {
  return sport === "pickleball" ? "pickleball" : sport === "tennis" ? "tennis" : sport === "badminton" ? "badminton" : sport;
}

export function shareUrl(code: string): string {
  return `https://www.tournmate.com/partner/${code}`;
}

/** Drops undefined values (Firestore rejects them). */
export function compact<T extends Record<string, unknown>>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}
