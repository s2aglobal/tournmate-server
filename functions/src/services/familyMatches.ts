import { DocumentData, Firestore } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { MatchDoc, RegistrationDoc, parseSportType, registrationPlayerIds } from "../types";
import { loadFamilySports, packFor } from "../config/familySports";
import { ACTIVITY_LOGS, FAMILY_PROGRESS, progressId, recomputeProgress } from "./familyProgress";
import { FAMILY_MEMBERS, accountUidFor, familyEnabled, isJunior } from "./family";
import { playerById, sameId } from "./identity";
import { notifyPlayer } from "./notifyPlayer";

/*
 * Match badges (family-design.md §8.3): `familyProgress.matches` / `wins`
 * for kids and for family adults ("Me"), counted from finished tournament
 * matches, never incremented. A corrected or cancelled match recounts, so
 * milestones like "First match" follow the real results.
 *
 * Matches are found through `teamAUids` / `teamBUids` (a junior's side
 * holds the parent's uid), then each side's registration says who played.
 */

type Cache = Map<string, DocumentData | null>;

async function cachedDoc(db: Firestore, collection: string, id: unknown, cache: Cache): Promise<DocumentData | null> {
  if (typeof id !== "string" || !id) return null;
  const key = `${collection}/${id}`;
  if (!cache.has(key)) {
    const snap = await db.collection(collection).doc(id).get();
    cache.set(key, snap.exists ? snap.data()! : null);
  }
  return cache.get(key)!;
}

async function sportOf(db: Firestore, m: MatchDoc, cache: Cache): Promise<string> {
  if (m.sportType) return parseSportType(m.sportType);
  const t = await cachedDoc(db, "tournaments", m.tournamentId, cache);
  return parseSportType(t?.sportType);
}

function onSide(reg: DocumentData | null, playerId: string): boolean {
  return !!reg && registrationPlayerIds(reg as RegistrationDoc).some((id) => sameId(id, playerId));
}

/** Finished matches (and wins) for `playerId` in `sport`. `accountUid` is theirs, or a junior's parent's. */
export async function matchStatsFor(
  db: Firestore, playerId: string, accountUid: string, sport: string, cache: Cache = new Map(),
): Promise<{ matches: number; wins: number }> {
  const [asA, asB] = await Promise.all([
    db.collection("matches").where("teamAUids", "array-contains", accountUid).get(),
    db.collection("matches").where("teamBUids", "array-contains", accountUid).get(),
  ]);
  const seen = new Set<string>();
  let matches = 0;
  let wins = 0;
  for (const doc of [...asA.docs, ...asB.docs]) {
    if (seen.has(doc.id)) continue;
    seen.add(doc.id);
    const m = doc.data() as MatchDoc;
    if (m.statusRaw !== "finished") continue;
    if ((await sportOf(db, m, cache)) !== sport) continue;
    const side = onSide(await cachedDoc(db, "registrations", m.teamAId, cache), playerId) ? m.teamAId
      : onSide(await cachedDoc(db, "registrations", m.teamBId, cache), playerId) ? m.teamBId : null;
    if (!side) continue;
    matches++;
    const decided = !m.resultType || m.resultType === "win";
    if (decided && m.winnerRegistrationId && sameId(m.winnerRegistrationId, side)) wins++;
  }
  return { matches, wins };
}

/** True when a write touches a finished result (finished before or after). */
export function resultChanged(before: MatchDoc | undefined, after: MatchDoc | undefined): boolean {
  const finished = (m?: MatchDoc) => m?.statusRaw === "finished";
  if (!finished(before) && !finished(after)) return false;
  return before?.statusRaw !== after?.statusRaw ||
    before?.winnerRegistrationId !== after?.winnerRegistrationId ||
    before?.resultType !== after?.resultType ||
    before?.teamAId !== after?.teamAId ||
    before?.teamBId !== after?.teamBId;
}

/**
 * Recounts match badges for everyone on the match's sides who is in My
 * Family: kids, and adults with the feature on who manage a kid or already
 * have progress in this sport. New match milestones notify the parent once
 * (milestones are earned once per id). Never throws.
 */
export async function refreshMatchProgress(db: Firestore, match: MatchDoc): Promise<number> {
  let updated = 0;
  try {
    const cache: Cache = new Map();
    const sport = await sportOf(db, match, cache);
    const pack = packFor(await loadFamilySports(db), sport);
    const ids = new Set<string>();
    for (const regId of [match.teamAId, match.teamBId]) {
      const reg = await cachedDoc(db, "registrations", regId, cache);
      if (reg) registrationPlayerIds(reg as RegistrationDoc).forEach((id) => ids.add(id.toUpperCase()));
    }
    for (const id of ids) {
      const player = await playerById(db, id);
      if (!player) continue;
      const uid = await accountUidFor(db, player.data, player.id);
      if (!uid || !(await familyEnabled(db, uid))) continue;
      if (!isJunior(player.data)) {
        const hasKids = !(await db.collection(FAMILY_MEMBERS).where("managedByUid", "==", uid).limit(1).get()).empty;
        const hasProgress = (await db.collection(FAMILY_PROGRESS).doc(progressId(player.id, sport)).get()).exists;
        if (!hasKids && !hasProgress) continue;
      }
      const stats = await matchStatsFor(db, player.id, uid, sport, cache);
      const log = await db.collection(ACTIVITY_LOGS).where("playerId", "==", player.id).limit(1).get();
      const timeZone = log.empty ? undefined : log.docs[0].get("timeZone") as string | undefined;
      const change = await recomputeProgress(db, player.id, sport, uid, pack, timeZone, stats);
      updated++;
      for (const mid of change.newMilestones) {
        const def = pack.milestones.find((x) => x.id === mid);
        if (!def || (def.rule.kind !== "matches" && def.rule.kind !== "wins")) continue;
        await notifyPlayer(db, player.data, {
          type: "family_milestone",
          title: `Unlocked ${def.title}! 🏆`,
          body: "See it in My Family.",
          data: { milestoneId: mid, sport, playerId: player.id },
        }, player.id);
      }
    }
  } catch (err) {
    logger.error("refreshMatchProgress failed", err);
  }
  return updated;
}
