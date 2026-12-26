import { onCall } from "firebase-functions/v2/https";
import { DocumentData, FieldValue, Firestore, Timestamp, getFirestore } from "firebase-admin/firestore";
import { fail } from "./errors";
import { CALLABLE_OPTS, dataOf, optionalString, requireString, requireUid } from "./shared";
import { CATALOG_SPORT_IDS } from "../config/sportsCatalog";
import { MetricDef, SportPack, loadFamilySports, packFor } from "../config/familySports";
import { countRate } from "../services/privateSessions";
import { actingPlayer, requireFamilyEnabled } from "../services/family";
import {
  ACTIVITY_LOGS, FAMILY_PROGRESS, LogEntry, MINUTES_METRIC, ProgressChange, beats, dayMs, localToday, logId, progressId,
  recomputeProgress, scoreOf, validTimeZone,
} from "../services/familyProgress";

/*
 * "We played today" callables (family-design.md §10). For the caller
 * (Me) or kids they manage; see services/familyProgress.ts.
 *
 *   logActivity({ forPlayerIds[] (1-7; own id = Me), sport, playedOn "YYYY-MM-DD",
 *     timeZone, entries?: [{ metricId, value, attempts? }], minutes?, note? })
 *     -> { results: [{ playerId, logId, sessions, streakWeeks, newBests[], newMilestones[], goalReached }] }
 *     Same person + sport + day merges into one log (best value per metric wins).
 *   editActivity({ logId, entries?, minutes? (0 clears), note? ("" clears) }) -> same result shape, one row
 *   deleteActivity({ logId }) -> { deleted: true, streakWeeks, sessions }
 *   setGoal({ playerId, sport, metricId, target | null }) -> { goal | null }
 */

const DAY_MS = 24 * 3600_000;
export const MAX_PEOPLE_PER_LOG = 7;
export const BACKDATE_DAYS = 14;
export const LOGS_PER_DAY = 60;
export const NOTE_MAX = 140;
export const MAX_MINUTES = 600;
export const GOAL_MAX = 999;

function readSport(raw: unknown): string {
  if (typeof raw !== "string" || !(CATALOG_SPORT_IDS as readonly string[]).includes(raw)) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Unknown sport.");
  }
  return raw;
}

/** YYYY-MM-DD within the last BACKDATE_DAYS days (in timeZone) and not in the future. */
export function checkPlayedOn(raw: unknown, timeZone: string, now = new Date()): string {
  if (typeof raw !== "string" || Number.isNaN(dayMs(raw))) {
    fail("invalid-argument", "INVALID_ARGUMENT", "playedOn must be a date like 2026-12-26.");
  }
  const today = dayMs(localToday(timeZone, now));
  const day = dayMs(raw);
  if (day > today) fail("invalid-argument", "INVALID_ARGUMENT", "That day hasn't happened yet.");
  if (today - day > BACKDATE_DAYS * DAY_MS) {
    fail("invalid-argument", "INVALID_ARGUMENT", `You can log up to ${BACKDATE_DAYS} days back.`);
  }
  return raw;
}

function readMinutes(raw: unknown, allowZero: boolean): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < (allowZero ? 0 : 1) || raw > MAX_MINUTES) {
    fail("invalid-argument", "VALUE_OUT_OF_RANGE", `Minutes must be 1 to ${MAX_MINUTES}.`);
  }
  return raw;
}

/** Validates entries against the pack (closed metric types, ranges). */
export function readEntries(raw: unknown, pack: SportPack): LogEntry[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 10) fail("invalid-argument", "INVALID_ARGUMENT", "entries must be a list.");
  const seen = new Set<string>();
  const out: LogEntry[] = [];
  for (const e of raw as unknown[]) {
    const x = (e ?? {}) as Record<string, unknown>;
    const metric = pack.metrics.find((m) => m.id === x.metricId && m.id !== MINUTES_METRIC);
    if (!metric) fail("invalid-argument", "UNKNOWN_METRIC", "That measure isn't available for this sport.");
    if (seen.has(metric.id)) fail("invalid-argument", "INVALID_ARGUMENT", "Each measure once per log.");
    seen.add(metric.id);
    const value = x.value;
    const min = metric.min ?? 0;
    const max = metric.max ?? 999;
    const intIn = (v: unknown, lo: number, hi: number) => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
    if (metric.type === "yesno") {
      if (value !== 0 && value !== 1) fail("invalid-argument", "VALUE_OUT_OF_RANGE", `${metric.label}: yes or no.`);
      out.push({ metricId: metric.id, value });
    } else if (metric.type === "ratio") {
      const attempts = x.attempts;
      if (!intIn(attempts, 1, max)) fail("invalid-argument", "VALUE_OUT_OF_RANGE", `${metric.label}: attempts must be 1 to ${max}.`);
      if (!intIn(value, 0, attempts as number)) {
        fail("invalid-argument", "VALUE_OUT_OF_RANGE", `${metric.label}: can't be more than the attempts.`);
      }
      out.push({ metricId: metric.id, ...(metric.unit ? { unit: metric.unit } : {}), value: value as number, attempts: attempts as number });
    } else {
      if (!intIn(value, min, max)) fail("invalid-argument", "VALUE_OUT_OF_RANGE", `${metric.label} must be ${min} to ${max}.`);
      out.push({ metricId: metric.id, ...(metric.unit ? { unit: metric.unit } : {}), value: value as number });
    }
  }
  return out;
}

/** Merges a new day's entries into the stored ones: best value per metric wins. */
export function mergeEntries(old: LogEntry[], add: LogEntry[], pack: SportPack): LogEntry[] {
  const byId = new Map(old.map((e) => [e.metricId, e]));
  for (const e of add) {
    const metric = pack.metrics.find((m) => m.id === e.metricId) as MetricDef;
    const cur = byId.get(e.metricId);
    if (!cur || beats(metric, e, cur)) byId.set(e.metricId, e);
  }
  return [...byId.values()];
}

function resultRow(playerId: string, id: string, c: ProgressChange) {
  return {
    playerId,
    logId: id,
    sessions: c.progress.sessions,
    streakWeeks: c.progress.streakWeeks,
    newBests: c.newBests,
    newMilestones: c.newMilestones,
    goalReached: c.goalReached,
  };
}

async function ownLog(db: Firestore, uid: string, id: string): Promise<{ ref: FirebaseFirestore.DocumentReference; data: DocumentData }> {
  const ref = db.collection(ACTIVITY_LOGS).doc(id);
  const snap = await ref.get();
  if (!snap.exists || snap.get("ownerUid") !== uid) fail("not-found", "NOT_FOUND", "That log doesn't exist.");
  return { ref, data: snap.data() as DocumentData };
}

export const logActivity = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const db = getFirestore();
  await requireFamilyEnabled(db, uid);
  const ids = d.forPlayerIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_PEOPLE_PER_LOG || ids.some((x) => typeof x !== "string" || !x)) {
    fail("invalid-argument", "INVALID_ARGUMENT", `Pick 1 to ${MAX_PEOPLE_PER_LOG} people.`);
  }
  const sport = readSport(d.sport);
  if (!validTimeZone(d.timeZone)) fail("invalid-argument", "INVALID_ARGUMENT", "Missing or unknown timeZone.");
  const timeZone = d.timeZone as string;
  const playedOn = checkPlayedOn(d.playedOn, timeZone);
  const pack = packFor(await loadFamilySports(db), sport);
  const entries = readEntries(d.entries, pack);
  const minutes = readMinutes(d.minutes, false);
  const note = optionalString(d, "note", NOTE_MAX)?.trim() || undefined;

  // Resolve everyone first so one bad id fails the whole call before any write.
  const people = [];
  const seen = new Set<string>();
  for (const raw of ids as string[]) {
    const p = await actingPlayer(db, uid, raw);
    if (seen.has(p.player.id)) continue;
    seen.add(p.player.id);
    people.push(p.player.id);
  }
  await countRate(db, uid, "logActivity", LOGS_PER_DAY, DAY_MS, "That's a lot of logging for one day. Try again tomorrow.");

  const results = [];
  for (const playerId of people) {
    const id = logId(playerId, sport, playedOn);
    const ref = db.collection(ACTIVITY_LOGS).doc(id);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const now = Timestamp.now();
      if (snap.exists) {
        const old = snap.data() as DocumentData;
        const update: DocumentData = {
          entries: mergeEntries(Array.isArray(old.entries) ? old.entries : [], entries, pack),
          packVersion: pack.packVersion,
          timeZone,
          updatedAt: now,
        };
        // Max, not sum: a retried call must not double the minutes.
        if (minutes !== undefined) update.minutes = Math.max(minutes, typeof old.minutes === "number" ? old.minutes : 0);
        if (note) update.note = note;
        tx.update(ref, update);
      } else {
        const doc: DocumentData = {
          playerId, ownerUid: uid, sport, packVersion: pack.packVersion, playedOn, timeZone, entries,
          source: entries.length || minutes ? "detail" : "quick", createdAt: now, updatedAt: now,
        };
        if (minutes !== undefined) doc.minutes = minutes;
        if (note) doc.note = note;
        tx.create(ref, doc);
      }
    });
    const change = await recomputeProgress(db, playerId, sport, uid, pack, timeZone);
    results.push(resultRow(playerId, id, change));
  }
  return { results };
});

export const editActivity = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const db = getFirestore();
  await requireFamilyEnabled(db, uid);
  const log = await ownLog(db, uid, requireString(d, "logId", 200));
  const sport = String(log.data.sport);
  const pack = packFor(await loadFamilySports(db), sport);
  const update: DocumentData = { updatedAt: Timestamp.now(), packVersion: pack.packVersion };
  if (d.entries !== undefined) update.entries = readEntries(d.entries, pack);
  if (d.minutes !== undefined) {
    const m = readMinutes(d.minutes, true);
    update.minutes = m ? m : FieldValue.delete();
  }
  if (d.note !== undefined) {
    const n = optionalString(d, "note", NOTE_MAX)?.trim();
    update.note = n ? n : FieldValue.delete();
  }
  if (Object.keys(update).length === 2) fail("invalid-argument", "INVALID_ARGUMENT", "Nothing to change.");
  await log.ref.update(update);
  const playerId = String(log.data.playerId);
  const change = await recomputeProgress(db, playerId, sport, uid, pack, log.data.timeZone);
  return { results: [resultRow(playerId, log.ref.id, change)] };
});

export const deleteActivity = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const db = getFirestore();
  // No flag check: people can always delete what they logged.
  const log = await ownLog(db, uid, requireString(d, "logId", 200));
  await log.ref.delete();
  const sport = String(log.data.sport);
  const pack = packFor(await loadFamilySports(db), sport);
  const change = await recomputeProgress(db, String(log.data.playerId), sport, uid, pack, log.data.timeZone);
  return { deleted: true, sessions: change.progress.sessions, streakWeeks: change.progress.streakWeeks };
});

export const setGoal = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const db = getFirestore();
  await requireFamilyEnabled(db, uid);
  const acting = await actingPlayer(db, uid, requireString(d, "playerId", 64));
  const playerId = acting.player.id;
  const sport = readSport(d.sport);
  const pack = packFor(await loadFamilySports(db), sport);
  const ref = db.collection(FAMILY_PROGRESS).doc(progressId(playerId, sport));

  if (d.target === null) {
    const snap = await ref.get();
    if (snap.exists) await ref.update({ goal: null, updatedAt: Timestamp.now() });
    return { goal: null };
  }
  const metricId = requireString(d, "metricId", 64);
  const metric = pack.metrics.find((m) => m.id === metricId);
  if (!metric || metric.type === "yesno") fail("invalid-argument", "UNKNOWN_METRIC", "You can't set a goal for that.");
  const target = d.target;
  const hi = metric.type === "ratio" ? 100 : Math.min(metric.max ?? GOAL_MAX, GOAL_MAX);
  if (typeof target !== "number" || !Number.isInteger(target) || target < 1 || target > hi) {
    fail("invalid-argument", "VALUE_OUT_OF_RANGE", `Pick a goal from 1 to ${hi}.`);
  }
  const snap = await ref.get();
  const best = snap.exists ? snap.get(`personalBests.${metricId}`) : undefined;
  if (best && scoreOf(metric, best) >= target) {
    fail("invalid-argument", "VALUE_OUT_OF_RANGE", `Pick a goal above the best so far (${scoreOf(metric, best)}).`);
  }
  const goal = { metricId, target, setAt: Timestamp.now(), reachedAt: null };
  if (snap.exists) {
    await ref.update({ goal, updatedAt: Timestamp.now() });
  } else {
    await ref.set({
      ownerUid: uid, playerId, sport, sessions: 0, streakWeeks: 0, bestStreakWeeks: 0, lastPlayedOn: null,
      personalBests: {}, weekSummary: {}, milestones: {}, goal, matches: 0, wins: 0, packVersion: pack.packVersion,
      updatedAt: Timestamp.now(),
    });
  }
  return { goal: { metricId, target, setAt: goal.setAt.toMillis() } };
});
