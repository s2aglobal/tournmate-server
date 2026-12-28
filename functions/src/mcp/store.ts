import { Firestore, Timestamp, FieldValue } from "firebase-admin/firestore";
import { AUTH_CODE_TTL_SECONDS, REFRESH_TOKEN_TTL_DAYS, Scope } from "./config";
import { randomToken, sha256 } from "./tokens";
import { AUDIT, CLIENTS, CLIENT_UNUSED_TTL_DAYS, CODES, DAY_MS, DRAFTS, GRANTS, IDEMPOTENCY } from "./collections";

/*
 * Server-only collections; see collections.ts for the list and retention.
 * Nothing here stores a raw code or refresh token.
 */

export { CLIENTS, CODES, GRANTS, AUDIT, IDEMPOTENCY, DRAFTS };

export interface ClientDoc {
  clientName: string;
  redirectUris: string[];
  clientUri?: string | null;
  createdAt: Timestamp;
  /** TTL field. Unused clients go after CLIENT_UNUSED_TTL_DAYS; use pushes it out. Absent on clients registered before 2026-12-28. */
  expiresAt?: Timestamp;
  lastUsedAt?: Timestamp;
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
  const doc: ClientDoc = {
    clientName: name, redirectUris, clientUri, createdAt: Timestamp.now(),
    expiresAt: Timestamp.fromMillis(Date.now() + CLIENT_UNUSED_TTL_DAYS * DAY_MS),
  };
  await db.collection(CLIENTS).doc(clientId).set(doc);
  return { clientId, doc };
}

/** Null when unknown or past expiresAt (TTL deletion can lag by up to a day). */
export async function getClient(db: Firestore, clientId: unknown): Promise<ClientDoc | null> {
  if (typeof clientId !== "string" || !/^mcp_[A-Za-z0-9_-]{10,64}$/.test(clientId)) return null;
  const snap = await db.collection(CLIENTS).doc(clientId).get();
  if (!snap.exists) return null;
  const c = snap.data() as ClientDoc;
  if (c.expiresAt && c.expiresAt.toMillis() < Date.now()) return null;
  return c;
}

/**
 * A client in use must outlive its grants: after a token exchange or refresh,
 * push expiresAt to (refresh-token lifetime + CLIENT_UNUSED_TTL_DAYS). Writes
 * at most about once a day per client, not on every refresh.
 */
export async function touchClient(db: Firestore, clientId: string, c: ClientDoc): Promise<void> {
  if (!c.expiresAt) return; // registered before expiry existed: never TTL-deleted
  const target = Date.now() + (REFRESH_TOKEN_TTL_DAYS + CLIENT_UNUSED_TTL_DAYS) * DAY_MS;
  if (c.expiresAt.toMillis() > target - DAY_MS) return;
  await db.collection(CLIENTS).doc(clientId).update({ expiresAt: Timestamp.fromMillis(target), lastUsedAt: Timestamp.now() });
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
  // Everything, including the lookup, runs in one transaction: two concurrent
  // refreshes with the same token can't both succeed. The loser retries, finds
  // the token in prevHashes and is treated as reuse (grant revoked), per the
  // OAuth 2.1 refresh-token rotation rules.
  return db.runTransaction(async (tx): Promise<RotateResult> => {
    const current = await tx.get(db.collection(GRANTS).where("refreshHash", "==", h).limit(1));
    if (current.empty) {
      const reused = await tx.get(db.collection(GRANTS).where("prevHashes", "array-contains", h).limit(1));
      if (!reused.empty) {
        tx.update(reused.docs[0].ref, { revoked: true, revokedReason: "refresh_token_reuse", revokedAt: FieldValue.serverTimestamp() });
        return { ok: false, reason: "reused" };
      }
      return { ok: false, reason: "unknown" };
    }
    const doc = current.docs[0];
    const g = doc.data() as GrantDoc;
    if (g.revoked) return { ok: false, reason: "revoked" };
    if (g.clientId !== clientId) return { ok: false, reason: "client_mismatch" };
    if (g.expiresAt.toMillis() < Date.now()) return { ok: false, reason: "expired" };
    const next = randomToken(32);
    const prevHashes = [...(g.prevHashes ?? []), h].slice(-20);
    const now = Timestamp.now();
    tx.update(doc.ref, { refreshHash: sha256(next), prevHashes, lastUsedAt: now });
    return { ok: true, grantId: doc.id, grant: { ...g, refreshHash: sha256(next), prevHashes, lastUsedAt: now }, refreshToken: next };
  });
}

/**
 * Per-request check of an access token against its grant: the grant must
 * exist, not be revoked or expired, and belong to the same user AND the same
 * client the token was issued to, with no scope the grant doesn't hold.
 */
export function grantMatchesToken(
  grant: Partial<GrantDoc> | undefined, claims: { uid: string; clientId: string; scopes: Scope[] },
): boolean {
  if (!grant || grant.revoked === true) return false;
  if (grant.uid !== claims.uid || grant.clientId !== claims.clientId) return false;
  if (grant.expiresAt && grant.expiresAt.toMillis() < Date.now()) return false;
  const held = Array.isArray(grant.scopes) ? grant.scopes : [];
  return claims.scopes.every((s) => held.includes(s));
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
