import { Firestore } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";

/*
 * Sport packs for "We played today" (family-design.md §7). One doc,
 * `config/familySports`, public read, written only by
 * scripts/seedFamilySports.ts. Every app bundles a copy of
 * DEFAULT_FAMILY_SPORTS for when the doc is missing or malformed, and the
 * server falls back to it the same way.
 *
 * Closed sets (apps and server skip anything else, so a new kind needs an
 * app update but never breaks an old app):
 *   metric types:   count, ratio, duration, yesno
 *   milestone kinds: metric, streakWeeks, sessions, matches, wins
 * Ids are never reused or renamed; packVersion goes up on any change.
 */

export const FAMILY_SPORTS_DOC = "familySports";
export const FAMILY_SPORTS_SCHEMA = 1;

export const METRIC_TYPES = ["count", "ratio", "duration", "yesno"] as const;
export type MetricType = (typeof METRIC_TYPES)[number];
export const MILESTONE_KINDS = ["metric", "streakWeeks", "sessions", "matches", "wins"] as const;
export type MilestoneKind = (typeof MILESTONE_KINDS)[number];

export interface MetricDef {
  id: string;
  type: MetricType;
  label: string;
  unit?: string;
  /** "higher" (default) or "lower" is better. */
  better?: "higher" | "lower";
  min?: number;
  max?: number;
  presets?: number[];
  attemptsPresets?: number[];
  help?: string;
}

export interface MilestoneDef {
  id: string;
  title: string;
  icon: string;
  rule: { kind: MilestoneKind; gte: number; metric?: string };
}

export interface SportPack {
  packVersion: number;
  /** The metric shown on the quick log and the pinned card; null = one-tap only. */
  headline: string | null;
  metrics: MetricDef[];
  milestones: MilestoneDef[];
  goalTargets?: Record<string, number[]>;
  juniorAgeGroups?: string[];
}

export interface FamilySportsConfig {
  schemaVersion: number;
  generic: SportPack;
  sports: Record<string, SportPack>;
}

const MINUTES: MetricDef = { id: "minutes", type: "duration", label: "Minutes played", unit: "min", min: 1, max: 600, presets: [30, 60, 90] };

export const DEFAULT_FAMILY_SPORTS: FamilySportsConfig = {
  schemaVersion: FAMILY_SPORTS_SCHEMA,
  generic: {
    packVersion: 1,
    headline: null,
    metrics: [MINUTES],
    milestones: [
      { id: "first_play", title: "First game!", icon: "star.fill", rule: { kind: "sessions", gte: 1 } },
      { id: "sessions_5", title: "5 times on court", icon: "5.circle.fill", rule: { kind: "sessions", gte: 5 } },
      { id: "sessions_10", title: "10 times on court", icon: "10.circle.fill", rule: { kind: "sessions", gte: 10 } },
      { id: "weeks_3", title: "3 weeks in a row", icon: "flame.fill", rule: { kind: "streakWeeks", gte: 3 } },
      { id: "weeks_5", title: "5 weeks in a row", icon: "flame.fill", rule: { kind: "streakWeeks", gte: 5 } },
      { id: "first_match", title: "First match", icon: "trophy", rule: { kind: "matches", gte: 1 } },
      { id: "first_win", title: "First win!", icon: "trophy.fill", rule: { kind: "wins", gte: 1 } },
    ],
  },
  sports: {
    badminton: {
      packVersion: 1,
      headline: "rally_longest",
      metrics: [
        {
          id: "rally_longest", type: "count", label: "Longest rally", unit: "shots", better: "higher", min: 0, max: 500,
          presets: [5, 10, 20], help: "Count shots back and forth without the shuttle touching the floor.",
        },
        {
          id: "serve_short", type: "ratio", label: "Short serves in", unit: "serves", min: 0, max: 100,
          attemptsPresets: [10, 20], help: "Serve low and short. Count how many land in.",
        },
        MINUTES,
      ],
      milestones: [
        { id: "rally_10", title: "Rally of 10!", icon: "sparkles", rule: { kind: "metric", metric: "rally_longest", gte: 10 } },
        { id: "rally_25", title: "Rally of 25!", icon: "sparkles", rule: { kind: "metric", metric: "rally_longest", gte: 25 } },
        { id: "rally_50", title: "Rally of 50!", icon: "sparkles", rule: { kind: "metric", metric: "rally_longest", gte: 50 } },
      ],
      goalTargets: { rally_longest: [10, 20, 50] },
      juniorAgeGroups: ["u13", "u15", "u17", "u19"],
    },
    pickleball: {
      packVersion: 1,
      headline: "dink_rally",
      metrics: [
        {
          id: "dink_rally", type: "count", label: "Dink rally", unit: "dinks", better: "higher", min: 0, max: 500,
          presets: [5, 10, 20], help: "Soft shots into the kitchen, back and forth, without a miss.",
        },
        {
          id: "serve_in", type: "ratio", label: "Serves in", unit: "serves", min: 0, max: 100,
          attemptsPresets: [10], help: "Count how many serves land in the right box.",
        },
        MINUTES,
      ],
      milestones: [
        { id: "dink_15", title: "15-dink rally!", icon: "sparkles", rule: { kind: "metric", metric: "dink_rally", gte: 15 } },
        { id: "dink_30", title: "30-dink rally!", icon: "sparkles", rule: { kind: "metric", metric: "dink_rally", gte: 30 } },
      ],
      goalTargets: { dink_rally: [10, 15, 30] },
      juniorAgeGroups: ["u12", "u14", "u16", "u18"],
    },
    tennis: {
      packVersion: 1,
      headline: "rally_longest",
      metrics: [
        {
          id: "rally_longest", type: "count", label: "Longest rally", unit: "shots", better: "higher", min: 0, max: 500,
          presets: [4, 8, 12], help: "Count shots back and forth over the net without a miss.",
        },
        {
          id: "first_serve_in", type: "ratio", label: "First serves in", unit: "serves", min: 0, max: 100,
          attemptsPresets: [10], help: "Count how many first serves land in.",
        },
        MINUTES,
      ],
      milestones: [
        { id: "rally_8", title: "Rally of 8!", icon: "sparkles", rule: { kind: "metric", metric: "rally_longest", gte: 8 } },
        { id: "rally_20", title: "Rally of 20!", icon: "sparkles", rule: { kind: "metric", metric: "rally_longest", gte: 20 } },
      ],
      goalTargets: { rally_longest: [6, 10, 20] },
      juniorAgeGroups: ["u12", "u14", "u16", "u18"],
    },
  },
};

function isPack(p: unknown): p is SportPack {
  if (!p || typeof p !== "object") return false;
  const x = p as SportPack;
  return typeof x.packVersion === "number" && Array.isArray(x.metrics) && Array.isArray(x.milestones) &&
    (x.headline === null || typeof x.headline === "string");
}

/** Known-type metrics and known-kind milestones only (forward compatible). */
function cleanPack(p: SportPack): SportPack {
  return {
    ...p,
    metrics: p.metrics.filter((m) => m && typeof m.id === "string" && (METRIC_TYPES as readonly string[]).includes(m.type)),
    milestones: p.milestones.filter((m) => m && typeof m.id === "string" && m.rule &&
      (MILESTONE_KINDS as readonly string[]).includes(m.rule.kind) && typeof m.rule.gte === "number"),
  };
}

/** Parses the stored doc; null when it isn't a usable config. */
export function parseFamilySports(data: unknown): FamilySportsConfig | null {
  if (!data || typeof data !== "object") return null;
  const d = data as FamilySportsConfig;
  if (d.schemaVersion !== FAMILY_SPORTS_SCHEMA || !isPack(d.generic) || !d.sports || typeof d.sports !== "object") return null;
  const sports: Record<string, SportPack> = {};
  for (const [id, pack] of Object.entries(d.sports)) if (isPack(pack)) sports[id] = cleanPack(pack);
  return { schemaVersion: d.schemaVersion, generic: cleanPack(d.generic), sports };
}

/** `config/familySports`, or the bundled default when missing or malformed. */
export async function loadFamilySports(db: Firestore): Promise<FamilySportsConfig> {
  try {
    const snap = await db.collection("config").doc(FAMILY_SPORTS_DOC).get();
    if (snap.exists) {
      const parsed = parseFamilySports(snap.data());
      if (parsed) return parsed;
      logger.warn("config/familySports is malformed; using the bundled default");
    }
  } catch (err) {
    logger.warn("config/familySports read failed; using the bundled default", err);
  }
  return DEFAULT_FAMILY_SPORTS;
}

/**
 * The pack for `sport`: its own pack with the generic milestones merged in
 * (own ids win), or the generic pack. Metrics are the sport's own, plus
 * generic ones it doesn't define.
 */
export function packFor(cfg: FamilySportsConfig, sport: string): SportPack {
  const own = cfg.sports[sport];
  if (!own) return cfg.generic;
  const ids = new Set(own.milestones.map((m) => m.id));
  const metricIds = new Set(own.metrics.map((m) => m.id));
  return {
    ...own,
    metrics: [...own.metrics, ...cfg.generic.metrics.filter((m) => !metricIds.has(m.id))],
    milestones: [...own.milestones, ...cfg.generic.milestones.filter((m) => !ids.has(m.id))],
  };
}
