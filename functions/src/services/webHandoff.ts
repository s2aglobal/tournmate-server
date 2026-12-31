import { createHash, randomBytes } from "crypto";
import { Firestore, FieldValue, Timestamp } from "firebase-admin/firestore";

/*
 * One-time sign-in hand-off from the app to the website, so the user lands on
 * tournmate.com/premium already signed in as the same account.
 *
 *  1. App (signed in) calls createWebHandoff -> { code, url, accountHint }.
 *  2. App opens url = https://www.tournmate.com/premium?handoff=<code>&account=<hint>
 *  3. Website calls redeemWebHandoff({ code }) (no sign-in needed). The server
 *     deletes the code in the same transaction it reads it, checks it is not
 *     expired, and returns a Firebase custom token for that uid.
 *  4. Website: signInWithCustomToken(token), then strips the code from the URL.
 *
 * Codes: 32 random bytes (base64url). Only a SHA-256 of the code is stored
 * (`webHandoffs/{sha256}`), server-only, bound to the uid, valid 2 minutes,
 * single use. TTL policy on `deleteAt` sweeps unused ones.
 */

export const WEB_HANDOFFS = "webHandoffs";
export const HANDOFF_TTL_MS = 2 * 60 * 1000;
const CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function newHandoffCode(): string {
  return randomBytes(32).toString("base64url");
}

export function hashHandoffCode(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

export function isWellFormedCode(code: unknown): code is string {
  return typeof code === "string" && CODE_PATTERN.test(code);
}

/**
 * Masked email shown on the website if the hand-off fails and the browser is
 * signed in to a different account: "swathi@example.com" -> "s****i@example.com".
 * Never the full address, so it is safe in a URL.
 */
export function maskEmail(email: string | null | undefined): string | null {
  if (!email || !email.includes("@")) return null;
  const [local, domain] = [email.slice(0, email.lastIndexOf("@")), email.slice(email.lastIndexOf("@") + 1)];
  if (!local || !domain) return null;
  const masked = local.length <= 2 ? `${local[0]}*` : `${local[0]}${"*".repeat(Math.min(local.length - 2, 6))}${local[local.length - 1]}`;
  return `${masked}@${domain}`.toLowerCase();
}

export interface StoredHandoff {
  uid: string;
  expiresAtMs: number;
}

/** Storage the redeem logic needs: atomically read-and-delete one hand-off. */
export interface HandoffStore {
  put(hash: string, value: StoredHandoff): Promise<void>;
  /** Returns the stored hand-off and deletes it in the same atomic step, or null. */
  take(hash: string): Promise<StoredHandoff | null>;
}

export type RedeemResult =
  | { ok: true; uid: string }
  | { ok: false; reason: "malformed" | "not_found" | "expired" };

export async function issueHandoff(store: HandoffStore, uid: string, now = Date.now()): Promise<{ code: string; expiresAtMs: number }> {
  const code = newHandoffCode();
  const expiresAtMs = now + HANDOFF_TTL_MS;
  await store.put(hashHandoffCode(code), { uid, expiresAtMs });
  return { code, expiresAtMs };
}

/** Single use: the code is gone after the first call, whether or not it had expired. */
export async function redeemHandoff(store: HandoffStore, code: unknown, now = Date.now()): Promise<RedeemResult> {
  if (!isWellFormedCode(code)) return { ok: false, reason: "malformed" };
  const found = await store.take(hashHandoffCode(code));
  if (!found) return { ok: false, reason: "not_found" };
  if (found.expiresAtMs <= now) return { ok: false, reason: "expired" };
  return { ok: true, uid: found.uid };
}

/** Firestore-backed store (server-only collection). */
export function firestoreHandoffStore(db: Firestore): HandoffStore {
  const col = db.collection(WEB_HANDOFFS);
  return {
    async put(hash, value) {
      await col.doc(hash).create({
        uid: value.uid,
        expiresAt: Timestamp.fromMillis(value.expiresAtMs),
        createdAt: FieldValue.serverTimestamp(),
        deleteAt: Timestamp.fromMillis(value.expiresAtMs + 24 * 3600 * 1000),
      });
    },
    async take(hash) {
      const ref = col.doc(hash);
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return null;
        tx.delete(ref);
        const uid = snap.get("uid");
        const exp = snap.get("expiresAt") as Timestamp | undefined;
        if (typeof uid !== "string" || !exp) return null;
        return { uid, expiresAtMs: exp.toMillis() };
      });
    },
  };
}

/** Account deletion: drop any outstanding hand-offs for the user. */
export async function deleteHandoffsForUser(db: Firestore, uid: string): Promise<number> {
  const snap = await db.collection(WEB_HANDOFFS).where("uid", "==", uid).get();
  await Promise.all(snap.docs.map((d) => d.ref.delete()));
  return snap.size;
}
