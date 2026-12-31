import { onSchedule } from "firebase-functions/v2/scheduler";
import { logger } from "firebase-functions/v2";
import { Firestore, getFirestore, Timestamp } from "firebase-admin/firestore";
import { INVITES, REVOKED_CODE_TTL_MS } from "../services/privateSessions";
import { RegistrationDoc, registrationPlayerIds } from "../types";
import { clearStaleTokens } from "../services/tokenCleanup";
import { accountUidFor, isJunior } from "../services/family";

/**
 * Runs every hour. Cleans up stale data and logs health metrics.
 *
 * - Removes FCM tokens of players whose `lastActiveAt` is 90+ days old
 *   (services/tokenCleanup.ts). Players without `lastActiveAt` are never
 *   touched: nothing writes it yet. Dead tokens are cleared when FCM rejects
 *   them (notifications.ts).
 * - Logs tournament counts for monitoring.
 * - Deletes private-session invite codes revoked 30+ days ago.
 */
export const hourlyCleanup = onSchedule("every 1 hours", async () => {
  const db = getFirestore();

  // Clean stale FCM tokens (players with lastActiveAt older than 90 days)
  const cleanedCount = await clearStaleTokens(db);
  if (cleanedCount > 0) logger.info(`Cleaned ${cleanedCount} stale FCM tokens`);

  // Log tournament metrics
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const upcomingSnap = await db
    .collection("tournaments")
    .where("date", ">=", Timestamp.fromDate(now))
    .where("statusRaw", "==", "scheduled")
    .get();

  logger.info(`Active upcoming tournaments: ${upcomingSnap.size}`);

  // Private Open Play: invite codes reset or cancelled more than 30 days ago.
  const removed = await deleteRevokedInvites(db, new Date());
  if (removed > 0) logger.info(`Deleted ${removed} revoked private-session invite codes`);
});

/** Deletes `privateSessionInvites` docs revoked before `now - 30 days`. Returns how many. */
export async function deleteRevokedInvites(db: Firestore, now: Date): Promise<number> {
  const cutoff = Timestamp.fromMillis(now.getTime() - REVOKED_CODE_TTL_MS);
  let total = 0;
  for (;;) {
    const snap = await db.collection(INVITES).where("revokedAt", "<", cutoff).limit(400).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    total += snap.size;
    if (snap.size < 400) break;
  }
  return total;
}

/**
 * Runs every 6 hours. Cleans up flagged/spam events.
 *
 * - Deletes tournaments and play sessions with status "flagged"
 *   that are older than 1 hour (gives admins time to review).
 * - Cancels events whose creator account has been disabled.
 */
export const spamCleanup = onSchedule("every 6 hours", async () => {
  const db = getFirestore();
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);

  // Clean flagged tournaments
  const flaggedTournaments = await db
    .collection("tournaments")
    .where("statusRaw", "==", "flagged")
    .where("createdAt", "<", Timestamp.fromDate(oneHourAgo))
    .get();

  let deletedTournaments = 0;
  for (const doc of flaggedTournaments.docs) {
    await doc.ref.delete();
    deletedTournaments++;
  }

  // Clean flagged play sessions
  const flaggedSessions = await db
    .collection("playSessions")
    .where("status", "==", "flagged")
    .where("createdAt", "<", Timestamp.fromDate(oneHourAgo))
    .get();

  let deletedSessions = 0;
  for (const doc of flaggedSessions.docs) {
    await doc.ref.delete();
    deletedSessions++;
  }

  if (deletedTournaments > 0 || deletedSessions > 0) {
    logger.info(
      `Spam cleanup: deleted ${deletedTournaments} flagged tournaments, ${deletedSessions} flagged sessions`
    );
  }
});

/**
 * Runs daily at midnight UTC.
 * Sends reminder notifications to players registered for tournaments happening tomorrow.
 */
export const dailyReminders = onSchedule("every day 00:00", async () => {
  const db = getFirestore();

  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(0, 0, 0, 0);

  const dayAfter = new Date(tomorrow);
  dayAfter.setDate(dayAfter.getDate() + 1);

  const tomorrowTournaments = await db
    .collection("tournaments")
    .where("date", ">=", Timestamp.fromDate(tomorrow))
    .where("date", "<", Timestamp.fromDate(dayAfter))
    .where("statusRaw", "==", "scheduled")
    .get();

  logger.info(`Tournaments tomorrow: ${tomorrowTournaments.size}`);

  for (const tDoc of tomorrowTournaments.docs) {
    const tournament = tDoc.data();
    const tournamentId = tDoc.id;

    // Find all registrations
    const regsSnap = await db
      .collection("registrations")
      .where("tournamentId", "==", tournamentId)
      .get();

    // Collect unique player document IDs
    const playerDocIds = new Set<string>();
    for (const reg of regsSnap.docs) {
      for (const id of registrationPlayerIds(reg.data() as RegistrationDoc)) playerDocIds.add(id);
    }

    // Look up firebaseUid for each player and write reminder notifications
    for (const playerDocId of playerDocIds) {
      const playerDoc = await db.collection("players").doc(playerDocId).get();
      // A junior's reminder goes to the parent's inbox, with the kid's nickname.
      const junior = isJunior(playerDoc.data());
      const firebaseUid = await accountUidFor(db, playerDoc.data(), playerDoc.id);
      if (!firebaseUid) continue;
      const nickname = junior
        ? (await db.collection("familyMembers").doc(playerDoc.id.toUpperCase()).get()).get("nickname") as string | undefined
        : undefined;

      await db.collection("notifications").add({
        recipientId: firebaseUid,
        type: "tournament_reminder",
        ...(junior ? { forPlayerId: playerDoc.id.toUpperCase() } : {}),
        title: nickname ? `${nickname}: Tournament Tomorrow!` : "Tournament Tomorrow!",
        body: `${tournament.title} at ${tournament.location} is tomorrow. Get ready!`,
        tournamentId,
        read: false,
        createdAt: new Date(),
      });
    }
  }
});
