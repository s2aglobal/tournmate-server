import { Firestore, FieldValue } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { PlayerDoc } from "../types";
import { sendToPlayer } from "./notifications";
import { deviceTokenFor } from "./playerPrivate";
import { FAMILY_MEMBERS, JUNIOR_KIND } from "./family";
import { canonicalPlayerId } from "./identity";

/**
 * Inbox doc (`notifications`, keyed by the player's auth uid) plus a push
 * if the player has a token. Never throws: a failed notification must not
 * fail the action that caused it.
 *
 * My Family: a junior stub has no account, so pass its `playerId` and the
 * notification goes to the parent (familyMembers.managedByUid) instead: the
 * title gets the kid's nickname in front ("Maya: You're in!") and the data
 * carries `forPlayerId`. Old apps route on sessionId / tournamentId as before.
 */
export async function notifyPlayer(
  db: Firestore,
  player: PlayerDoc | null | undefined,
  n: { type: string; title: string; body: string; data?: Record<string, string> },
  playerId?: string,
): Promise<void> {
  if (!player) return;
  try {
    let recipientUid = player.firebaseUid || undefined;
    let tokenOwner: Pick<PlayerDoc, "firebaseUid" | "fcmToken"> | PlayerDoc = player;
    let title = n.title;
    let data = n.data ?? {};
    if (!recipientUid && (player as { playerKind?: unknown }).playerKind === JUNIOR_KIND) {
      if (!playerId) {
        logger.warn(`notifyPlayer(${n.type}): junior without a player id, skipped`);
        return;
      }
      const kidId = canonicalPlayerId(playerId);
      const fam = await db.collection(FAMILY_MEMBERS).doc(kidId).get();
      const parentUid = fam.get("managedByUid");
      if (typeof parentUid !== "string" || !parentUid) return;
      recipientUid = parentUid;
      tokenOwner = { firebaseUid: parentUid } as PlayerDoc;
      const nickname = fam.get("nickname");
      if (typeof nickname === "string" && nickname) title = `${nickname}: ${title}`;
      data = { ...data, forPlayerId: kidId };
    }
    if (recipientUid) {
      await db.collection("notifications").add({
        recipientId: recipientUid,
        type: n.type,
        title,
        body: n.body,
        ...data,
        read: false,
        createdAt: FieldValue.serverTimestamp(),
      });
    }
    const token = await deviceTokenFor(db, tokenOwner);
    if (token) {
      await sendToPlayer(token, title, n.body, { type: n.type, ...data });
    }
  } catch (err) {
    logger.error(`notifyPlayer(${n.type}) failed`, err);
  }
}
