import { onSchedule } from "firebase-functions/v2/scheduler";
import { logger } from "firebase-functions/v2";
import { Firestore, Timestamp, getFirestore } from "firebase-admin/firestore";
import { DAY_MS, KID_LOOKING_FOR, KID_PARTNER_REQUESTS, PARTNER_CARDS, PARTNER_POSTS, PARTNER_REQUESTS, dayKeyOf } from "../services/partners";
import { notifyPlayer } from "../services/notifyPlayer";
import { playerById, playerForUid } from "../services/identity";

/*
 * Partner search housekeeping, once a day (adult spec §6.7, kid spec §9):
 *  - open posts and "looking for" entries whose event day has passed → expired / closed
 *  - pending requests past expiresAt → expired (both kinds)
 *  - requests expiring within a day → one "expires tomorrow" notice to the sender
 *  - kid cards with no activity for 90 days → paused (hidden until the parent turns them back on)
 * Deletion itself is Firestore TTL on `deleteAt` (set in the console; not in code).
 */

const BATCH = 300;
const INACTIVE_MS = 90 * DAY_MS;

async function updateAll(db: Firestore, q: FirebaseFirestore.Query, data: Record<string, unknown>): Promise<number> {
  let n = 0;
  for (;;) {
    const snap = await q.limit(BATCH).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.update(d.ref, data));
    await batch.commit();
    n += snap.size;
    if (snap.size < BATCH) break;
  }
  return n;
}

export async function runPartnerJobs(db: Firestore, now = new Date()): Promise<Record<string, number>> {
  const today = dayKeyOf(new Date(now.getTime() - DAY_MS)); // a day of slack for time zones
  const nowTs = Timestamp.fromDate(now);
  const out: Record<string, number> = {};
  out.postsExpired = await updateAll(db, db.collection(PARTNER_POSTS).where("status", "==", "open").where("dayKey", "<", today), { status: "expired", updatedAt: nowTs });
  out.lookingClosed = await updateAll(db, db.collection(KID_LOOKING_FOR).where("status", "==", "looking").where("dayKey", "<", today), { status: "closed", updatedAt: nowTs });
  for (const col of [PARTNER_REQUESTS, KID_PARTNER_REQUESTS]) {
    out[`${col}Expired`] = await updateAll(db, db.collection(col).where("status", "==", "pending").where("expiresAt", "<=", nowTs), { status: "expired", respondedAt: nowTs });
  }
  // Expiring tomorrow (kid requests, per spec §6.4; adults get the same nudge).
  let notices = 0;
  for (const col of [KID_PARTNER_REQUESTS, PARTNER_REQUESTS]) {
    const soon = await db.collection(col).where("status", "==", "pending")
      .where("expiresAt", "<=", Timestamp.fromMillis(now.getTime() + DAY_MS)).limit(BATCH).get();
    for (const r of soon.docs) {
      if (r.get("expiringSent") === true) continue;
      await r.ref.update({ expiringSent: true });
      const label = r.get("eventLabel") ?? "your tournament";
      if (col === KID_PARTNER_REQUESTS) {
        const kid = await playerById(db, r.get("fromKidId"));
        await notifyPlayer(db, kid?.data, {
          type: "kid_partner_expiring", title: "Request expires tomorrow", body: `Your request for ${label} expires tomorrow.`,
          data: { requestId: r.id, kidId: r.get("fromKidId"), sport: String(r.get("sport") ?? "") },
        }, r.get("fromKidId"));
      } else {
        const p = await playerForUid(db, r.get("fromUid"));
        await notifyPlayer(db, p?.data, {
          type: "partner_expiring", title: "Request expires tomorrow", body: "Your partner request expires tomorrow. Try another player too.",
          data: { requestId: r.id, postId: String(r.get("postId") ?? ""), sport: String(r.get("sport") ?? "") },
        });
      }
      notices++;
    }
  }
  out.expiringNotices = notices;
  out.cardsPaused = await updateAll(db,
    db.collection(PARTNER_CARDS).where("status", "==", "active").where("lastActiveAt", "<", Timestamp.fromMillis(now.getTime() - INACTIVE_MS)),
    { status: "paused", pausedAt: nowTs });
  return out;
}

export const dailyPartnerJobs = onSchedule("every day 09:00", async () => {
  const db = getFirestore();
  const cfg = await db.collection("config").doc("app").get();
  // Nothing to do while both switches are off and nobody is piloting.
  const on = cfg.get("partners") === true || cfg.get("kidPartners") === true
    || (cfg.get("partnersPilotUids") ?? []).length > 0 || (cfg.get("kidPartnersPilotUids") ?? []).length > 0;
  if (!on) return;
  logger.info("dailyPartnerJobs", await runPartnerJobs(db));
});
