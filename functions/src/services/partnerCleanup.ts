import { Firestore, FieldValue } from "firebase-admin/firestore";
import {
  CHAT_MESSAGES, KID_PARTNER_REQUESTS, PARTNER_BLOCKS, PARTNER_CHATS, PARTNER_POSTS, PARTNER_REQUESTS, PARTNER_SHARE_CODES,
} from "./partners";

/*
 * Account deletion (services/accountCleanup.ts): removes what partner search
 * keeps for a uid. Kid cards go with each kid (deleteKidPartnerData).
 * Chats with someone else are closed and the messages deleted; the other
 * person sees "This chat has ended". Idempotent.
 */

async function deleteWhere(db: Firestore, collection: string, field: string, value: string): Promise<number> {
  let n = 0;
  for (;;) {
    const snap = await db.collection(collection).where(field, "==", value).limit(300).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    n += snap.size;
    if (snap.size < 300) break;
  }
  return n;
}

export async function deletePartnerDataForUser(db: Firestore, uid: string): Promise<number> {
  let n = 0;
  n += await deleteWhere(db, PARTNER_SHARE_CODES, "ownerUid", uid);
  n += await deleteWhere(db, PARTNER_POSTS, "ownerUid", uid);
  for (const col of [PARTNER_REQUESTS, KID_PARTNER_REQUESTS]) {
    n += await deleteWhere(db, col, "fromUid", uid);
    n += await deleteWhere(db, col, "toUid", uid);
  }
  const chats = await db.collection(PARTNER_CHATS).where("memberUids", "array-contains", uid).get();
  for (const c of chats.docs) {
    for (;;) {
      const msgs = await c.ref.collection(CHAT_MESSAGES).limit(300).get();
      if (msgs.empty) break;
      const batch = db.batch();
      msgs.docs.forEach((m) => batch.delete(m.ref));
      await batch.commit();
      n += msgs.size;
    }
    await c.ref.update({
      closed: true, closedBy: "deleted", closedAt: FieldValue.serverTimestamp(),
      lastMessage: null, [`names.${uid}`]: "Former player",
    });
  }
  const block = db.collection(PARTNER_BLOCKS).doc(uid);
  if ((await block.get()).exists) {
    await block.delete();
    n++;
  }
  // Keep other people's blocks of this uid: harmless, and they go with those accounts.
  return n;
}
