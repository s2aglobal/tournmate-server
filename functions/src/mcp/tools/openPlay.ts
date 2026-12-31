import { DocumentData, Timestamp } from "firebase-admin/firestore";
import { randomUUID, createHash } from "crypto";
import { PUBLIC_SESSIONS, capacityFor, locateSession, sessionCapacity, sessionCourts, sessionWindow } from "../../services/openPlay";
import { displayInviteCode } from "../../services/privateSessions";
import { audienceOf } from "../../services/familySessions";
import { playerForUid, sameId } from "../../services/identity";
import { parseSportType } from "../../types";
import { DRAFTS } from "../collections";
import {
  ToolContext, ToolError, appLink, decodeCursor, distanceKm, encodeCursor, idsOf, num, requireScope, runCallable, toDate, ugc, when,
  withIdempotency,
  resolveTimeZone, isValidTimeZone, offsetMinutesAt,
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
    visibility: s.visibility === "private" ? "private" : "public",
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
    // Public sessions only. Private sessions live in `privateSessions` and are never searchable.
    let q = ctx.db.collection(PUBLIC_SESSIONS).where("date", ">=", Timestamp.fromMillis(from)).orderBy("date").orderBy("__name__").limit(SCAN_BATCH);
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
  /** "private": invite-only, never in search; the host gets an invite code/link to share. */
  visibility?: "public" | "private";
}

/**
 * Link format the backend's invite parser accepts (services/privateSessions.ts
 * normalizeInviteCode). The code alone also works in the app's "Join with code".
 */
const INVITE_LINK_BASE = "https://www.tournmate.com/invite/";

function inviteFor(code: unknown) {
  if (typeof code !== "string" || !code) return null;
  return {
    code: displayInviteCode(code),
    link: `${INVITE_LINK_BASE}${code}`,
    howToShare: "Only people with this code or link (or players the host invites in the app) can see and join. Share it with your group.",
  };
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
      const sessionId = (d.publishedId as string | undefined) ?? uuidFromDraft(a.draft_id);
      if (!d.publishedId) {
        try {
          await runCallable<{ sessionId: string; inviteCode?: string }>("createSession", ctx.uid, { ...d.payload, sessionId });
        } catch (e) {
          // A retry after a successful create: the session already exists (public or private).
          const existing = await locateSession(ctx.db, sessionId);
          if (!(await existing.ref.get()).exists) throw e;
        }
        await ref.update({ publishedId: sessionId, publishedAt: Timestamp.now() });
      }
      const loc = await locateSession(ctx.db, sessionId);
      const s = (await loc.ref.get()).data() ?? {};
      return {
        status: "published",
        session: sessionSummary(ctx, loc.id, s),
        // Host only: the invite code is read from the host's own private session.
        invite: loc.isPrivate && s.hostId === ctx.uid ? inviteFor(s.inviteCode) : null,
      };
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
      // Always set: without it the app shows UTC / 24-hour times.
      timeZone: resolveTimeZone(a.time_zone, a.start, start),
    };
    // Old apps never send visibility; createSession defaults to public. Private needs config/app.privateSessions.
    if (a.visibility === "private") payload.visibility = "private";
    const optional: Array<[string, unknown]> = [
      ["venueAddress", a.venue_address], ["venueLatitude", a.venue_latitude], ["venueLongitude", a.venue_longitude],
      ["postalCode", a.postal_code], ["countryCode", a.country_code],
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
        visibility: payload.visibility === "private" ? "private" : "public",
        visibilityNote: payload.visibility === "private"
          ? "Private: invite-only. It won't appear in search or be announced; after publishing you get an invite code and link to share."
          : "Public: anyone nearby can find and join it.",
      },
      nextStep: "Show this to the user, including whether it is public or private. Only after they confirm, call host_open_play with { draft_id, publish: true }.",
    };
  });
}

// ─── Join / leave ───────────────────────────────────────

export async function joinOpenPlay(ctx: ToolContext, a: { session_id: string; idempotency_key?: string }) {
  requireScope(ctx, "openplay:write");
  return withIdempotency(ctx, "join_open_play", a.idempotency_key, async () => {
    // Works for public sessions, and for private ones only if the host invited this player in the app
    // (joinSession enforces that; otherwise NOT_INVITED). Joining by invite code is not offered here.
    const r = await runCallable<{ status: "joined" | "waitlisted" }>("joinSession", ctx.uid, { sessionId: a.session_id });
    const snap = await (await locateSession(ctx.db, a.session_id)).ref.get();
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
    const r = await runCallable<{ status: "left" }>("leaveSession", ctx.uid, { sessionId: a.session_id });
    return { status: r.status, sessionId: a.session_id };
  });
}

// ─── Host management: edit / cancel / finish ────────────
//
// All three are preview first: without `confirm: true` nothing is written.
// The caller must be the host (the backend callables check hostId against the
// authenticated uid again on confirm). Works for public and private sessions.

/** The caller's own hosted session. Private sessions they don't host look "not found" (no existence leak). */
async function loadHostedSession(ctx: ToolContext, sessionId: string) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(sessionId)) throw new ToolError("NOT_FOUND", "Unknown session.");
  const loc = await locateSession(ctx.db, sessionId);
  const snap = await loc.ref.get();
  if (!snap.exists) throw new ToolError("NOT_FOUND", "Unknown session.");
  const s = snap.data()!;
  if (s.hostId !== ctx.uid) {
    if (loc.isPrivate) throw new ToolError("NOT_FOUND", "Unknown session.");
    throw new ToolError("NOT_HOST", "Only the host can change this session.");
  }
  return { loc, s };
}

/** Players the backend notifies on cancel: joined + waitlisted, minus the host, de-duplicated (as cancelSessionFor does). */
export function notifyCounts(s: DocumentData, hostPlayerId: string | null | undefined) {
  const seen = new Set<string>();
  const count = (ids: string[]) => {
    let n = 0;
    for (const id of ids) {
      const k = id.toUpperCase();
      if (seen.has(k) || (hostPlayerId && k === hostPlayerId.toUpperCase())) continue;
      seen.add(k);
      n++;
    }
    return n;
  };
  const attendees = count(idsOf(s.attendeeIds));
  const waitlisted = count(idsOf(s.waitlistIds));
  return { attendees, waitlisted, total: attendees + waitlisted };
}

function requireActive(s: DocumentData) {
  const status = s.status ?? "active";
  if (status !== "active") throw new ToolError("SESSION_CLOSED", `This session is already ${status}.`);
}

export async function cancelOpenPlay(ctx: ToolContext, a: { session_id: string; confirm?: boolean; idempotency_key?: string }) {
  requireScope(ctx, "openplay:write");
  if (!a.confirm) {
    const { loc, s } = await loadHostedSession(ctx, a.session_id);
    if (s.status === "cancelled") return { status: "already_cancelled", session: sessionSummary(ctx, loc.id, s) };
    requireActive(s);
    const host = await playerForUid(ctx.db, ctx.uid);
    return {
      status: "preview",
      action: "cancel",
      session: sessionSummary(ctx, loc.id, s),
      willNotify: notifyCounts(s, host?.id),
      note: loc.isPrivate
        ? "Joined and waitlisted players get a \"Session Cancelled\" notification. The invite code/link stops working and pending invites are removed."
        : "Joined and waitlisted players get a \"Session Cancelled\" notification. It frees one of the host's 3 upcoming-session slots.",
      nextStep: "Tell the user which session will be cancelled and how many players will be notified. Only after they agree, call again with { session_id, confirm: true }.",
    };
  }
  return withIdempotency(ctx, "cancel_open_play", a.idempotency_key, async () => {
    const { loc, s } = await loadHostedSession(ctx, a.session_id);
    if (s.status === "cancelled") return { status: "already_cancelled", session: sessionSummary(ctx, loc.id, s) };
    const host = await playerForUid(ctx.db, ctx.uid);
    const notified = notifyCounts(s, host?.id);
    await runCallable<{ status: "cancelled" }>("cancelSession", ctx.uid, { sessionId: loc.id });
    const after = (await loc.ref.get()).data() ?? s;
    return { status: "cancelled", session: sessionSummary(ctx, loc.id, after), notified };
  });
}

export async function finishOpenPlay(ctx: ToolContext, a: { session_id: string; confirm?: boolean; idempotency_key?: string }) {
  requireScope(ctx, "openplay:write");
  if (!a.confirm) {
    const { loc, s } = await loadHostedSession(ctx, a.session_id);
    if (s.status === "completed") return { status: "already_finished", session: sessionSummary(ctx, loc.id, s) };
    requireActive(s);
    const host = await playerForUid(ctx.db, ctx.uid);
    const started = sessionWindow(s).start.getTime() <= Date.now();
    const counts = notifyCounts(s, host?.id);
    return {
      status: "preview",
      action: "finish",
      session: sessionSummary(ctx, loc.id, s),
      started,
      willNotify: { attendees: counts.attendees },
      note: started
        ? "Marks the session completed, as the app's Finish button does. Joined players are told by the app's usual session-finished notification."
        : "This session hasn't started yet. Finishing marks it completed now; to call it off instead, use cancel_open_play.",
      nextStep: "Tell the user and, only after they agree, call again with { session_id, confirm: true }.",
    };
  }
  return withIdempotency(ctx, "finish_open_play", a.idempotency_key, async () => {
    const { loc } = await loadHostedSession(ctx, a.session_id);
    await runCallable<{ status: "completed" }>("finishSession", ctx.uid, { sessionId: loc.id });
    const after = (await loc.ref.get()).data() ?? {};
    return { status: "finished", session: sessionSummary(ctx, loc.id, after) };
  });
}

export interface EditOpenPlayInput {
  session_id: string;
  confirm?: boolean;
  idempotency_key?: string;
  title?: string;
  notes?: string | null;
  start?: string;
  time_zone?: string;
  duration_minutes?: number;
  courts?: number;
  game_type?: string;
  skill_level?: string;
  sport?: string;
  venue?: string;
  venue_address?: string;
  venue_latitude?: number;
  venue_longitude?: number;
  postal_code?: string;
  cost_per_person?: number | null;
}

/** Same set as the backend's LOCKED_FIELDS (callables/openPlay.ts): fixed once anyone besides the host has joined. */
export const EDIT_LOCKED_FIELDS = new Set([
  "date", "durationMinutes", "gameType", "sportType", "costPerPerson",
  "venue", "venueAddress", "venueLatitude", "venueLongitude",
]);

/**
 * Zone for an edited start: explicit time_zone if valid; else keep the session's own zone when the
 * new start's offset matches it; else infer from the offset (never UTC).
 */
export function zoneForEdit(explicit: unknown, startIso: string, start: Date, current: unknown): string {
  if (isValidTimeZone(explicit)) return explicit;
  const cur = isValidTimeZone(current) && current !== "UTC" && current !== "Etc/UTC" ? current : undefined;
  const m = /([+-])(\d{2}):?(\d{2})$/.exec(startIso.trim());
  if (cur && m) {
    const off = (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
    if (offsetMinutesAt(start, cur) === off) return cur;
  }
  return resolveTimeZone(undefined, startIso, start, cur ?? "America/Chicago");
}

/** Builds the updateSession payload (only fields given) from tool input. Throws on bad values. */
export function editPayload(a: EditOpenPlayInput, current: DocumentData): Record<string, unknown> {
  const p: Record<string, unknown> = {};
  if (a.title !== undefined) p.title = a.title;
  if (a.notes !== undefined) p.notes = a.notes;
  if (a.duration_minutes !== undefined) p.durationMinutes = a.duration_minutes;
  if (a.courts !== undefined) p.courts = a.courts;
  if (a.game_type !== undefined) p.gameType = a.game_type;
  if (a.skill_level !== undefined) p.skillLevel = a.skill_level;
  if (a.sport !== undefined) p.sportType = a.sport;
  if (a.venue !== undefined) p.venue = a.venue;
  if (a.venue_address !== undefined) p.venueAddress = a.venue_address;
  if (a.venue_latitude !== undefined) p.venueLatitude = a.venue_latitude;
  if (a.venue_longitude !== undefined) p.venueLongitude = a.venue_longitude;
  if (a.postal_code !== undefined) p.postalCode = a.postal_code;
  if (a.cost_per_person !== undefined) p.costPerPerson = a.cost_per_person;
  if (a.start !== undefined) {
    const start = toDate(a.start);
    if (!start || start.getTime() <= Date.now()) throw new ToolError("INVALID_ARGUMENT", "Pick a start time in the future (ISO 8601 with offset).");
    p.date = start.toISOString();
    // Always store a real zone with a new time, so the app never falls back to UTC / 24-hour.
    p.timeZone = zoneForEdit(a.time_zone, a.start, start, current.timeZone);
  } else if (a.time_zone !== undefined) {
    if (!isValidTimeZone(a.time_zone)) throw new ToolError("INVALID_ARGUMENT", "time_zone must be an IANA zone, e.g. America/Chicago.");
    p.timeZone = a.time_zone;
  }
  return p;
}

function currentValue(s: DocumentData, key: string): unknown {
  if (key === "courts") return sessionCourts(s) ?? 1;
  if (key === "gameType") return s.gameType ?? s.gameTypeRaw ?? "any";
  if (key === "date") return toDate(s.date)?.toISOString() ?? null;
  return s[key] ?? null;
}

/** Field-by-field current -> new, dropping no-op changes (as updateSession does). */
export function editChanges(s: DocumentData, payload: Record<string, unknown>) {
  const out: Array<{ field: string; current: unknown; new: unknown }> = [];
  for (const [field, next] of Object.entries(payload)) {
    const cur = currentValue(s, field);
    const nextNorm = typeof next === "string" && field !== "date" ? next.trim() : next;
    if (field === "date" ? cur === next : (cur ?? null) === (nextNorm ?? null)) continue;
    out.push({ field, current: cur, new: nextNorm });
  }
  return out;
}

export async function editOpenPlay(ctx: ToolContext, a: EditOpenPlayInput) {
  requireScope(ctx, "openplay:write");
  const prepare = async () => {
    const { loc, s } = await loadHostedSession(ctx, a.session_id);
    requireActive(s);
    const payload = editPayload(a, s);
    const changes = editChanges(s, payload);
    // Same rule as updateSession: the host isn't an attendee in Kids & juniors sessions.
    const othersJoined = idsOf(s.attendeeIds).length > (audienceOf(s) === "kids" ? 0 : 1);
    const locked = othersJoined ? changes.filter((c) => EDIT_LOCKED_FIELDS.has(c.field)).map((c) => c.field) : [];
    if (locked.length > 0) {
      throw new ToolError("FIELDS_LOCKED",
        `Players have joined, so the time, length, game type, sport, cost and venue can't change (${locked.join(", ")}). You can still edit the title, notes, skill level, courts and time zone.`);
    }
    return { loc, s, payload, changes };
  };

  if (!a.confirm) {
    const { loc, s, changes } = await prepare();
    if (changes.length === 0) return { status: "no_changes", session: sessionSummary(ctx, loc.id, s) };
    const zone = (changes.find((c) => c.field === "timeZone")?.new as string | undefined) ?? s.timeZone;
    const shown = changes.map((c) => c.field === "date"
      ? { field: "start", current: when(toDate(c.current), s.timeZone), new: when(toDate(c.new), zone) }
      : c);
    const courtsChange = changes.find((c) => c.field === "courts" || c.field === "gameType");
    const capacity = courtsChange
      ? {
        current: sessionCapacity(s),
        new: capacityFor(
          (changes.find((c) => c.field === "gameType")?.new as string | undefined) ?? (s.gameType ?? s.gameTypeRaw),
          (changes.find((c) => c.field === "courts")?.new as number | undefined) ?? (sessionCourts(s) ?? 1)),
      }
      : undefined;
    return {
      status: "preview",
      action: "edit",
      session: sessionSummary(ctx, loc.id, s),
      changes: shown,
      ...(capacity ? { capacity, capacityNote: "More spots promote waitlisted players who fit (they are notified). Fewer spots than players already joined is rejected." } : {}),
      nextStep: "Show the user each change (current -> new). Only after they agree, call again with the same fields and confirm: true.",
    };
  }

  return withIdempotency(ctx, "edit_open_play", a.idempotency_key, async () => {
    const { loc, payload, changes } = await prepare();
    if (changes.length === 0) {
      const s = (await loc.ref.get()).data() ?? {};
      return { status: "no_changes", session: sessionSummary(ctx, loc.id, s) };
    }
    const r = await runCallable<{ sessionId: string; promotedPlayerIds?: string[] }>("updateSession", ctx.uid, { sessionId: loc.id, ...payload });
    const after = (await loc.ref.get()).data() ?? {};
    return {
      status: "updated",
      changedFields: changes.map((c) => (c.field === "date" ? "start" : c.field)),
      promotedFromWaitlist: r.promotedPlayerIds?.length ?? 0,
      session: sessionSummary(ctx, loc.id, after),
    };
  });
}
