import { Firestore } from "firebase-admin/firestore";
import { PER_USER_COLLECTIONS } from "./collections";

/**
 * Account deletion: removes everything the MCP server keeps for a uid.
 * Grants are deleted (not just revoked), so any access token still in
 * flight fails its grant lookup on the next call and refresh tokens stop
 * working at once. Also removes authorization codes, audit rows, stored
 * idempotency results and drafts. Rate-limit counters hold no uid (hashed
 * keys) and expire within minutes; registered clients are not per-user.
 *
 * Called from services/accountCleanup.ts (deleteAccount callable and the
 * auth onDelete safety net). Idempotent: a second run deletes nothing.
 */
export async function deleteMcpDataForUser(db: Firestore, uid: string): Promise<number> {
  let deleted = 0;
  for (const collection of PER_USER_COLLECTIONS) {
    for (;;) {
      const snap = await db.collection(collection).where("uid", "==", uid).limit(400).get();
      if (snap.empty) break;
      const batch = db.batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      deleted += snap.size;
      if (snap.size < 400) break;
    }
  }
  return deleted;
}
