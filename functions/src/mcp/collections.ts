/*
 * MCP Firestore collections. Server-only (firestore.rules' final deny-all
 * blocks clients; the Admin SDK bypasses rules). Kept in a file with no
 * imports so services outside src/mcp (account deletion) can use the names
 * without loading the MCP server, its params or its secret.
 *
 * Retention: every collection below carries `expiresAt`. Turn on a Firestore
 * TTL policy on `expiresAt` for each one (MCP_README.md, "Retention / TTL").
 *   mcpClients       registered OAuth clients. Unused ones expire after
 *                    CLIENT_UNUSED_TTL_DAYS; each successful token exchange
 *                    or refresh pushes expiresAt out.
 *   mcpAuthCodes     one-time authorization codes (2 min)
 *   mcpGrants        one per connection (refresh-token hash lives here)
 *   mcpAuditLog      one row per tool call, AUDIT_RETENTION_DAYS
 *   mcpIdempotency   stored results of write tools, IDEMPOTENCY_RETENTION_DAYS
 *   mcpDrafts        host_open_play / host_tournament drafts (7 days)
 *   mcpRateLimits    fixed-window counters (a few minutes)
 */

export const CLIENTS = "mcpClients";
export const CODES = "mcpAuthCodes";
export const GRANTS = "mcpGrants";
export const AUDIT = "mcpAuditLog";
export const IDEMPOTENCY = "mcpIdempotency";
export const DRAFTS = "mcpDrafts";
export const RATE_LIMITS = "mcpRateLimits";

/** Collections holding a `uid` field, deleted with the account. */
export const PER_USER_COLLECTIONS = [GRANTS, CODES, AUDIT, IDEMPOTENCY, DRAFTS] as const;

export const CLIENT_UNUSED_TTL_DAYS = 30;
export const AUDIT_RETENTION_DAYS = 90;
export const IDEMPOTENCY_RETENTION_DAYS = 30;

export const DAY_MS = 86_400_000;
