import { Firestore, Timestamp, FieldValue } from "firebase-admin/firestore";
import { AUTH_CODE_TTL_SECONDS, REFRESH_TOKEN_TTL_DAYS, Scope } from "./config";
import { randomToken, sha256 } from "./tokens";

/*
 * Server-only collections (firestore.rules' final deny-all already blocks
 * clients; the Admin SDK bypasses rules):
 *   mcpClients/{clientId}      registered OAuth clients (public, PKCE)
 *   mcpAuthCodes/{sha256(code)} one-time authorization codes (2 min)
 *   mcpGrants/{grantId}        one per connection: uid, client, scopes,
 *                              refresh-token hash (+ previous hashes for reuse detection)
 *   mcpAuditLog/{autoId}       every tool call (uid, tool, result, idempotency key)
 *   mcpIdempotency/{hash}      stored results of write tools
 *   mcpDrafts/{draftId}        host_open_play / host_tournament drafts
 * Nothing here stores a raw code or refresh token.
 */

export const CLIENTS = "mcpClients";
export const CODES = "mcpAuthCodes";
export const GRANTS = "mcpGrants";
export const AUDIT = "mcpAuditLog";
export const IDEMPOTENCY = "mcpIdempotency";
export const DRAFTS = "mcpDrafts";

export interface ClientDoc {
  clientName: string;
  redirectUris: string[];
  clientUri?: string | null;
  createdAt: Timestamp;
}

export interface CodeDoc {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  uid: string;
  scopes: Scope[];
  resource: string;
  expiresAt: Timestamp;
}

export interface GrantDoc {
  uid: string;
  clientId: string;
  clientName: string;
  scopes: Scope[];
  refreshHash: string;
  prevHashes: string[];
  createdAt: Timestamp;
  lastUsedAt: Timestamp;
  expiresAt: Timestamp;
  revoked: boolean;
  revokedReason?: string;
}

/** Redirect URIs: https, or http on loopback (native/desktop clients). No fragments. */
export function validRedirectUri(u: unknown): u is string {
  if (typeof u !== "string" || u.length > 2000) return false;
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

export async function registerClient(db: Firestore, name: string, redirectUris: string[], clientUri: string | null) {
  const clientId = `mcp_${randomToken(18)}`;
  const doc: ClientDoc = { clientName: name, redirectUris, clientUri, createdAt: Timestamp.now() };
  await db.collection(CLIENTS).doc(clientId).set(doc);
  return { clientId, doc };
}

export async function getClient(db: Firestore, clientId: unknown): Promise<ClientDoc | null> {
  if (typeof clientId !== "string" || !/^mcp_[A-Za-z0-9_-]{10,64}$/.test(clientId)) return null;
  const snap = await db.collection(CLIENTS).doc(clientId).get();
  return snap.exists ? (snap.data() as ClientDoc) : null;
}

export async function issueCode(db: Firestore, c: Omit<CodeDoc, "expiresAt">): Promise<string> {
  const code = randomToken(32);
  await db.collection(CODES).doc(sha256(code)).set({
    ...c,
    expiresAt: Timestamp.fromMillis(Date.now() + AUTH_CODE_TTL_SECONDS * 1000),
  });
  return code;
}

/** Reads and deletes a code in one transaction, so it can be used once. Null when unknown or expired. */
export async function consumeCode(db: Firestore, code: string): Promise<CodeDoc | null> {
  const ref = db.collection(CODES).doc(sha256(code));
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    tx.delete(ref);
    const d = snap.data() as CodeDoc;
    return d.expiresAt.toMillis() < Date.now() ? null : d;
  });
}

export async function createGrant(db: Firestore, g: { uid: string; clientId: string; clientName: string; scopes: Scope[] }) {
  const refreshToken = randomToken(32);
  const now = Timestamp.now();
  const ref = db.collection(GRANTS).doc();
  const doc: GrantDoc = {
    ...g,
    refreshHash: sha256(refreshToken),
    prevHashes: [],
    createdAt: now,
    lastUsedAt: now,
    expiresAt: Timestamp.fromMillis(Date.now() + REFRESH_TOKEN_TTL_DAYS * 86_400_000),
    revoked: false,
  };
  await ref.set(doc);
  return { grantId: ref.id, refreshToken, grant: doc };
}

export type RotateResult =
  | { ok: true; grantId: string; grant: GrantDoc; refreshToken: string }
  | { ok: false; reason: "unknown" | "expired" | "revoked" | "reused" | "client_mismatch" };

/**
 * Refresh-token rotation with reuse detection: a token that was already
 * rotated away revokes the whole grant (someone kept a copy).
 */
export async function rotateRefreshToken(db: Firestore, refreshToken: string, clientId: string): Promise<RotateResult> {
  const h = sha256(refreshToken);
  const current = await db.collection(GRANTS).where("refreshHash", "==", h).limit(1).get();
  if (current.empty) {
    const reused = await db.collection(GRANTS).where("prevHashes", "array-contains", h).limit(1).get();
    if (!reused.empty) {
      await reused.docs[0].ref.update({ revoked: true, revokedReason: "refresh_token_reuse", revokedAt: FieldValue.serverTimestamp() });
      return { ok: false, reason: "reused" };
    }
    return { ok: false, reason: "unknown" };
  }
  const ref = current.docs[0].ref;
  return db.runTransaction(async (tx): Promise<RotateResult> => {
    const snap = await tx.get(ref);
    const g = snap.data() as GrantDoc;
    if (g.refreshHash !== h) return { ok: false, reason: "reused" };
    if (g.revoked) return { ok: false, reason: "revoked" };
    if (g.clientId !== clientId) return { ok: false, reason: "client_mismatch" };
    if (g.expiresAt.toMillis() < Date.now()) return { ok: false, reason: "expired" };
    const next = randomToken(32);
    const prevHashes = [...(g.prevHashes ?? []), h].slice(-20);
    const now = Timestamp.now();
    tx.update(ref, { refreshHash: sha256(next), prevHashes, lastUsedAt: now });
    return { ok: true, grantId: ref.id, grant: { ...g, refreshHash: sha256(next), prevHashes, lastUsedAt: now }, refreshToken: next };
  });
}

export async function revokeGrant(db: Firestore, grantId: string, reason: string): Promise<void> {
  await db.collection(GRANTS).doc(grantId).update({ revoked: true, revokedReason: reason, revokedAt: FieldValue.serverTimestamp() });
}

/** Revocation endpoint: by refresh token. Unknown tokens are ignored (RFC 7009). */
export async function revokeByRefreshToken(db: Firestore, refreshToken: string): Promise<boolean> {
  const snap = await db.collection(GRANTS).where("refreshHash", "==", sha256(refreshToken)).limit(1).get();
  if (snap.empty) return false;
  await revokeGrant(db, snap.docs[0].id, "user_revoked");
  return true;
}

/** Every active grant for a user (for a future "Connected apps" screen / account deletion). */
export async function revokeAllForUser(db: Firestore, uid: string, reason: string): Promise<number> {
  const snap = await db.collection(GRANTS).where("uid", "==", uid).get();
  let n = 0;
  for (const d of snap.docs) {
    if (d.get("revoked") === true) continue;
    await d.ref.update({ revoked: true, revokedReason: reason, revokedAt: FieldValue.serverTimestamp() });
    n++;
  }
  return n;
}
