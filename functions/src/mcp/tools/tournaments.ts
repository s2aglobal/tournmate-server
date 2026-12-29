import { DocumentData, FieldValue, Firestore, Timestamp } from "firebase-admin/firestore";
import { createHash, randomUUID } from "crypto";
import { validateCreateTournament, ValidationError } from "../../validators";
import { CreateTournamentBody, MatchFormat, RegistrationDoc, TournamentFormat, isSinglesFormat, parseSportType, registrationPlayerIds } from "../../types";
import { DEFAULT_SPORTS_CONFIG, SPORTS_CONFIG_COLLECTION, SPORTS_CONFIG_DOC_ID } from "../../config/sportsCatalog";
import { DRAFTS } from "../collections";
import {
  ToolContext, ToolError, appLink, decodeCursor, distanceKm, encodeCursor, num, requireScope, runCallable, toDate, ugc, when,
  withIdempotency, dropUndefined,
  resolveTimeZone, isValidTimeZone,
} from "./common";
import { getStartedMessage } from "../links";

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
      uid: ctx.uid, kind: "tournament", body: dropUndefined(body), prizeInfo: a.prize_info ?? null, timeZone: resolveTimeZone(a.time_zone, a.start, toDate(a.start ?? null)),
      createdAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + DRAFT_TTL_MS),
    });
    return {
      status: "draft",
      draftId,
      preview: {
        title: body.title, sport: body.sportType, format: body.format, matchFormat: body.matchFormat,
        start: when(toDate(body.date), resolveTimeZone(a.time_zone, a.start, toDate(a.start ?? null))), location: body.location, locationAddress: body.locationAddress,
        registrationDeadline: body.registrationDeadline ? when(toDate(body.registrationDeadline), resolveTimeZone(a.time_zone, a.start, toDate(a.start ?? null))) : null,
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
    if (me.empty) throw new ToolError("NO_PROFILE", getStartedMessage(ctx.cfg.websiteUrl));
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
    const r = await runCallable<{ registrationId: string }>("register", ctx.uid, data);
    return { status: "registered", registrationId: r.registrationId, tournament: tournamentSummary(ctx, t.id, t.data()!) };
  });
}

// ─── Organizer: edit / cancel ───────────────────────────
//
// There is no tournament update/cancel callable: the apps write the tournament
// doc directly under firestore.rules (organizer = createdBy; server-only fields
// registrationCount, autoDraw, deadlineReminderFor, drawMade, awards*,
// finished/finishedAt never change). These tools write only fields the rules
// let the organizer change, with the Admin SDK, after checking createdBy.
// Cancel sets statusRaw "cancelled", which is exactly what
// triggers/onTournamentCancelled.ts watches to notify registered players.

const MIN_LEAD_MS = 60 * 60 * 1000; // validateCreateTournament: at least 1 hour ahead

/** Fields edit_tournament may write; none are server-only in firestore.rules. Date fields lock after the draw. */
export const TOURNAMENT_EDITABLE = ["title", "date", "timeZone", "registrationDeadline", "durationMinutes",
  "location", "locationAddress", "locationLatitude", "locationLongitude", "postalCode", "prizeInfo"] as const;
export const TOURNAMENT_LOCKED_AFTER_DRAW = new Set(["date", "registrationDeadline", "durationMinutes"]);
/** Mirrors firestore.rules tournamentServerFields(): never written by MCP. */
export const TOURNAMENT_SERVER_FIELDS = ["registrationCount", "autoDraw", "deadlineReminderFor", "drawMade", "awards",
  "awardPlayerIds", "awardsNotified", "finished", "finishedAt"];

async function loadOrganizedTournament(ctx: ToolContext, tournamentId: string) {
  const snap = await getAnyCase(ctx.db, "tournaments", tournamentId);
  if (!snap) throw new ToolError("NOT_FOUND", "That tournament doesn't exist.");
  const t = snap.data()!;
  if (t.createdBy !== ctx.uid) throw new ToolError("NOT_ORGANIZER", "Only the organizer can change this tournament.");
  return { ref: snap.ref, id: snap.id, t };
}

function requireOpenTournament(t: DocumentData) {
  if (t.finished === true) throw new ToolError("TOURNAMENT_CLOSED", "This tournament has finished.");
  const status = t.statusRaw ?? "scheduled";
  if (status === "cancelled") throw new ToolError("TOURNAMENT_CLOSED", "This tournament is already cancelled.");
  if (status !== "scheduled") throw new ToolError("TOURNAMENT_CLOSED", `This tournament can't be changed here (status ${status}).`);
}

/** Unique players across the tournament's registrations: who onTournamentCancelled notifies. */
async function registeredPlayerCount(ctx: ToolContext, tournamentId: string): Promise<number> {
  const regs = await ctx.db.collection("registrations").where("tournamentId", "==", tournamentId).get();
  const ids = new Set<string>();
  for (const d of regs.docs) for (const id of registrationPlayerIds(d.data() as RegistrationDoc)) ids.add(id);
  return ids.size;
}

export interface EditTournamentInput {
  tournament_id: string;
  confirm?: boolean;
  idempotency_key?: string;
  title?: string;
  start?: string;
  time_zone?: string;
  registration_deadline?: string | null;
  duration_minutes?: number;
  location?: string;
  location_address?: string;
  location_latitude?: number;
  location_longitude?: number;
  postal_code?: string;
  prize_info?: string | null;
}

/** Tool input -> Firestore update values (Timestamps for dates). Validates like validateCreateTournament. */
export function tournamentEditValues(a: EditTournamentInput, t: DocumentData, now = Date.now()): Record<string, unknown> {
  const u: Record<string, unknown> = {};
  if (a.title !== undefined) {
    const title = a.title.trim();
    if (title.length < 3 || title.length > 100) throw new ToolError("INVALID_ARGUMENT", "Title must be 3-100 characters.");
    u.title = title;
  }
  if (a.location !== undefined) {
    if (a.location.trim().length < 2) throw new ToolError("INVALID_ARGUMENT", "Location is required.");
    u.location = a.location.trim();
  }
  if (a.location_address !== undefined) u.locationAddress = a.location_address.trim();
  if (a.location_latitude !== undefined) u.locationLatitude = a.location_latitude;
  if (a.location_longitude !== undefined) u.locationLongitude = a.location_longitude;
  if (a.postal_code !== undefined) u.postalCode = a.postal_code.trim();
  if (a.prize_info !== undefined) u.prizeInfo = a.prize_info === null ? null : a.prize_info.trim();
  if (a.duration_minutes !== undefined) {
    if (!Number.isInteger(a.duration_minutes) || a.duration_minutes < 15 || a.duration_minutes > 720) {
      throw new ToolError("INVALID_ARGUMENT", "Duration must be between 15 and 720 minutes.");
    }
    u.durationMinutes = a.duration_minutes;
  }
  let start = toDate(t.date);
  if (a.start !== undefined) {
    const d = toDate(a.start);
    if (!d) throw new ToolError("INVALID_ARGUMENT", "start must be ISO 8601 with offset.");
    if (d.getTime() < now + MIN_LEAD_MS) throw new ToolError("INVALID_ARGUMENT", "The tournament must be at least 1 hour in the future.");
    start = d;
    u.date = Timestamp.fromDate(d);
    // Never leave a tournament without a real zone (the app falls back to UTC).
    u.timeZone = resolveTimeZone(a.time_zone, a.start, d, isValidTimeZone(t.timeZone) && t.timeZone !== "UTC" ? t.timeZone : "America/Chicago");
  } else if (a.time_zone !== undefined) {
    if (!isValidTimeZone(a.time_zone)) throw new ToolError("INVALID_ARGUMENT", "time_zone must be an IANA zone, e.g. America/Chicago.");
    u.timeZone = a.time_zone;
  }
  let deadline = toDate(t.registrationDeadline);
  if (a.registration_deadline !== undefined) {
    if (a.registration_deadline === null) {
      deadline = null;
      u.registrationDeadline = null;
    } else {
      const d = toDate(a.registration_deadline);
      if (!d) throw new ToolError("INVALID_ARGUMENT", "registration_deadline must be ISO 8601 with offset.");
      if (d.getTime() <= now) throw new ToolError("INVALID_ARGUMENT", "The registration deadline must be in the future.");
      deadline = d;
      u.registrationDeadline = Timestamp.fromDate(d);
    }
  }
  if (("date" in u || "registrationDeadline" in u) && deadline && start && deadline.getTime() >= start.getTime()) {
    throw new ToolError("INVALID_ARGUMENT", "The registration deadline must be before the tournament start. Pass a new registration_deadline too.");
  }
  return u;
}

function plain(v: unknown): unknown {
  return v instanceof Timestamp ? v.toDate().toISOString() : v ?? null;
}

/** current -> new per field, dropping no-ops. */
export function tournamentEditChanges(t: DocumentData, u: Record<string, unknown>) {
  const out: Array<{ field: string; current: unknown; new: unknown }> = [];
  for (const [field, next] of Object.entries(u)) {
    const cur = plain(t[field]);
    const nv = plain(next);
    if (cur === nv) continue;
    out.push({ field, current: cur, new: nv });
  }
  return out;
}

export async function editTournament(ctx: ToolContext, a: EditTournamentInput) {
  requireScope(ctx, "tournaments:write");
  const prepare = async () => {
    const { ref, id, t } = await loadOrganizedTournament(ctx, a.tournament_id);
    requireOpenTournament(t);
    const u = tournamentEditValues(a, t);
    const changes = tournamentEditChanges(t, u);
    if (t.drawMade === true) {
      const locked = changes.filter((c) => TOURNAMENT_LOCKED_AFTER_DRAW.has(c.field)).map((c) => c.field);
      if (locked.length > 0) {
        throw new ToolError("DRAW_MADE", `The draw is already made, so ${locked.join(", ")} can't change here. Reset the draw in the app first.`);
      }
    }
    return { ref, id, t, u, changes };
  };

  if (!a.confirm) {
    const { id, t, changes } = await prepare();
    if (changes.length === 0) return { status: "no_changes", tournament: tournamentSummary(ctx, id, t) };
    const zone = (changes.find((c) => c.field === "timeZone")?.new as string | undefined) ?? t.timeZone;
    const shown = changes.map((c) => (c.field === "date" || c.field === "registrationDeadline")
      ? { field: c.field === "date" ? "start" : c.field, current: when(toDate(c.current), t.timeZone), new: when(toDate(c.new), zone) }
      : c);
    const timeMoved = changes.some((c) => c.field === "date");
    const regs = timeMoved ? await registeredPlayerCount(ctx, id) : 0;
    return {
      status: "preview",
      action: "edit",
      tournament: tournamentSummary(ctx, id, t),
      changes: shown,
      ...(timeMoved && regs > 0
        ? { warning: `${regs} registered player(s) are NOT notified automatically when the date changes; the organizer should tell them.` }
        : {}),
      nextStep: "Show the user each change (current -> new). Only after they agree, call again with the same fields and confirm: true.",
    };
  }

  return withIdempotency(ctx, "edit_tournament", a.idempotency_key, async () => {
    const { ref, id, changes } = await prepare();
    if (changes.length === 0) {
      const snap = await ref.get();
      return { status: "no_changes", tournament: tournamentSummary(ctx, id, snap.data() ?? {}) };
    }
    await ctx.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const cur = snap.data();
      if (!cur || cur.createdBy !== ctx.uid) throw new ToolError("NOT_ORGANIZER", "Only the organizer can change this tournament.");
      requireOpenTournament(cur);
      const u2 = tournamentEditValues(a, cur);
      if (cur.drawMade === true && Object.keys(u2).some((k) => TOURNAMENT_LOCKED_AFTER_DRAW.has(k) && plain(u2[k]) !== plain(cur[k]))) {
        throw new ToolError("DRAW_MADE", "The draw was made in the meantime; the date can't change here.");
      }
      const update: DocumentData = {};
      for (const [k, v] of Object.entries(u2)) {
        if (!(TOURNAMENT_EDITABLE as readonly string[]).includes(k)) continue; // defence in depth
        update[k] = v === null ? FieldValue.delete() : v;
      }
      tx.update(ref, update);
    });
    const after = (await ref.get()).data() ?? {};
    return {
      status: "updated",
      changedFields: changes.map((c) => (c.field === "date" ? "start" : c.field)),
      tournament: tournamentSummary(ctx, id, after),
    };
  });
}

export async function cancelTournament(ctx: ToolContext, a: { tournament_id: string; confirm?: boolean; idempotency_key?: string }) {
  requireScope(ctx, "tournaments:write");
  if (!a.confirm) {
    const { id, t } = await loadOrganizedTournament(ctx, a.tournament_id);
    if (t.statusRaw === "cancelled") return { status: "already_cancelled", tournament: tournamentSummary(ctx, id, t) };
    requireOpenTournament(t);
    const players = await registeredPlayerCount(ctx, id);
    return {
      status: "preview",
      action: "cancel",
      tournament: tournamentSummary(ctx, id, t),
      willNotify: { registeredPlayers: players },
      note: "Every registered player (partners and roster members included) gets a \"Tournament Cancelled\" notification. Can't be undone here.",
      nextStep: "Tell the user which tournament will be cancelled and how many players will be notified. Only after they agree, call again with { tournament_id, confirm: true }.",
    };
  }
  return withIdempotency(ctx, "cancel_tournament", a.idempotency_key, async () => {
    const { ref, id } = await loadOrganizedTournament(ctx, a.tournament_id);
    const players = await registeredPlayerCount(ctx, id);
    const already = await ctx.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const cur = snap.data();
      if (!cur || cur.createdBy !== ctx.uid) throw new ToolError("NOT_ORGANIZER", "Only the organizer can change this tournament.");
      if (cur.statusRaw === "cancelled") return true;
      requireOpenTournament(cur);
      // Exactly the status change triggers/onTournamentCancelled.ts reacts to.
      tx.update(ref, { statusRaw: "cancelled" });
      return false;
    });
    const after = (await ref.get()).data() ?? {};
    return already
      ? { status: "already_cancelled", tournament: tournamentSummary(ctx, id, after) }
      : { status: "cancelled", notified: { registeredPlayers: players }, tournament: tournamentSummary(ctx, id, after) };
  });
}
