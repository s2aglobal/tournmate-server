import { onDocumentUpdated } from "firebase-functions/v2/firestore";
import { logger } from "firebase-functions/v2";
import { getFirestore } from "firebase-admin/firestore";
import { TournamentDoc, RegistrationDoc, PlayerDoc, registrationPlayerIds } from "../types";
import { sendToPlayer } from "../services/notifications";
import { deviceTokenFor } from "../services/playerPrivate";
import { isJunior } from "../services/family";
import { notifyPlayer } from "../services/notifyPlayer";

/**
 * Fires when a tournament document is updated.
 * If the status changed to "cancelled", notify all registered players.
 */
export const onTournamentCancelled = onDocumentUpdated(
  "tournaments/{tournamentId}",
  async (event) => {
    const before = event.data?.before.data() as TournamentDoc | undefined;
    const after = event.data?.after.data() as TournamentDoc | undefined;
    if (!before || !after) return;

    // Only react to status change → cancelled
    if (before.statusRaw === after.statusRaw || after.statusRaw !== "cancelled") {
      return;
    }

    logger.info(`Tournament cancelled: ${after.title}`);

    const db = getFirestore();
    const tournamentId = event.params.tournamentId;

    // Find all registrations for this tournament
    const regsSnap = await db
      .collection("registrations")
      .where("tournamentId", "==", tournamentId)
      .get();

    // Collect unique player IDs
    const playerIds = new Set<string>();
    for (const doc of regsSnap.docs) {
      for (const id of registrationPlayerIds(doc.data() as RegistrationDoc)) playerIds.add(id);
    }

    // Notify each player
    for (const playerId of playerIds) {
      const playerDoc = await db.collection("players").doc(playerId).get();
      if (!playerDoc.exists) continue;

      const player = playerDoc.data() as PlayerDoc;
      if (isJunior(player)) {
        await notifyPlayer(db, player, {
          type: "tournament_cancelled",
          title: "Tournament Cancelled",
          body: `${after.title} has been cancelled by the organizer.`,
          data: { tournamentId },
        }, playerDoc.id);
        continue;
      }

      // Write inbox notification doc
      if (player.firebaseUid) {
        await db.collection("notifications").add({
          recipientId: player.firebaseUid,
          type: "tournament_cancelled",
          title: "Tournament Cancelled",
          body: `${after.title} has been cancelled by the organizer.`,
          tournamentId,
          read: false,
          createdAt: new Date(),
        });
      }

      // Send push notification
      const token = await deviceTokenFor(db, player, playerDoc.id);
      if (token) {
        await sendToPlayer(
          token,
          "Tournament Cancelled",
          `${after.title} has been cancelled by the organizer.`,
          {
            type: "tournament_cancelled",
            tournamentId,
          },
        );
      }
    }
  },
);
