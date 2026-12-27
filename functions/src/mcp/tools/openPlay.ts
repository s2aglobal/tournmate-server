import { DocumentData, Timestamp } from "firebase-admin/firestore";
import { randomUUID, createHash } from "crypto";
import { createSession, joinSession, leaveSession } from "../../callables/openPlay";
import { capacityFor, sessionCapacity, sessionWindow } from "../../services/openPlay";
import { playerForUid, sameId } from "../../services/identity";
import { parseSportType } from "../../types";
import { DRAFTS } from "../store";
import {
  ToolContext, ToolError, appLink, decodeCursor, distanceKm, encodeCursor, idsOf, num, requireScope, runCallable, toDate, ugc, when,
  withIdempotency,
} from "./common";

export function sessionSummary(ctx: ToolContext, id: string, s: DocumentData, origin?: { lat: number; lng: number }) {
  const { start, end } = sessionWindow(s);
  const attendees = idsOf(s.attendeeIds);
  const cap = sessionCapacity(s);
  const lat = num(s.venueLatitude);
  const lng = num(s.venueLongitude);
  return {
    id,
    title: ugc(s.title, 100) ?? "Open Play",
    sport: parseSportType(s.sportType),
    venue: ugc(s.venue, 120),
    venueAddress: ugc(s.venueAddress, 200),
    start: when(start, s.timeZone),
    end: when(end, s.timeZone),
    durationMinutes: num(s.durationMinutes),
    gameType: s.gameType ?? s.gameTypeRaw ?? "any",
    skillLevel: s.skillLevel ?? "allLevels",
    courts: num(s.courts) ?? 1,
    capacity: cap,
    playersJoined: attendees.length,
    spotsLeft: Math.max(0, cap - attendees.length),
    waitlistCount: idsOf(s.waitlistIds).length,
    costPerPerson: num(s.costPerPerson),
    currency: s.currency ?? "USD",
    status: s.status ?? "active",
    distanceKm: origin && lat !== null && lng !== null ? Math.round(distanceKm(origin.lat, origin.lng, lat, lng) * 10) / 10 : null,
    youAreHost: s.hostId === ctx.uid,
    youJoined: idsOf(s.attendeeUids).includes(ctx.uid),
    link: appLink(ctx.cfg, `open-play/${id}`),
  };
}

export interface SearchOpenPlayInput {
  sport?: string;
  latitude?: number;
  longitude?: number;
  radius_km?: number;
  postal_code?: string;
  from?: string;
  to?: string;
  skill_level?: string;
  game_type?: string;
  only_with_spots?: boolean;
  limit?: number;
  cursor?: string;
}

const SCAN_BATCH = 100;
const SCAN_MAX = 600;

export async function searchOpenPlay(ctx: ToolContext, a: SearchOpenPlayInput) {
  requireScope(ctx, "openplay:read");
  const limit = Math.min(Math.max(a.limit ?? 10, 1), 25);
  const now = Date.now();
  const from = Math.max(now, a.from ? (toDate(a.from)?.getTime() ?? now) : now);
  const to = a.to ? toDate(a.to)?.getTime() ?? null : null;
  const origin = a.latitude !== undefined && a.longitude !== undefined ? { lat: a.latitude, lng: a.longitude } : undefined;
  const radius = a.radius_km ?? 25;
  let cursor = decodeCursor(a.cursor);
  const out: ReturnType<typeof sessionSummary>[] = [];
  let scanned = 0;
  let next: string | null = null;
  let exhausted = false;

  while (out.length < limit && scanned < SCAN_MAX) {
    let q = ctx.db.collection("playSessions").where("date", ">=", Timestamp.fromMillis(from)).orderBy("date").orderBy("__name__").limit(SCAN_BATCH);
    if (cursor) q = q.startAfter(Timestamp.fromMillis(cursor.ms), cursor.id);
    const snap = await q.get();
    if (snap.empty) {
      exhausted = true;
      break;
    }
    for (const doc of snap.docs) {
      scanned++;
      const s = doc.data();
      const start = toDate(s.date)?.getTime() ?? 0;
      cursor = { ms: start, id: doc.id };
      if (to !== null && start > to) {
        exhausted = true;
        break;
      }
      if ((s.status ?? "active") !== "active") continue;
      if (a.sport && parseSportType(s.sportType) !== a.sport) continue;
      if (a.skill_level && s.skillLevel && s.skillLevel !== a.skill_level && s.skillLevel !== "allLevels") continue;
      if (a.game_type && (s.gameType ?? "any") !== a.game_type) continue;
      if (a.postal_code && s.postalCode !== a.postal_code) continue;
      const summary = sessionSummary(ctx, doc.id, s, origin);
      if (origin && (summary.distanceKm === null || summary.distanceKm > radius)) continue;
      if (a.only_with_spots && summary.spotsLeft === 0) continue;
      out.push(summary);
      if (out.length >= limit) {
        next = encodeCursor(start, doc.id);
        break;
      }
    }
    if (exhausted || snap.size < SCAN_BATCH) {
      exhausted = exhausted || snap.size < SCAN_BATCH;
      if (out.length < limit) break;
    }
  }
  if (!next && !exhausted && cursor) next = encodeCursor(cursor.ms, cursor.id);
  return { sessions: out, nextCursor: next };
}

// ─── Hosting (draft first) ──────────────────────────────

export interface HostOpenPlayInput {
  draft_id?: string;
  publish?: boolean;
  idempotency_key?: string;
  title?: string;
  sport?: string;
  venue?: string;
  venue_address?: string;
  venue_latitude?: number;
  venue_longitude?: number;
  postal_code?: string;
  country_code?: string;
  start?: string;
  time_zone?: string;
  duration_minutes?: number;
  courts?: number;
  game_type?: string;
  skill_level?: string;
  notes?: string;
  cost_per_person?: number;
  currency?: string;
}

const DRAFT_TTL_MS = 7 * 86_400_000;

/** Deterministic upper-case UUID from a draft id, so a retried publish can't create a second session. */
function uuidFromDraft(draftId: string): string {
  const h = createHash("sha256").update(`openplay:${draftId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`.toUpperCase();
}

async function loadDraft(ctx: ToolContext, draftId: string, kind: "open_play" | "tournament") {
  if (!/^[A-Za-z0-9-]{10,64}$/.test(draftId)) throw new ToolError("NOT_FOUND", "Unknown draft.");
  const ref = ctx.db.collection(DRAFTS).doc(draftId);
  const snap = await ref.get();
  const d = snap.data();
  if (!snap.exists || !d || d.uid !== ctx.uid || d.kind !== kind) throw new ToolError("NOT_FOUND", "Unknown draft.");
  if ((toDate(d.expiresAt)?.getTime() ?? 0) < Date.now()) throw new ToolError("DRAFT_EXPIRED", "That draft expired. Create it again.");
  return { ref, d };
}

export async function hostOpenPlay(ctx: ToolContext, a: HostOpenPlayInput) {
  requireScope(ctx, "openplay:write");
  return withIdempotency(ctx, "host_open_play", a.idempotency_key, async () => {
    if (a.publish) {
      if (!a.draft_id) throw new ToolError("INVALID_ARGUMENT", "Pass the draft_id returned when the draft was created.");
      const { ref, d } = await loadDraft(ctx, a.draft_id, "open_play");
      if (d.publishedId) {
        return { status: "published", sessionId: d.publishedId, link: appLink(ctx.cfg, `open-play/${d.publishedId}`) };
      }
      const sessionId = uuidFromDraft(a.draft_id);
      try {
        await runCallable(createSession, ctx.uid, { ...d.payload, sessionId });
      } catch (e) {
        // A retry after a successful create: the session already exists.
        const exists = (await ctx.db.collection("playSessions").doc(sessionId).get()).exists;
        if (!exists) throw e;
      }
      await ref.update({ publishedId: sessionId, publishedAt: Timestamp.now() });
      const snap = await ctx.db.collection("playSessions").doc(sessionId).get();
      return { status: "published", session: sessionSummary(ctx, sessionId, snap.data() ?? {}) };
    }

    if (!a.venue || !a.start) throw new ToolError("INVALID_ARGUMENT", "A venue and a start time are needed.");
    const start = toDate(a.start);
    if (!start || start.getTime() <= Date.now()) throw new ToolError("INVALID_ARGUMENT", "Pick a start time in the future (ISO 8601 with offset).");
    // Payload in exactly the createSession({...}) request shape; validated again by the callable on publish.
    const payload: Record<string, unknown> = {
      title: a.title ?? "Open Play",
      venue: a.venue,
      date: start.toISOString(),
      sportType: a.sport ?? "badminton",
      gameType: a.game_type ?? "any",
      durationMinutes: a.duration_minutes ?? 90,
      courts: a.courts ?? 1,
    };
    const optional: Array<[string, unknown]> = [
      ["venueAddress", a.venue_address], ["venueLatitude", a.venue_latitude], ["venueLongitude", a.venue_longitude],
      ["postalCode", a.postal_code], ["countryCode", a.country_code], ["timeZone", a.time_zone],
      ["skillLevel", a.skill_level], ["notes", a.notes], ["costPerPerson", a.cost_per_person], ["currency", a.currency],
    ];
    for (const [k, v] of optional) if (v !== undefined && v !== null && v !== "") payload[k] = v;
    const draftId = randomUUID();
    await ctx.db.collection(DRAFTS).doc(draftId).set({
      uid: ctx.uid, kind: "open_play", payload, createdAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + DRAFT_TTL_MS),
    });
    return {
      status: "draft",
      draftId,
      preview: {
        title: payload.title, sport: payload.sportType, venue: payload.venue, venueAddress: payload.venueAddress ?? null,
        start: when(start, payload.timeZone), durationMinutes: payload.durationMinutes, gameType: payload.gameType,
        courts: payload.courts, capacity: capacityFor(payload.gameType, payload.courts as number),
        skillLevel: payload.skillLevel ?? "allLevels", costPerPerson: payload.costPerPerson ?? null,
      },
      nextStep: "Show this to the user. Only after they confirm, call host_open_play with { draft_id, publish: true }.",
    };
  });
}

// ─── Join / leave ───────────────────────────────────────

export async function joinOpenPlay(ctx: ToolContext, a: { session_id: string; idempotency_key?: string }) {
  requireScope(ctx, "openplay:write");
  return withIdempotency(ctx, "join_open_play", a.idempotency_key, async () => {
    const r = await runCallable<{ status: "joined" | "waitlisted" }>(joinSession, ctx.uid, { sessionId: a.session_id });
    const snap = await ctx.db.collection("playSessions").doc(a.session_id.toUpperCase()).get()
      .then((s) => (s.exists ? s : ctx.db.collection("playSessions").doc(a.session_id).get()));
    let position: number | null = null;
    if (r.status === "waitlisted" && snap.exists) {
      const me = await playerForUid(ctx.db, ctx.uid);
      const idx = idsOf(snap.get("waitlistIds")).findIndex((id) => sameId(id, me?.id));
      position = idx >= 0 ? idx + 1 : null;
    }
    return {
      status: r.status === "joined" ? "confirmed" : "waitlisted",
      waitlistPosition: position,
      session: snap.exists ? sessionSummary(ctx, snap.id, snap.data()!) : null,
    };
  });
}

export async function leaveOpenPlay(ctx: ToolContext, a: { session_id: string; idempotency_key?: string }) {
  requireScope(ctx, "openplay:write");
  return withIdempotency(ctx, "leave_open_play", a.idempotency_key, async () => {
    const r = await runCallable<{ status: "left" }>(leaveSession, ctx.uid, { sessionId: a.session_id });
    return { status: r.status, sessionId: a.session_id };
  });
}
