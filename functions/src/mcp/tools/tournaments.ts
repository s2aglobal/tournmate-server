import { DocumentData, Firestore, Timestamp } from "firebase-admin/firestore";
import { createHash, randomUUID } from "crypto";
import { register } from "../../callables/registrations";
import { validateCreateTournament, ValidationError } from "../../validators";
import { CreateTournamentBody, MatchFormat, TournamentFormat, isSinglesFormat, parseSportType } from "../../types";
import { DEFAULT_SPORTS_CONFIG, SPORTS_CONFIG_COLLECTION, SPORTS_CONFIG_DOC_ID } from "../../config/sportsCatalog";
import { DRAFTS } from "../store";
import {
  ToolContext, ToolError, appLink, decodeCursor, distanceKm, encodeCursor, num, requireScope, runCallable, toDate, ugc, when,
  withIdempotency, dropUndefined,
} from "./common";

/** registrationCount is server-kept; participantsCount is the older app-written count. */
function entries(t: DocumentData): number {
  return num(t.registrationCount) ?? num(t.participantsCount) ?? 0;
}

function maxParticipants(t: DocumentData): number | null {
  if (typeof t.formatConfigData !== "string") return null;
  try {
    const n = JSON.parse(t.formatConfigData)?.maxParticipants;
    return typeof n === "number" && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function tournamentSummary(ctx: ToolContext, id: string, t: DocumentData, origin?: { lat: number; lng: number }) {
  const lat = num(t.locationLatitude);
  const lng = num(t.locationLongitude);
  const start = toDate(t.date);
  const deadline = toDate(t.registrationDeadline);
  const max = maxParticipants(t);
  return {
    id,
    title: ugc(t.title, 100),
    sport: parseSportType(t.sportType),
    format: t.formatRaw ?? null,
    matchFormat: t.matchFormatRaw ?? null,
    location: ugc(t.location, 120),
    locationAddress: ugc(t.locationAddress, 200),
    start: when(start, t.timeZone),
    registrationDeadline: deadline && start && deadline < start ? when(deadline, t.timeZone) : null,
    entries: entries(t),
    maxEntries: max,
    entryFee: num(t.entryFee) ?? 0,
    currency: t.currency ?? "USD",
    ageGroup: t.ageGroupRaw ?? "open",
    status: t.statusRaw ?? "scheduled",
    drawMade: t.drawMade === true,
    distanceKm: origin && lat !== null && lng !== null ? Math.round(distanceKm(origin.lat, origin.lng, lat, lng) * 10) / 10 : null,
    youAreOrganizer: t.createdBy === ctx.uid,
    link: appLink(ctx.cfg, `tournaments/${id}`),
  };
}

export interface SearchTournamentsInput {
  sport?: string;
  latitude?: number;
  longitude?: number;
  radius_km?: number;
  postal_code?: string;
  from?: string;
  to?: string;
  format?: string;
  open_for_registration?: boolean;
  limit?: number;
  cursor?: string;
}

const SCAN_BATCH = 100;
const SCAN_MAX = 600;

export async function searchTournaments(ctx: ToolContext, a: SearchTournamentsInput) {
  requireScope(ctx, "tournaments:read");
  const limit = Math.min(Math.max(a.limit ?? 10, 1), 25);
  const now = Date.now();
  const from = Math.max(now, a.from ? (toDate(a.from)?.getTime() ?? now) : now);
  const to = a.to ? toDate(a.to)?.getTime() ?? null : null;
  const origin = a.latitude !== undefined && a.longitude !== undefined ? { lat: a.latitude, lng: a.longitude } : undefined;
  const radius = a.radius_km ?? 50;
  let cursor = decodeCursor(a.cursor);
  const out: ReturnType<typeof tournamentSummary>[] = [];
  let scanned = 0;
  let next: string | null = null;
  let done = false;
  while (!done && out.length < limit && scanned < SCAN_MAX) {
    let q = ctx.db.collection("tournaments").where("date", ">=", Timestamp.fromMillis(from)).orderBy("date").orderBy("__name__").limit(SCAN_BATCH);
    if (cursor) q = q.startAfter(Timestamp.fromMillis(cursor.ms), cursor.id);
    const snap = await q.get();
    if (snap.size < SCAN_BATCH) done = true;
    for (const doc of snap.docs) {
      scanned++;
      const t = doc.data();
      const start = toDate(t.date)?.getTime() ?? 0;
      cursor = { ms: start, id: doc.id };
      if (to !== null && start > to) {
        done = true;
        break;
      }
      if ((t.statusRaw ?? "scheduled") !== "scheduled" || t.finished === true) continue;
      if (a.sport && parseSportType(t.sportType) !== a.sport) continue;
      if (a.format && t.formatRaw !== a.format) continue;
      if (a.postal_code && t.postalCode !== a.postal_code) continue;
      const s = tournamentSummary(ctx, doc.id, t, origin);
      if (origin && (s.distanceKm === null || s.distanceKm > radius)) continue;
      if (a.open_for_registration) {
        const deadline = toDate(t.registrationDeadline)?.getTime() ?? start;
        if (s.drawMade || Math.min(deadline, start) <= now) continue;
        if (s.maxEntries !== null && s.entries >= s.maxEntries) continue;
      }
      out.push(s);
      if (out.length >= limit) {
        next = encodeCursor(start, doc.id);
        break;
      }
    }
  }
  if (!next && !done && cursor) next = encodeCursor(cursor.ms, cursor.id);
  return { tournaments: out, nextCursor: next };
}

export async function getTournament(ctx: ToolContext, a: { tournament_id: string }) {
  requireScope(ctx, "tournaments:read");
  const snap = await getAnyCase(ctx.db, "tournaments", a.tournament_id);
  if (!snap) throw new ToolError("NOT_FOUND", "That tournament doesn't exist.");
  const t = snap.data()!;
  const regs = await ctx.db.collection("registrations").where("memberUids", "array-contains", ctx.uid).limit(200).get();
  const mine = regs.docs.filter((r) => typeof r.get("tournamentId") === "string" && r.get("tournamentId").toUpperCase() === snap.id.toUpperCase());
  return {
    tournament: {
      ...tournamentSummary(ctx, snap.id, t),
      prizeInfo: ugc(t.prizeInfo, 300),
      youAreRegistered: mine.length > 0,
      registrationId: mine.length ? mine[0].id : null,
    },
  };
}

async function getAnyCase(db: Firestore, col: string, id: string) {
  if (typeof id !== "string" || !id || id.length > 64 || id.includes("/")) return null;
  for (const candidate of [...new Set([id, id.toUpperCase(), id.toLowerCase()])]) {
    const s = await db.collection(col).doc(candidate).get();
    if (s.exists) return s;
  }
  return null;
}

// ─── Hosting (draft first) ──────────────────────────────

export interface HostTournamentInput {
  draft_id?: string;
  publish?: boolean;
  idempotency_key?: string;
  title?: string;
  sport?: string;
  start?: string;
  time_zone?: string;
  location?: string;
  location_address?: string;
  location_latitude?: number;
  location_longitude?: number;
  postal_code?: string;
  country_code?: string;
  format?: TournamentFormat;
  match_format?: MatchFormat;
  random_pairing?: boolean;
  registration_deadline?: string;
  duration_minutes?: number;
  age_group?: string;
  prize_info?: string;
}

const DRAFT_TTL_MS = 7 * 86_400_000;
/** Mirrors triggers/onTournamentCreated.ts MAX_CREATES_PER_DAY; refuse instead of creating a "flagged" one. */
const MAX_CREATES_PER_DAY = 5;

function uuidFromDraft(draftId: string): string {
  const h = createHash("sha256").update(`tournament:${draftId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`.toUpperCase();
}

export async function liveSports(db: Firestore): Promise<string[]> {
  const snap = await db.collection(SPORTS_CONFIG_COLLECTION).doc(SPORTS_CONFIG_DOC_ID).get();
  const live = snap.get("live");
  const gated = snap.get("liveMinAppVersion");
  const base: string[] = Array.isArray(live) ? live : [...DEFAULT_SPORTS_CONFIG.live];
  return [...base, ...(gated && typeof gated === "object" ? Object.keys(gated) : [])];
}

export async function hostTournament(ctx: ToolContext, a: HostTournamentInput) {
  requireScope(ctx, "tournaments:write");
  return withIdempotency(ctx, "host_tournament", a.idempotency_key, async () => {
    if (a.publish) return publishTournament(ctx, a.draft_id);

    const body: CreateTournamentBody = {
      title: (a.title ?? "").trim(),
      date: a.start ?? "",
      location: (a.location ?? "").trim(),
      locationAddress: (a.location_address ?? "").trim(),
      locationLatitude: a.location_latitude,
      locationLongitude: a.location_longitude,
      countryCode: a.country_code,
      postalCode: a.postal_code,
      sportType: (a.sport ?? "badminton") as CreateTournamentBody["sportType"],
      format: a.format as TournamentFormat,
      matchFormat: a.match_format as MatchFormat,
      randomPairing: a.random_pairing ?? false,
      registrationDeadline: a.registration_deadline,
      entryFee: 0,
      currency: "USD",
      durationMinutes: a.duration_minutes,
      ageGroup: a.age_group as CreateTournamentBody["ageGroup"],
    };
    try {
      validateCreateTournament(body);
    } catch (e) {
      if (e instanceof ValidationError) throw new ToolError("INVALID_ARGUMENT", `${e.field}: ${e.message}`);
      throw e;
    }
    if (body.sportType === "cricket") {
      throw new ToolError("SPORT_NOT_ALLOWED", "Cricket tournaments take team entries; create those in the TournMate app.");
    }
    if (!(await liveSports(ctx.db)).includes(body.sportType as string)) {
      throw new ToolError("SPORT_NOT_ALLOWED", `${body.sportType} isn't open for tournaments yet.`);
    }
    if (body.randomPairing && isSinglesFormat(body.format)) {
      throw new ToolError("INVALID_ARGUMENT", "Random pairing only applies to doubles formats.");
    }
    const draftId = randomUUID();
    await ctx.db.collection(DRAFTS).doc(draftId).set({
      uid: ctx.uid, kind: "tournament", body: dropUndefined(body), prizeInfo: a.prize_info ?? null, timeZone: a.time_zone ?? null,
      createdAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + DRAFT_TTL_MS),
    });
    return {
      status: "draft",
      draftId,
      preview: {
        title: body.title, sport: body.sportType, format: body.format, matchFormat: body.matchFormat,
        start: when(toDate(body.date), a.time_zone), location: body.location, locationAddress: body.locationAddress,
        registrationDeadline: body.registrationDeadline ? when(toDate(body.registrationDeadline), a.time_zone) : null,
        randomPairing: body.randomPairing, ageGroup: body.ageGroup ?? "open", entryFee: 0,
      },
      notes: [
        "Free tournaments only through this connection (paid entry is out of scope for v1).",
        "Scoring and participant-cap settings use the sport's defaults; the organizer can change them in the app before the draw.",
      ],
      nextStep: "Show this to the user. Only after they confirm, call host_tournament with { draft_id, publish: true }.",
    };
  });
}

async function publishTournament(ctx: ToolContext, draftId: string | undefined) {
  if (!draftId || !/^[A-Za-z0-9-]{10,64}$/.test(draftId)) throw new ToolError("INVALID_ARGUMENT", "Pass the draft_id returned when the draft was created.");
  const draftRef = ctx.db.collection(DRAFTS).doc(draftId);
  const tournamentId = uuidFromDraft(draftId);
  const tRef = ctx.db.collection("tournaments").doc(tournamentId);
  const dayAgo = Timestamp.fromMillis(Date.now() - 86_400_000);

  await ctx.db.runTransaction(async (tx) => {
    const ds = await tx.get(draftRef);
    const d = ds.data();
    if (!ds.exists || !d || d.uid !== ctx.uid || d.kind !== "tournament") throw new ToolError("NOT_FOUND", "Unknown draft.");
    if (d.publishedId) return;
    if ((toDate(d.expiresAt)?.getTime() ?? 0) < Date.now()) throw new ToolError("DRAFT_EXPIRED", "That draft expired. Create it again.");
    const body = d.body as CreateTournamentBody;
    try {
      validateCreateTournament(body); // the start time may have slipped into the past since drafting
    } catch (e) {
      if (e instanceof ValidationError) throw new ToolError("INVALID_ARGUMENT", `${e.field}: ${e.message}`);
      throw e;
    }
    const me = await tx.get(ctx.db.collection("players").where("firebaseUid", "==", ctx.uid).limit(1));
    if (me.empty) throw new ToolError("NO_PROFILE", "Finish setting up your TournMate profile in the app first.");
    const recent = await tx.get(ctx.db.collection("tournaments").where("createdBy", "==", ctx.uid).where("createdAt", ">", dayAgo));
    if (recent.size >= MAX_CREATES_PER_DAY) {
      throw new ToolError("RATE_LIMITED", `You can create up to ${MAX_CREATES_PER_DAY} tournaments a day.`);
    }
    const start = new Date(body.date);
    // Same fields the apps write (types/index.ts TournamentDoc; firestore.rules create rule).
    // Server-only fields (registrationCount, drawMade, awards, ...) are never set here.
    const doc: DocumentData = {
      title: body.title,
      date: Timestamp.fromDate(start),
      location: body.location,
      locationAddress: body.locationAddress,
      participantsCount: 0,
      statusRaw: "scheduled",
      formatRaw: body.format,
      matchFormatRaw: body.matchFormat,
      sportType: body.sportType,
      randomPairing: body.randomPairing,
      createdBy: ctx.uid,
      entryFee: 0,
      currency: "USD",
      ageGroupRaw: body.ageGroup ?? "open",
      createdAt: Timestamp.now(),
    };
    if (body.registrationDeadline) doc.registrationDeadline = Timestamp.fromDate(new Date(body.registrationDeadline));
    const optional: Array<[string, unknown]> = [
      ["locationLatitude", body.locationLatitude], ["locationLongitude", body.locationLongitude],
      ["countryCode", body.countryCode], ["postalCode", body.postalCode], ["durationMinutes", body.durationMinutes],
      ["timeZone", d.timeZone], ["prizeInfo", d.prizeInfo],
    ];
    for (const [k, v] of optional) if (v !== undefined && v !== null && v !== "") doc[k] = v;
    // TODO(tournmate): confirm with the iOS/Android create flow whether any other field
    // (e.g. formatConfigData, scoringConfigData, groupCountChosen) must be present for new
    // tournaments; until then they're omitted and the server/app defaults apply.
    tx.create(tRef, doc);
    tx.update(draftRef, { publishedId: tournamentId, publishedAt: Timestamp.now() });
  });
  const snap = await tRef.get();
  return { status: "published", tournament: tournamentSummary(ctx, tournamentId, snap.data() ?? {}) };
}

// ─── Join ───────────────────────────────────────────────

export async function joinTournament(ctx: ToolContext, a: { tournament_id: string; partner_player_id?: string; idempotency_key?: string }) {
  requireScope(ctx, "tournaments:write");
  return withIdempotency(ctx, "join_tournament", a.idempotency_key, async () => {
    const t = await getAnyCase(ctx.db, "tournaments", a.tournament_id);
    if (!t) throw new ToolError("NOT_FOUND", "That tournament doesn't exist.");
    if ((num(t.get("entryFee")) ?? 0) > 0) {
      throw new ToolError("PAID_NOT_SUPPORTED", "This tournament has an entry fee. Register in the TournMate app.");
    }
    if (parseSportType(t.get("sportType")) === "cricket") {
      throw new ToolError("SPORT_NOT_ALLOWED", "Team entries (cricket) aren't supported here yet. Register in the app.");
    }
    const data: Record<string, unknown> = { tournamentId: t.id };
    if (a.partner_player_id) data.partnerId = a.partner_player_id;
    const r = await runCallable<{ registrationId: string }>(register, ctx.uid, data);
    return { status: "registered", registrationId: r.registrationId, tournament: tournamentSummary(ctx, t.id, t.data()!) };
  });
}
