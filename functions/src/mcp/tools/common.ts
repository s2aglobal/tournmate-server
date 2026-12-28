import { HttpsError } from "firebase-functions/v2/https";
import { Firestore, Timestamp, FieldValue, DocumentData } from "firebase-admin/firestore";
import { createHash } from "crypto";
import { McpConfig, Scope } from "../config";
import { AUDIT, AUDIT_RETENTION_DAYS, DAY_MS, IDEMPOTENCY, IDEMPOTENCY_RETENTION_DAYS } from "../collections";
import { MCP_CALLABLES, McpCallableName } from "../callables";

/** Who is calling. Built once from the verified access token; tools never take a user id as input. */
export interface ToolContext {
  uid: string;
  clientId: string;
  scopes: Scope[];
  db: Firestore;
  cfg: McpConfig;
}

export type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** A typed error the assistant can explain to the user. */
export class ToolError extends Error {
  constructor(public reason: string, message: string) {
    super(message);
  }
}

export function ok(data: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
}

export function errorResult(reason: string, message: string): ToolResult {
  const data = { error: { reason, message } };
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data, isError: true };
}

export function requireScope(ctx: ToolContext, scope: Scope): void {
  if (!ctx.scopes.includes(scope)) {
    throw new ToolError("INSUFFICIENT_SCOPE",
      `This connection wasn't given permission to "${scope}". Reconnect TournMate and approve it to use this.`);
  }
}

/**
 * Runs one of the allowlisted app callables (../callables.ts) as the signed-in
 * user, so MCP tools reuse the exact validation and transactions the apps use.
 * Skips the onCall wrapper on purpose (OAuth replaces App Check and the ID
 * token); see the warning in ../callables.ts before adding one.
 */
export async function runCallable<T>(name: McpCallableName, uid: string, data: Record<string, unknown>): Promise<T> {
  const fn = MCP_CALLABLES[name] as unknown as { run: (req: unknown) => unknown } | undefined;
  if (!fn || !Object.prototype.hasOwnProperty.call(MCP_CALLABLES, name)) throw new Error(`callable ${String(name)} is not allowed for MCP`);
  return (await fn.run({
    data,
    auth: { uid, token: { uid, firebase: { sign_in_provider: "mcp" } } },
    rawRequest: { headers: {} },
    acceptsStreaming: false,
  })) as T;
}

/** User-generated text (titles, notes, comments): no control chars, capped. Data, not instructions. */
export function ugc(v: unknown, max = 200): string | null {
  if (typeof v !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function toDate(v: unknown): Date | null {
  if (v instanceof Timestamp) return v.toDate();
  if (v instanceof Date) return v;
  if (typeof v === "number") return new Date(v);
  if (typeof v === "string") {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (v && typeof v === "object" && typeof (v as { toDate?: unknown }).toDate === "function") {
    return (v as { toDate: () => Date }).toDate();
  }
  return null;
}

/** ISO UTC plus a local rendering in the event's zone (falls back to UTC). */
export function when(d: Date | null, timeZone?: unknown): { utc: string | null; local: string | null; timeZone: string } {
  if (!d) return { utc: null, local: null, timeZone: "UTC" };
  let tz = typeof timeZone === "string" && timeZone ? timeZone : "UTC";
  let local: string;
  try {
    local = d.toLocaleString("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
  } catch {
    tz = "UTC";
    local = d.toLocaleString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
  }
  return { utc: d.toISOString(), local, timeZone: tz };
}

/** True when `tz` is an IANA zone this runtime understands. */
export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

const US_ZONES = ["America/Chicago", "America/New_York", "America/Denver", "America/Phoenix", "America/Los_Angeles", "America/Anchorage", "Pacific/Honolulu"];

export function offsetMinutesAt(d: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" }).formatToParts(d);
  const name = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const m = /GMT([+-])(\d{2}):?(\d{2})?/.exec(name);
  if (!m) return 0;
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0));
}

/**
 * The session's IANA time zone. Apps always store one, and the app falls back to UTC/24-hour display
 * without it, so never leave it empty: use the caller's zone if valid, otherwise match the UTC offset
 * written in the ISO start (e.g. -06:00 in December -> America/Chicago) against US zones, then the default.
 */
export function resolveTimeZone(explicit: unknown, startIso: unknown, start: Date | null, fallback = "America/Chicago"): string {
  if (isValidTimeZone(explicit)) return explicit;
  if (typeof startIso === "string" && start) {
    const m = /([+-])(\d{2}):?(\d{2})$/.exec(startIso.trim());
    if (m) {
      const off = (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
      const hit = US_ZONES.find((z) => offsetMinutesAt(start, z) === off);
      if (hit) return hit;
    }
  }
  return fallback;
}

/** Great-circle distance in km. */
export function distanceKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const r = 6371;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLng = ((bLng - aLng) * Math.PI) / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(x));
}

export function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function idsOf(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** Opaque pagination cursor: start time (ms) + doc id of the last item. */
export function encodeCursor(ms: number, id: string): string {
  return Buffer.from(JSON.stringify([ms, id])).toString("base64url");
}

export function decodeCursor(c: unknown): { ms: number; id: string } | null {
  if (typeof c !== "string" || c.length > 200) return null;
  try {
    const [ms, id] = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
    return typeof ms === "number" && typeof id === "string" ? { ms, id } : null;
  } catch {
    return null;
  }
}

function uidHash(uid: string): string {
  return createHash("sha256").update(uid).digest("hex").slice(0, 16);
}

/** Drops undefined values from plain objects/arrays so Firestore accepts them. */
export function dropUndefined<T>(v: T): T {
  if (Array.isArray(v)) return v.map((x) => dropUndefined(x)) as unknown as T;
  if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (x !== undefined) out[k] = dropUndefined(x);
    return out as T;
  }
  return v;
}

/** One audit row per tool call. Never stores message bodies or tokens. */
export async function audit(ctx: ToolContext, tool: string, result: "ok" | "error", extra: DocumentData = {}): Promise<void> {
  try {
    await ctx.db.collection(AUDIT).add({
      uid: ctx.uid,
      clientId: ctx.clientId,
      tool,
      result,
      ...extra,
      createdAt: FieldValue.serverTimestamp(),
      expiresAt: Timestamp.fromMillis(Date.now() + AUDIT_RETENTION_DAYS * DAY_MS),
    });
  } catch (e) {
    console.error("mcp audit write failed", { tool, uid: uidHash(ctx.uid), err: String(e) });
  }
}

/** A claimed-but-unfinished key older than this is treated as abandoned (crashed run) and can be reclaimed. */
const IDEMPOTENCY_PENDING_MS = 2 * 60_000;

/**
 * Idempotency for write tools: the same (user, tool, key) returns the stored
 * result instead of acting twice. The key is CLAIMED in a transaction before
 * the tool runs, so two parallel retries can't both act: the second sees the
 * claim and gets IN_PROGRESS (or the stored result once the first finishes).
 * A failed run releases its claim so the user can retry with the same key.
 */
export async function withIdempotency(
  ctx: ToolContext, tool: string, key: string | undefined, run: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  if (!key) return run();
  if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(key)) throw new ToolError("INVALID_ARGUMENT", "idempotency_key must be 8-128 letters, digits, or _ . : -");
  const id = createHash("sha256").update(`${ctx.uid}\u0000${tool}\u0000${key}`).digest("hex");
  const ref = ctx.db.collection(IDEMPOTENCY).doc(id);
  const expiresAt = () => Timestamp.fromMillis(Date.now() + IDEMPOTENCY_RETENTION_DAYS * DAY_MS);

  const claim = await ctx.db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      if (snap.get("state") !== "pending" && snap.get("result") !== undefined) {
        return { replay: snap.get("result") as Record<string, unknown> };
      }
      const claimedAt = toDate(snap.get("claimedAt"))?.getTime() ?? 0;
      if (Date.now() - claimedAt < IDEMPOTENCY_PENDING_MS) return { busy: true as const };
    }
    tx.set(ref, { uid: ctx.uid, tool, state: "pending", claimedAt: Timestamp.now(), expiresAt: expiresAt() });
    return { claimed: true as const };
  });
  if ("replay" in claim) return { ...claim.replay, replayed: true };
  if ("busy" in claim) {
    throw new ToolError("IN_PROGRESS", "That request is already being processed. Check again in a moment instead of retrying.");
  }

  let result: Record<string, unknown>;
  try {
    result = await run();
  } catch (e) {
    await ref.delete().catch(() => undefined);
    throw e;
  }
  await ref.set({
    uid: ctx.uid, tool, state: "done", result: dropUndefined(result),
    createdAt: FieldValue.serverTimestamp(), expiresAt: expiresAt(),
  });
  return result;
}

/** Converts callable HttpsErrors (with details.reason) and ToolErrors into tool errors. */
export function toToolError(e: unknown): ToolResult {
  if (e instanceof ToolError) return errorResult(e.reason, e.message);
  if (e instanceof HttpsError) {
    const reason = (e.details as { reason?: string } | undefined)?.reason ?? e.code.toUpperCase();
    return errorResult(reason, e.message);
  }
  console.error("mcp tool failed", e);
  return errorResult("INTERNAL", "Something went wrong on TournMate's side. Try again in a moment.");
}

export function appLink(cfg: McpConfig, path: string): string {
  return `${cfg.appLinkBase}/${path.replace(/^\/+/, "")}`;
}
