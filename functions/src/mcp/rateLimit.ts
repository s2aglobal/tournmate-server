import { Firestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import { createHash } from "crypto";

export const RATE_LIMITS = "mcpRateLimits";

/** Per-window limits. Tune here. */
export const LIMITS = {
  /** Any MCP request, per user per minute. */
  userPerMinute: 60,
  /** Write tools (host/join/leave/feedback), per user per minute. */
  writesPerMinute: 10,
  /** Dynamic client registrations, per caller IP per hour. */
  registerPerIpPerHour: 20,
  /** /token and /authorize/decision, per caller IP per minute. */
  authPerIpPerMinute: 30,
} as const;

/**
 * Fixed-window counter in Firestore: mcpRateLimits/{sha256(key)}_{window}.
 * Returns false when the caller is over `max` for the current window.
 * Docs carry `expiresAt` so a Firestore TTL policy can delete them.
 */
export async function hit(db: Firestore, key: string, max: number, windowSec: number): Promise<boolean> {
  const bucket = Math.floor(Date.now() / 1000 / windowSec);
  const id = `${createHash("sha256").update(key).digest("hex").slice(0, 32)}_${windowSec}_${bucket}`;
  const ref = db.collection(RATE_LIMITS).doc(id);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const n = (snap.get("n") as number | undefined) ?? 0;
    if (n >= max) return false;
    if (snap.exists) tx.update(ref, { n: FieldValue.increment(1) });
    else tx.set(ref, { n: 1, expiresAt: Timestamp.fromMillis((bucket + 2) * windowSec * 1000) });
    return true;
  });
}

/** Client IP from Cloud Functions / Cloud Run (first X-Forwarded-For hop), hashed before use as a key. */
export function clientIp(headers: Record<string, unknown>, fallback?: string): string {
  const xff = headers["x-forwarded-for"];
  const first = typeof xff === "string" ? xff.split(",")[0].trim() : undefined;
  return first || fallback || "unknown";
}
