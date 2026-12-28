import { DocumentData, Timestamp } from "firebase-admin/firestore";
import { FEEDBACK_TAGS } from "../../callables/feedback";
import { playerById, playerForUid, sameId } from "../../services/identity";
import { isJunior } from "../../services/family";
import { resolveEloRatings, DEFAULT_ELO } from "../../services/elo";
import { reviewerDisplayName } from "../../services/ratings";
import { parseSportType, SportType } from "../../types";
import { DRAFTS } from "../collections";
import { PRIVATE_SESSIONS } from "../../services/openPlay";
import { sessionSummary } from "./openPlay";
import { liveSports, tournamentSummary } from "./tournaments";
import {
  ToolContext, ToolError, appLink, distanceKm, idsOf, num, requireScope, runCallable, toDate, ugc, when, withIdempotency,
} from "./common";

async function me(ctx: ToolContext) {
  const p = await playerForUid(ctx.db, ctx.uid);
  if (!p) throw new ToolError("NO_PROFILE", "Finish setting up your TournMate profile in the app first.");
  return p;
}

/** Only public fields of another player. Never email/phone/location/date of birth. */
function publicPlayer(id: string, d: DocumentData | undefined) {
  return { playerId: id, name: reviewerDisplayName(d?.name) ?? "Player" };
}

// ─── get_my_status ──────────────────────────────────────

export async function getMyStatus(ctx: ToolContext) {
  requireScope(ctx, "profile:read");
  const p = await me(ctx);
  const now = Timestamp.now();
  const idVariants = [...new Set([p.id, p.docId, p.id.toLowerCase()])];

  const out: Record<string, unknown> = {
    profile: {
      playerId: p.id,
      name: ugc(p.data.name, 60),
      preferredSport: parseSportType(p.data.preferredSport ?? "badminton"),
      streak: num(p.data.streak) ?? 0,
      sportsmanship: (p.data as DocumentData).sportsmanship ?? null,
    },
  };

  if (ctx.scopes.includes("openplay:read")) {
    const [joined, hosted, waitlisted] = await Promise.all([
      ctx.db.collection("playSessions").where("attendeeIds", "array-contains", p.id).where("date", ">=", now).orderBy("date").limit(20).get(),
      ctx.db.collection("playSessions").where("hostId", "==", ctx.uid).where("date", ">=", now).orderBy("date").limit(10).get(),
      ctx.db.collection("playSessions").where("waitlistIds", "array-contains", p.id).limit(30).get(),
    ]);
    const active = (d: DocumentData) => (d.status ?? "active") === "active";
    const upcoming = (d: DocumentData) => (toDate(d.date)?.getTime() ?? 0) >= Date.now();
    // Private sessions the user belongs to (host, attendee or waitlist). memberUids covers all three,
    // so one single-field query is enough; split in memory. Never includes sessions they're not in.
    const priv = await ctx.db.collection(PRIVATE_SESSIONS).where("memberUids", "array-contains", ctx.uid).limit(50).get();
    const privDocs = priv.docs.filter((d) => active(d.data()) && upcoming(d.data()));
    const byStart = (a: { start: { utc: string | null } }, b: { start: { utc: string | null } }) =>
      String(a.start.utc).localeCompare(String(b.start.utc));
    const waitRow = (d: FirebaseFirestore.QueryDocumentSnapshot) => ({
      ...sessionSummary(ctx, d.id, d.data()),
      waitlistPosition: idsOf(d.get("waitlistIds")).findIndex((x) => sameId(x, p.id)) + 1,
    });
    out.openPlay = {
      joined: [
        ...joined.docs.filter((d) => active(d.data())).map((d) => sessionSummary(ctx, d.id, d.data())),
        ...privDocs.filter((d) => d.get("hostId") !== ctx.uid && idsOf(d.get("attendeeIds")).some((x) => sameId(x, p.id)))
          .map((d) => sessionSummary(ctx, d.id, d.data())),
      ].sort(byStart),
      hosting: [
        ...hosted.docs.filter((d) => active(d.data())).map((d) => sessionSummary(ctx, d.id, d.data())),
        ...privDocs.filter((d) => d.get("hostId") === ctx.uid).map((d) => sessionSummary(ctx, d.id, d.data())),
      ].sort(byStart),
      waitlisted: [
        ...waitlisted.docs.filter((d) => active(d.data()) && upcoming(d.data())).map(waitRow),
        ...privDocs.filter((d) => idsOf(d.get("waitlistIds")).some((x) => sameId(x, p.id))).map(waitRow),
      ].sort(byStart),
    };
  }

  if (ctx.scopes.includes("tournaments:read")) {
    const regs = await ctx.db.collection("registrations").where("memberUids", "array-contains", ctx.uid).limit(50).get();
    const tids = [...new Set(regs.docs.map((r) => r.get("tournamentId")).filter((x): x is string => typeof x === "string"))];
    const tournaments = [];
    for (const tid of tids.slice(0, 30)) {
      const t = await ctx.db.collection("tournaments").doc(tid).get();
      if (!t.exists || (toDate(t.get("date"))?.getTime() ?? 0) < Date.now() - 86_400_000) continue;
      const reg = regs.docs.find((r) => r.get("tournamentId") === tid)!;
      tournaments.push({ ...tournamentSummary(ctx, t.id, t.data()!), registrationId: reg.id });
    }
    tournaments.sort((a, b) => String(a.start.utc).localeCompare(String(b.start.utc)));
    const organizing = await ctx.db.collection("tournaments").where("createdBy", "==", ctx.uid).orderBy("createdAt", "desc").limit(10).get();
    out.tournaments = {
      registered: tournaments,
      organizing: organizing.docs
        .filter((t) => (toDate(t.get("date"))?.getTime() ?? 0) >= Date.now())
        .map((t) => tournamentSummary(ctx, t.id, t.data())),
    };
  }

  const drafts = await ctx.db.collection(DRAFTS).where("uid", "==", ctx.uid).limit(20).get();
  out.unpublishedDrafts = drafts.docs
    .filter((d) => !d.get("publishedId") && (toDate(d.get("expiresAt"))?.getTime() ?? 0) > Date.now())
    .map((d) => ({ draftId: d.id, kind: d.get("kind") }));
  return out;
}

// ─── update_preferred_sport ─────────────────────────────

function sameRatings(a: Record<string, number>, b: Record<string, number>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if (a[k] !== b[k]) return false;
  return true;
}

/**
 * Ratings to write alongside a preferredSport change so no rating moves.
 *
 * `resolveEloRatings` reads the legacy `elo` field differently depending on
 * preferredSport (an old client may have stored the preferred sport's rating
 * in it). If the change would make the same doc resolve to different ratings,
 * pin the ratings as they resolve today: write the full `eloRatings` map and
 * `elo` = badminton — exactly what the Elo engine writes after a match.
 * Returns null when nothing needs pinning (the usual case).
 */
export function ratingsToPin(
  legacyElo: number | undefined, stored: Record<string, unknown> | undefined, from: SportType, to: SportType,
): { eloRatings: Record<string, number>; elo: number } | null {
  const before = resolveEloRatings(legacyElo, stored, from);
  const after = resolveEloRatings(legacyElo, stored, to);
  if (sameRatings(before, after)) return null;
  return { eloRatings: before, elo: before.badminton ?? DEFAULT_ELO };
}

/**
 * Changes the caller's own players/{id}.preferredSport — the same field the
 * apps write directly (firestore.rules allows it in the owner's update list).
 * Two steps: without confirm it only previews; with confirm: true it writes.
 */
export async function updatePreferredSport(ctx: ToolContext, a: { sport: string; confirm?: boolean; idempotency_key?: string }) {
  requireScope(ctx, "profile:write");
  const target = parseSportType(a.sport);
  if (!(await liveSports(ctx.db)).includes(target)) {
    throw new ToolError("SPORT_NOT_AVAILABLE", `${a.sport} isn't available in TournMate yet.`);
  }

  if (!a.confirm) {
    const p = await me(ctx);
    const current = parseSportType(p.data.preferredSport ?? "badminton");
    if (current === target) return { status: "unchanged", preferredSport: current };
    const ratings = resolveEloRatings(p.data.elo, p.data.eloRatings, current);
    return {
      status: "preview",
      current,
      new: target,
      ratingFor: { sport: target, rating: Math.round(ratings[target] ?? DEFAULT_ELO) },
      note: "Skill ratings are kept per sport; changing the preferred sport doesn't change any rating.",
      nextStep: "Tell the user the change (current -> new) and, only after they agree, call again with { sport, confirm: true }.",
    };
  }

  return withIdempotency(ctx, "update_preferred_sport", a.idempotency_key, async () => {
    return ctx.db.runTransaction(async (tx) => {
      const p = await playerForUid(ctx.db, ctx.uid, tx);
      if (!p) throw new ToolError("NO_PROFILE", "Finish setting up your TournMate profile in the app first.");
      const from = parseSportType(p.data.preferredSport ?? "badminton");
      if (from === target) return { status: "unchanged", preferredSport: target };
      const pin = ratingsToPin(p.data.elo, p.data.eloRatings, from, target);
      // Only the caller's own doc (found by firebaseUid); only these fields.
      tx.update(p.ref, pin ? { preferredSport: target, ...pin } : { preferredSport: target });
      return { status: "updated", previous: from, preferredSport: target };
    });
  });
}

// ─── get_my_activity (skill + calories) ─────────────────

const CALORIE_LIMIT = 50;

export async function getMyActivity(ctx: ToolContext, a: { sport?: string; days?: number }) {
  requireScope(ctx, "profile:read");
  const p = await me(ctx);
  const preferred = parseSportType(p.data.preferredSport ?? "badminton");
  const ratings = resolveEloRatings(p.data.elo, p.data.eloRatings, preferred);
  const skill = Object.entries(ratings)
    .filter(([s]) => !a.sport || s === a.sport)
    .map(([sport, elo]) => ({ sport, rating: Math.round(elo), label: skillLabel(elo) }));
  if (a.sport && skill.length === 0) skill.push({ sport: a.sport, rating: DEFAULT_ELO, label: skillLabel(DEFAULT_ELO) });

  // Calories: calorieRecords/{id} is written by the iOS/Android apps (owner-only per
  // firestore.rules, keyed by playerId). The server has never read it, so its field
  // names aren't known here.
  // TODO(tournmate): confirm the calorieRecords schema with the app code (e.g. calories /
  // date / sport / durationMinutes field names) and replace this pass-through with typed
  // totals. Until then only numeric and date fields are returned, unchanged, and nothing
  // is summed or inferred.
  const days = Math.min(Math.max(a.days ?? 30, 1), 365);
  const variants = [...new Set([p.id, p.docId, p.id.toLowerCase()])];
  const snap = await ctx.db.collection("calorieRecords").where("playerId", "in", variants).limit(CALORIE_LIMIT).get();
  const records = snap.docs.map((d) => {
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(d.data())) {
      if (k === "playerId") continue;
      if (typeof v === "number" && Number.isFinite(v)) fields[k] = v;
      else if (v instanceof Timestamp) fields[k] = v.toDate().toISOString();
      else if (k.toLowerCase().includes("sport") && typeof v === "string") fields[k] = ugc(v, 40);
    }
    return { id: d.id, ...fields };
  });
  return {
    skill,
    calories: {
      schemaConfirmed: false,
      note: `Raw calorie records (up to ${CALORIE_LIMIT}); the field names come from the TournMate app and aren't interpreted here. ` +
        `Requested window: last ${days} days (not applied until the date field is confirmed).`,
      records,
    },
  };
}

/** Rough bands on the Elo scale the apps use (default 1200). Labels only, not stored. */
function skillLabel(elo: number): string {
  if (elo < 1100) return "beginner";
  if (elo < 1300) return "intermediate";
  if (elo < 1500) return "advanced";
  return "expert";
}

// ─── find_nearby_courts ─────────────────────────────────

/**
 * TODO(tournmate): TournMate has no courts/venues collection yet, so court
 * availability and booking can't be answered. This returns venues that appear
 * on upcoming open-play sessions and tournaments near the point (name,
 * address, coordinates, what's scheduled there). Replace with a real courts
 * source when one exists.
 */
export async function findNearbyCourts(ctx: ToolContext, a: { latitude: number; longitude: number; radius_km?: number; sport?: string; limit?: number }) {
  requireScope(ctx, "courts:read");
  const radius = Math.min(a.radius_km ?? 25, 200);
  const limit = Math.min(Math.max(a.limit ?? 10, 1), 25);
  const now = Timestamp.now();
  const [sessions, tournaments] = await Promise.all([
    ctx.db.collection("playSessions").where("date", ">=", now).orderBy("date").limit(300).get(),
    ctx.db.collection("tournaments").where("date", ">=", now).orderBy("date").limit(300).get(),
  ]);
  type Venue = { name: string; address: string | null; latitude: number; longitude: number; distanceKm: number;
    sports: Set<SportType>; upcomingOpenPlay: number; upcomingTournaments: number };
  const venues = new Map<string, Venue>();
  const add = (name: unknown, address: unknown, lat: unknown, lng: unknown, sportRaw: unknown, kind: "op" | "t") => {
    const la = num(lat);
    const ln = num(lng);
    const n = ugc(name, 120);
    if (la === null || ln === null || !n) return;
    const sport = parseSportType(sportRaw);
    if (a.sport && sport !== a.sport) return;
    const dist = distanceKm(a.latitude, a.longitude, la, ln);
    if (dist > radius) return;
    const key = `${n.toLowerCase()}|${la.toFixed(3)}|${ln.toFixed(3)}`;
    const v = venues.get(key) ?? { name: n, address: ugc(address, 200), latitude: la, longitude: ln,
      distanceKm: Math.round(dist * 10) / 10, sports: new Set<SportType>(), upcomingOpenPlay: 0, upcomingTournaments: 0 };
    v.sports.add(sport);
    if (kind === "op") v.upcomingOpenPlay++;
    else v.upcomingTournaments++;
    venues.set(key, v);
  };
  for (const s of sessions.docs) {
    const d = s.data();
    if ((d.status ?? "active") === "active") add(d.venue, d.venueAddress, d.venueLatitude, d.venueLongitude, d.sportType, "op");
  }
  for (const t of tournaments.docs) {
    const d = t.data();
    if ((d.statusRaw ?? "scheduled") === "scheduled") add(d.location, d.locationAddress, d.locationLatitude, d.locationLongitude, d.sportType, "t");
  }
  const list = [...venues.values()].sort((x, y) => x.distanceKm - y.distanceKm).slice(0, limit)
    .map((v) => ({ ...v, sports: [...v.sports] }));
  return {
    courts: list,
    source: "venues_from_upcoming_tournmate_events",
    note: "TournMate doesn't track courts or court availability yet; these are venues used by upcoming open play and tournaments.",
  };
}

// ─── Feedback ───────────────────────────────────────────

export async function submitAppFeedback(ctx: ToolContext, a: { sport: string; mood: number; tags?: string[]; text?: string; idempotency_key?: string }) {
  requireScope(ctx, "feedback:write");
  return withIdempotency(ctx, "submit_app_feedback", a.idempotency_key, async () => {
    // Same callable (validation, 5/day limit, team email trigger) the apps use.
    // appPlatform is null for MCP; TODO(tournmate): add an "mcp" platform value if you want to tell them apart.
    await runCallable("submitFeedback", ctx.uid, { sport: a.sport, mood: a.mood, tags: a.tags ?? [], text: a.text ?? "" });
    return { status: "sent" };
  });
}

export const FEEDBACK_TAG_VALUES = FEEDBACK_TAGS;

/** Days back that count as "played together" for player feedback. */
const PLAYED_WITH_DAYS = 90;

/**
 * MCP-only guard (the app's ratePlayer has no such check): an assistant may
 * only rate someone the user actually shared an open-play session or
 * tournament with, so a connected agent can't mass-rate strangers.
 */
async function playedTogether(ctx: ToolContext, myId: string, targetId: string): Promise<boolean> {
  const since = Timestamp.fromMillis(Date.now() - PLAYED_WITH_DAYS * 86_400_000);
  const sessions = await ctx.db.collection("playSessions").where("attendeeIds", "array-contains", myId)
    .where("date", ">=", since).orderBy("date").limit(200).get();
  if (sessions.docs.some((s) => (toDate(s.get("date"))?.getTime() ?? Infinity) <= Date.now()
    && idsOf(s.get("attendeeIds")).some((x) => sameId(x, targetId)))) return true;
  const myRegs = await ctx.db.collection("registrations").where("memberUids", "array-contains", ctx.uid).limit(100).get();
  const tids = [...new Set(myRegs.docs.map((r) => r.get("tournamentId")).filter((x): x is string => typeof x === "string"))];
  for (let i = 0; i < tids.length; i += 30) {
    const regs = await ctx.db.collection("registrations").where("tournamentId", "in", tids.slice(i, i + 30)).get();
    if (regs.docs.some((r) => [r.get("playerId"), r.get("partnerId"), ...idsOf(r.get("rosterIds"))].some((x) => sameId(x, targetId)))) return true;
  }
  return false;
}

export async function listPlayedWith(ctx: ToolContext) {
  requireScope(ctx, "feedback:write");
  const p = await me(ctx);
  const since = Timestamp.fromMillis(Date.now() - PLAYED_WITH_DAYS * 86_400_000);
  const sessions = await ctx.db.collection("playSessions").where("attendeeIds", "array-contains", p.id)
    .where("date", ">=", since).orderBy("date").limit(200).get();
  const seen = new Map<string, { lastPlayed: string | null; where: string | null }>();
  for (const s of [...sessions.docs].reverse()) {
    const start = toDate(s.get("date"));
    if (!start || start.getTime() > Date.now()) continue;
    for (const id of idsOf(s.get("attendeeIds"))) {
      if (sameId(id, p.id) || seen.has(id.toUpperCase())) continue;
      seen.set(id.toUpperCase(), { lastPlayed: when(start, s.get("timeZone")).local, where: ugc(s.get("venue"), 120) });
    }
  }
  const players = [];
  for (const [id, info] of [...seen.entries()].slice(0, 40)) {
    const pl = await playerById(ctx.db, id);
    // Kids can't be rated (ratePlayer refuses them), so they're never offered.
    if (pl && !isJunior(pl.data)) players.push({ ...publicPlayer(pl.id, pl.data), ...info });
  }
  return { players, note: `Open-play partners from the last ${PLAYED_WITH_DAYS} days.` };
}

export async function givePlayerFeedback(ctx: ToolContext, a: {
  player_id: string; stars: number; comment?: string; anonymous?: boolean; tournament_id?: string; idempotency_key?: string;
}) {
  requireScope(ctx, "feedback:write");
  return withIdempotency(ctx, "give_player_feedback", a.idempotency_key, async () => {
    const p = await me(ctx);
    const target = await playerById(ctx.db, a.player_id);
    if (!target) throw new ToolError("NOT_FOUND", "That player doesn't exist.");
    if (sameId(target.id, p.id)) throw new ToolError("SELF_RATING", "You can't rate yourself.");
    if (!(await playedTogether(ctx, p.id, target.id))) {
      throw new ToolError("NOT_PLAYED_TOGETHER", `You can only rate players you've played with in the last ${PLAYED_WITH_DAYS} days.`);
    }
    // Same callable as the apps: 1-5 stars, comment moderation, one review per rater per player, daily limit.
    const r = await runCallable<{ status: "created" | "updated"; ratingId: string }>("ratePlayer", ctx.uid, {
      playerId: target.id, stars: a.stars, comment: a.comment, anonymous: a.anonymous ?? false, tournamentId: a.tournament_id,
    });
    return { status: r.status, ratingId: r.ratingId, player: publicPlayer(target.id, target.data) };
  });
}

// ─── get_app_link ───────────────────────────────────────

export const APP_DESTINATIONS = [
  "home", "open_play", "open_play_session", "host_open_play", "tournaments", "tournament", "host_tournament",
  "profile", "activity", "feedback", "settings",
] as const;
export type AppDestination = typeof APP_DESTINATIONS[number];

/**
 * TODO(tournmate): confirm these paths against the iOS universal-link /
 * Android app-link routing (apple-app-site-association / assetlinks.json).
 * The spec's examples are /app/tournaments/{id} and /app/open-play/{id}.
 */
const PATHS: Record<AppDestination, string> = {
  home: "home",
  open_play: "open-play",
  open_play_session: "open-play/{id}",
  host_open_play: "open-play/new",
  tournaments: "tournaments",
  tournament: "tournaments/{id}",
  host_tournament: "tournaments/new",
  profile: "profile",
  activity: "profile/activity",
  feedback: "feedback",
  settings: "settings",
};

export function getAppLink(ctx: ToolContext, a: { destination: AppDestination; id?: string }) {
  const path = PATHS[a.destination];
  if (!path) throw new ToolError("INVALID_ARGUMENT", "Unknown destination.");
  if (path.includes("{id}")) {
    if (!a.id || !/^[A-Za-z0-9-]{1,64}$/.test(a.id)) throw new ToolError("INVALID_ARGUMENT", "This destination needs an id.");
    return { url: appLink(ctx.cfg, path.replace("{id}", encodeURIComponent(a.id))) };
  }
  return { url: appLink(ctx.cfg, path) };
}
