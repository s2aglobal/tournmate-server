import { DocumentData, Firestore, Timestamp } from "firebase-admin/firestore";
import { MetricDef, SportPack } from "../config/familySports";

/*
 * "We played today" (family-design.md §8.2, §8.3, §8.6).
 *
 *   activityLogs/{playerId}_{sport}_{playedOn}   one doc per person, sport and
 *     local day: playerId, ownerUid, sport, packVersion, playedOn
 *     (YYYY-MM-DD), timeZone, entries [{ metricId, unit, value, attempts? }],
 *     minutes?, note?, source, createdAt, updatedAt.
 *   familyProgress/{playerId}_{sport}            derived summary, owner read:
 *     ownerUid, playerId, sport, sessions, streakWeeks, bestStreakWeeks,
 *     lastPlayedOn, personalBests, weekSummary, milestones, goal, matches,
 *     wins, packVersion, updatedAt.
 *
 * Progress is always recomputed from the logs (never incremented), so
 * edits, deletes and retries land on the same numbers. Milestones are
 * earned once per id; one whose source stops qualifying is removed
 * silently. `matches` / `wins` are counted from finished tournament
 * matches by services/familyMatches.ts and carried over between log edits.
 */

export const ACTIVITY_LOGS = "activityLogs";
export const FAMILY_PROGRESS = "familyProgress";
export const MINUTES_METRIC = "minutes";

export interface LogEntry {
  metricId: string;
  unit?: string;
  value: number;
  attempts?: number;
}

export interface LogDoc {
  id: string;
  playedOn: string;
  entries: LogEntry[];
  minutes?: number;
}

export interface Best {
  value: number;
  attempts?: number;
  logId: string;
  playedOn: string;
}

export interface Milestone {
  at: Timestamp;
  sourceKind: "log" | "match";
  sourceId: string | null;
}

export interface Goal {
  metricId: string;
  target: number;
  setAt: Timestamp;
  reachedAt?: Timestamp | null;
}

export interface Progress {
  sessions: number;
  streakWeeks: number;
  bestStreakWeeks: number;
  lastPlayedOn: string | null;
  personalBests: Record<string, Best>;
  weekSummary: Record<string, { from: number; to: number }>;
  milestones: Record<string, Milestone>;
  goal: Goal | null;
  matches: number;
  wins: number;
  packVersion: number;
}

export interface ProgressChange {
  progress: Progress;
  newBests: string[];
  newMilestones: string[];
  goalReached: boolean;
}

export const progressId = (playerId: string, sport: string) => `${playerId}_${sport}`;
export const logId = (playerId: string, sport: string, playedOn: string) => `${playerId}_${sport}_${playedOn}`;

const DAY_MS = 24 * 3600_000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Epoch ms of a YYYY-MM-DD at UTC midnight, or NaN. */
export function dayMs(date: string): number {
  const m = DATE_RE.exec(date);
  if (!m) return NaN;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const d = new Date(ms);
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? ms : NaN;
}

/** The Monday (YYYY-MM-DD) of the ISO week holding `date`. */
export function weekOf(date: string): string {
  const ms = dayMs(date);
  const dow = (new Date(ms).getUTCDay() + 6) % 7; // Monday = 0
  return new Date(ms - dow * DAY_MS).toISOString().slice(0, 10);
}

/** Today's date (YYYY-MM-DD) in `timeZone` (UTC if invalid). */
export function localToday(timeZone: string | undefined, now = new Date()): string {
  const fmt = (tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  try {
    return fmt(timeZone || "UTC");
  } catch {
    return fmt("UTC");
  }
}

export function validTimeZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || !tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Current run of consecutive weeks (alive if it ends this week or last week) and the longest run. */
export function streaks(dates: string[], today: string): { current: number; best: number } {
  const weeks = [...new Set(dates.map(weekOf))].map(dayMs).sort((a, b) => a - b);
  let best = 0;
  let run = 0;
  for (let i = 0; i < weeks.length; i++) {
    run = i > 0 && weeks[i] - weeks[i - 1] === 7 * DAY_MS ? run + 1 : 1;
    best = Math.max(best, run);
  }
  const thisWeek = dayMs(weekOf(today));
  const last = weeks[weeks.length - 1];
  const alive = last !== undefined && (last === thisWeek || last === thisWeek - 7 * DAY_MS);
  return { current: alive ? run : 0, best };
}

/** The value a log has for `metric` (minutes live on the log, not in entries). */
function valueOf(log: LogDoc, metric: MetricDef): { value: number; attempts?: number } | null {
  if (metric.id === MINUTES_METRIC && metric.type === "duration") {
    return typeof log.minutes === "number" && log.minutes > 0 ? { value: log.minutes } : null;
  }
  const e = log.entries.find((x) => x.metricId === metric.id);
  return e ? { value: e.value, attempts: e.attempts } : null;
}

/** True when `a` beats `b` for `metric`. */
export function beats(metric: MetricDef, a: { value: number; attempts?: number }, b: { value: number; attempts?: number }): boolean {
  if (metric.type === "ratio") {
    const ra = a.attempts ? a.value / a.attempts : 0;
    const rb = b.attempts ? b.value / b.attempts : 0;
    if (ra !== rb) return ra > rb;
    return (a.attempts ?? 0) > (b.attempts ?? 0);
  }
  return metric.better === "lower" ? a.value < b.value : a.value > b.value;
}

/** Comparable number for goals and metric milestones (ratio = percent). */
export function scoreOf(metric: MetricDef, v: { value: number; attempts?: number }): number {
  if (metric.type === "ratio") return v.attempts ? Math.round((v.value / v.attempts) * 100) : 0;
  return v.value;
}

function bestIn(logs: LogDoc[], metric: MetricDef): Best | null {
  let best: Best | null = null;
  for (const log of logs) {
    const v = valueOf(log, metric);
    if (!v) continue;
    if (!best || beats(metric, v, best)) best = { ...v, logId: log.id, playedOn: log.playedOn };
  }
  if (best && best.attempts === undefined) delete best.attempts;
  return best;
}

/** First log (in date order) at which `qualifies(logsSoFar)` turns true. */
function firstSource(sorted: LogDoc[], qualifies: (soFar: LogDoc[]) => boolean): string | null {
  for (let i = 0; i < sorted.length; i++) if (qualifies(sorted.slice(0, i + 1))) return sorted[i].id;
  return null;
}

/**
 * Recomputes progress for one person and sport from all their logs.
 * `prev` supplies goal, milestone dates and match counts. Pure.
 */
export function computeProgress(
  logs: LogDoc[], pack: SportPack, today: string, prev: Partial<Progress> | null, now: Timestamp,
): ProgressChange {
  const sorted = [...logs].sort((a, b) => a.playedOn.localeCompare(b.playedOn) || a.id.localeCompare(b.id));
  const { current, best } = streaks(sorted.map((l) => l.playedOn), today);
  const matches = prev?.matches ?? 0;
  const wins = prev?.wins ?? 0;

  const personalBests: Record<string, Best> = {};
  const weekSummary: Record<string, { from: number; to: number }> = {};
  const thisWeek = weekOf(today);
  for (const metric of pack.metrics) {
    const b = bestIn(sorted, metric);
    if (!b) continue;
    personalBests[metric.id] = b;
    const before = bestIn(sorted.filter((l) => weekOf(l.playedOn) < thisWeek), metric);
    const during = bestIn(sorted.filter((l) => weekOf(l.playedOn) === thisWeek), metric);
    if (before && during && beats(metric, during, before)) {
      weekSummary[metric.id] = { from: scoreOf(metric, before), to: scoreOf(metric, during) };
    }
  }
  const newBests = Object.keys(personalBests).filter((id) => {
    const old = prev?.personalBests?.[id];
    const metric = pack.metrics.find((m) => m.id === id)!;
    return !old || beats(metric, personalBests[id], old);
  });

  const milestones: Record<string, Milestone> = {};
  const newMilestones: string[] = [];
  for (const m of pack.milestones) {
    let source: { kind: "log" | "match"; id: string | null } | null = null;
    const r = m.rule;
    if (r.kind === "sessions" && sorted.length >= r.gte) source = { kind: "log", id: sorted[r.gte - 1].id };
    if (r.kind === "streakWeeks" && best >= r.gte) {
      source = { kind: "log", id: firstSource(sorted, (s) => streaks(s.map((l) => l.playedOn), today).best >= r.gte) };
    }
    if (r.kind === "metric" && r.metric) {
      const metric = pack.metrics.find((x) => x.id === r.metric);
      if (metric) {
        const id = firstSource(sorted, (s) => {
          const v = valueOf(s[s.length - 1], metric);
          return !!v && scoreOf(metric, v) >= r.gte;
        });
        if (id) source = { kind: "log", id };
      }
    }
    if (r.kind === "matches" && matches >= r.gte) source = { kind: "match", id: null };
    if (r.kind === "wins" && wins >= r.gte) source = { kind: "match", id: null };
    if (!source) continue;
    const old = prev?.milestones?.[m.id];
    milestones[m.id] = { at: old?.at ?? now, sourceKind: source.kind, sourceId: source.id };
    if (!old) newMilestones.push(m.id);
  }

  let goal: Goal | null = prev?.goal ?? null;
  let goalReached = false;
  if (goal) {
    const metric = pack.metrics.find((x) => x.id === goal!.metricId);
    const b = metric ? personalBests[metric.id] : undefined;
    const reached = !!metric && !!b && scoreOf(metric, b) >= goal.target;
    if (reached && !goal.reachedAt) {
      goal = { ...goal, reachedAt: now };
      goalReached = true;
    } else if (!reached && goal.reachedAt) {
      goal = { ...goal, reachedAt: null };
    }
  }

  return {
    progress: {
      sessions: sorted.length,
      streakWeeks: current,
      bestStreakWeeks: best,
      lastPlayedOn: sorted.length ? sorted[sorted.length - 1].playedOn : null,
      personalBests,
      weekSummary,
      milestones,
      goal,
      matches,
      wins,
      packVersion: pack.packVersion,
    },
    newBests,
    newMilestones,
    goalReached,
  };
}

/** A stored log as `computeProgress` reads it. */
export function toLog(id: string, d: DocumentData): LogDoc {
  return {
    id,
    playedOn: String(d.playedOn),
    entries: Array.isArray(d.entries) ? d.entries as LogEntry[] : [],
    minutes: typeof d.minutes === "number" ? d.minutes : undefined,
  };
}

/**
 * Reads every log for `playerId` + `sport` (with `matchStats`, fresh
 * match counts replace the stored ones), recomputes and writes
 * `familyProgress/{playerId}_{sport}` in one transaction. Deletes the
 * progress doc when no logs and no goal remain.
 */
export async function recomputeProgress(
  db: Firestore, playerId: string, sport: string, ownerUid: string, pack: SportPack, timeZone: string | undefined,
  matchStats?: { matches: number; wins: number },
): Promise<ProgressChange> {
  const ref = db.collection(FAMILY_PROGRESS).doc(progressId(playerId, sport));
  return await db.runTransaction(async (tx) => {
    const logsSnap = await tx.get(db.collection(ACTIVITY_LOGS).where("playerId", "==", playerId).where("sport", "==", sport));
    const prevSnap = await tx.get(ref);
    const stored = prevSnap.exists ? prevSnap.data() as Partial<Progress> : null;
    const prev = matchStats ? { ...(stored ?? {}), ...matchStats } : stored;
    const logs = logsSnap.docs.map((d) => toLog(d.id, d.data()));
    const change = computeProgress(logs, pack, localToday(timeZone), prev, Timestamp.now());
    if (logs.length === 0 && !change.progress.goal && !change.progress.matches) {
      if (prevSnap.exists) tx.delete(ref);
    } else {
      tx.set(ref, { ...change.progress, ownerUid, playerId, sport, updatedAt: Timestamp.now() });
    }
    return change;
  });
}

/** Deletes every log and progress doc for `playerId` (kid removal). */
export async function deleteProgressFor(db: Firestore, field: "playerId" | "ownerUid", value: string): Promise<number> {
  let n = 0;
  for (const collection of [ACTIVITY_LOGS, FAMILY_PROGRESS]) {
    for (;;) {
      const snap = await db.collection(collection).where(field, "==", value).limit(400).get();
      if (snap.empty) break;
      const batch = db.batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      n += snap.size;
    }
  }
  return n;
}
