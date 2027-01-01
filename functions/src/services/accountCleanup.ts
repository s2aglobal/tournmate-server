import { Firestore, FieldValue, Timestamp, DocumentData } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { playerForUid } from "./identity";
import { SESSION_COLLECTIONS, sessionWindow } from "./openPlay";
import { cancelSessionFor, leaveKidSessions, leaveSessionFor } from "../callables/openPlay";
import { deletePhotoFiles } from "./profilePhotos";
import { PLAYER_PRIVATE } from "./playerPrivate";
import { deleteMcpDataForUser } from "../mcp/accountData";
import { FAMILY_MEMBERS, removeKidData } from "./family";
import { deleteCoachDataFor } from "./coachNotes";
import { forgetSafetyReporter } from "./safetyReports";
import { deleteProgressFor } from "./familyProgress";
import { syncRegistrationMemberUids } from "./memberUids";
import { deletePartnerDataForUser } from "./partnerCleanup";
import { deleteKidPartnerData } from "../callables/kidPartners";

/*
 * Removes what a deleted account leaves behind (deleteAccount callable and
 * the auth onDelete safety net). Idempotent: a second run finds nothing.
 *  - upcoming Open Play: hosted sessions are cancelled (players told); as a
 *    player or on a waitlist they leave (first fitting waitlisted player is
 *    promoted and told)
 *  - tournaments not started and not drawn: solo registrations (and any
 *    team-entry lock) are deleted; as someone's partner they are taken off
 *  - kid profiles the account manages (My Family): stub + family doc,
 *    and every activity log / progress doc the account owns
 *  - inbox notifications
 *  - profile photo files (`profilePhotos/{uid}/`)
 *  - the player doc and its owner-only playerPrivate doc (contact data, DOB,
 *    device token)
 *  - Muse / MCP connections and data: grants (refresh tokens), auth codes,
 *    audit log, idempotency results, drafts (mcp/accountData.ts)
 *  - partner search: posts, requests, share codes, blocks, kid Partner cards,
 *    looking-for entries; chats are closed and their messages deleted
 * Past sessions, drawn tournaments, matches and ratings stay as history.
 */

export interface CleanupSummary {
  playerDeleted: boolean;
  sessionsLeft: number;
  sessionsCancelled: number;
  registrationsDeleted: number;
  partnerCleared: number;
  notificationsDeleted: number;
  photosDeleted: number;
  privateDeleted: number;
  mcpDeleted: number;
  kidsDeleted: number;
  safetyReportsAnonymized: number;
  activityDeleted: number;
  partnerDeleted: number;
}

function idVariants(id: string): string[] {
  return [...new Set([id, id.toUpperCase(), id.toLowerCase()])];
}

/**
 * My Family: a removed kid leaves tournaments that haven't started or been
 * drawn. Their solo entries are deleted; a pair entry passes to the partner
 * (now solo); as a partner they are taken off. memberUids are recomputed. Kids never hold team entries. Entries
 * in drawn tournaments stay as history, like an adult's.
 */
export async function removeKidEntries(db: Firestore, kidId: string): Promise<number> {
  const id = kidId.toUpperCase();
  const open = new Map<string, boolean>();
  let n = 0;
  for (const doc of (await db.collection("registrations").where("playerId", "==", id).get()).docs) {
    if (!(await tournamentOpen(db, doc.get("tournamentId"), open))) continue;
    const partnerId = doc.get("partnerId");
    if (typeof partnerId === "string" && partnerId) {
      // The partner keeps the entry, now solo.
      await doc.ref.update({ playerId: partnerId, partnerId: FieldValue.delete() });
      await syncRegistrationMemberUids(db, doc.id);
    } else {
      await doc.ref.delete();
    }
    n++;
  }
  for (const doc of (await db.collection("registrations").where("partnerId", "==", id).get()).docs) {
    if (!(await tournamentOpen(db, doc.get("tournamentId"), open))) continue;
    await doc.ref.update({ partnerId: FieldValue.delete() });
    await syncRegistrationMemberUids(db, doc.id);
    n++;
  }
  return n;
}

export async function tournamentOpen(db: Firestore, tournamentId: string, cache: Map<string, boolean>): Promise<boolean> {
  if (cache.has(tournamentId)) return cache.get(tournamentId)!;
  let open = false;
  for (const id of idVariants(tournamentId)) {
    const t = await db.collection("tournaments").doc(id).get();
    if (!t.exists) continue;
    const date = t.get("date");
    const started = date instanceof Timestamp ? date.toMillis() <= Date.now() : true;
    const drawn = !(await db.collection("matches").where("tournamentId", "in", idVariants(tournamentId)).limit(1).get()).empty;
    open = !started && !drawn && t.get("statusRaw") !== "cancelled";
    break;
  }
  cache.set(tournamentId, open);
  return open;
}

function isTeamEntry(reg: DocumentData): boolean {
  return reg.teamId !== undefined || reg.teamName !== undefined;
}

export async function cleanupAccount(db: Firestore, uid: string): Promise<CleanupSummary> {
  const summary: CleanupSummary = {
    playerDeleted: false, sessionsLeft: 0, sessionsCancelled: 0,
    registrationsDeleted: 0, partnerCleared: 0, notificationsDeleted: 0, photosDeleted: 0,
    privateDeleted: 0, mcpDeleted: 0, kidsDeleted: 0, activityDeleted: 0, safetyReportsAnonymized: 0, partnerDeleted: 0,
  };
  const me = await playerForUid(db, uid);

  if (me) {
    const ids = idVariants(me.id);

    // Open Play: upcoming active sessions the player is in or waiting for.
    const seen = new Set<string>();
    // Both collections: public playSessions and privateSessions.
    const sessionDocs = [];
    for (const collection of SESSION_COLLECTIONS) {
      const hosted = await db.collection(collection).where("hostId", "==", uid).get();
      const attending = await db.collection(collection).where("attendeeIds", "array-contains-any", ids).get();
      const waiting = await db.collection(collection).where("waitlistIds", "array-contains-any", ids).get();
      sessionDocs.push(...hosted.docs, ...attending.docs, ...waiting.docs);
    }
    for (const doc of sessionDocs) {
      if (seen.has(doc.id)) continue;
      seen.add(doc.id);
      const s = doc.data();
      if ((s.status ?? "active") !== "active" || sessionWindow(s).start.getTime() <= Date.now()) continue;
      try {
        if (s.hostId === uid) {
          await cancelSessionFor(db, doc.id, uid);
          summary.sessionsCancelled++;
        } else {
          await leaveSessionFor(db, doc.id, uid);
          summary.sessionsLeft++;
        }
      } catch (err) {
        logger.warn(`cleanupAccount: session ${doc.id} for ${uid}`, err);
      }
    }

    // Registrations in tournaments that haven't started or been drawn.
    const open = new Map<string, boolean>();
    const mine = await db.collection("registrations").where("playerId", "in", ids).get();
    for (const doc of mine.docs) {
      const r = doc.data();
      const solo = !r.partnerId && !(Array.isArray(r.rosterIds) && r.rosterIds.length > 0);
      if (!solo || !(await tournamentOpen(db, r.tournamentId, open))) continue;
      const batch = db.batch();
      batch.delete(doc.ref);
      if (isTeamEntry(r)) {
        const lockRef = db.collection("teamEntries").doc(`${String(r.tournamentId).toLowerCase()}_${me.id.toLowerCase()}`);
        const lock = await lockRef.get();
        if (lock.exists && String(lock.get("registrationId")).toUpperCase() === doc.id.toUpperCase()) batch.delete(lockRef);
      }
      await batch.commit();
      summary.registrationsDeleted++;
    }
    const partnered = await db.collection("registrations").where("partnerId", "in", ids).get();
    for (const doc of partnered.docs) {
      if (!(await tournamentOpen(db, doc.get("tournamentId"), open))) continue;
      await doc.ref.update({ partnerId: FieldValue.delete(), memberUids: FieldValue.arrayRemove(uid) });
      summary.partnerCleared++;
    }
  }

  // My Family: kid profiles this account manages go with it.
  for (const kid of (await db.collection(FAMILY_MEMBERS).where("managedByUid", "==", uid).get()).docs) {
    try {
      await leaveKidSessions(db, kid.id, uid);
      await removeKidEntries(db, kid.id);
      await deleteCoachDataFor(db, kid.id);
      await deleteKidPartnerData(db, kid.id);
      await removeKidData(db, kid.id);
      summary.kidsDeleted++;
    } catch (err) {
      logger.warn(`cleanupAccount: kid ${kid.id} for ${uid}`, err);
    }
  }

  // "We played today" logs and progress this account owns (its own and any left over).
  summary.activityDeleted = await deleteProgressFor(db, "ownerUid", uid);

  // Inbox.
  for (;;) {
    const snap = await db.collection("notifications").where("recipientId", "==", uid).limit(400).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    summary.notificationsDeleted += snap.size;
  }

  // Profile photo files (by uid, so they go even without a player doc).
  // Never let Storage trouble (e.g. no bucket yet) block deleting the account.
  try {
    summary.photosDeleted = await deletePhotoFiles(uid);
  } catch (err) {
    logger.error(`cleanupAccount ${uid}: photo files`, err);
  }

  // Profile last (leaving sessions above reads it). Holds the device token.
  if (me) {
    await me.ref.delete();
    summary.playerDeleted = true;
  }
  // Private data: the doc with the player's id, plus any other carrying this uid.
  const privateRefs = new Map<string, FirebaseFirestore.DocumentReference>();
  if (me) privateRefs.set(me.docId, db.collection(PLAYER_PRIVATE).doc(me.docId));
  for (const d of (await db.collection(PLAYER_PRIVATE).where("firebaseUid", "==", uid).get()).docs) privateRefs.set(d.id, d.ref);
  for (const ref of privateRefs.values()) {
    if ((await ref.get()).exists) {
      await ref.delete();
      summary.privateDeleted++;
    }
  }
  // Muse / MCP: deleting the grants ends every connection at once (next call or refresh fails).
  try {
    summary.mcpDeleted = await deleteMcpDataForUser(db, uid);
  } catch (err) {
    logger.error(`cleanupAccount ${uid}: mcp data`, err);
  }
  // Partner search: posts, requests, share codes, blocks; chats are closed and their messages deleted.
  try {
    summary.partnerDeleted = await deletePartnerDataForUser(db, uid);
  } catch (err) {
    logger.error(`cleanupAccount ${uid}: partner data`, err);
  }
  // Safety reports stay (safety record) without who sent them.
  try {
    summary.safetyReportsAnonymized = await forgetSafetyReporter(db, uid);
  } catch (err) {
    logger.error(`cleanupAccount ${uid}: safety reports`, err);
  }
  logger.info(`cleanupAccount ${uid}`, summary);
  return summary;
}
