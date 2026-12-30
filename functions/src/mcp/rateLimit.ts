import { Firestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import { createHash } from "crypto";

import { RATE_LIMITS } from "./collections";
export { RATE_LIMITS };

/** Per-window limits. Tune here. */
export const LIMITS = {
  /** Any MCP request, per user per minute. */
  userPerMinute: 60,
  /** Write tools (host/join/leave/feedback), per user per minute. */
  writesPerMinute: 10,
  /** Dynamic client registrations, per caller IP per hour. */
  registerPerIpPerHour: 20,
  /** /token, /revoke and /authorize/decision, per caller IP per minute. */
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

/**
 * Caller IP for per-IP limits. X-Forwarded-For is "<whatever the client sent>, ..., <real client IP>":
 * Google's front end (Cloud Run / Cloud Functions v2) APPENDS the address it actually saw, so only the
 * right-most entry can be trusted. The left-most is client-controlled and must never be used.
 * `trustedProxyHops`: extra proxies of ours in front of Cloud Run that also append (e.g. 1 for an
 * external HTTPS load balancer or Firebase Hosting); 0 for the default run.app / cloudfunctions.net URL.
 * Set per environment with MCP_TRUSTED_PROXY_HOPS.
 * If X-Forwarded-For has fewer entries than expected (hops=1 but only one entry), `pick` is undefined and we
 * fall back to req.ip, which is likely Google's front end, so such callers share one bucket. Not expected
 * through Hosting (it always appends), but it fails toward stricter limiting, never toward a forged IP.
 */
export function clientIp(headers: Record<string, unknown>, fallback?: string, trustedProxyHops = 0): string {
  const raw = headers["x-forwarded-for"];
  const xff = Array.isArray(raw) ? raw.join(",") : raw;
  const hops = typeof xff === "string" ? xff.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const pick = hops[hops.length - 1 - trustedProxyHops];
  return pick || fallback || "unknown";
}
