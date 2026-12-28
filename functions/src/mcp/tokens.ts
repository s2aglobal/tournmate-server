import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { SignJWT, jwtVerify } from "jose";
import { ACCESS_TOKEN_TTL_SECONDS, McpConfig, Scope, parseScopes } from "./config";

/** 32 random bytes, base64url. Used for auth codes, refresh tokens, client ids. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** sha256 hex. Codes and refresh tokens are stored only as hashes. */
export function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/** PKCE S256: base64url(sha256(verifier)) == challenge, compared in constant time. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const computed = Buffer.from(createHash("sha256").update(verifier, "ascii").digest("base64url"));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

export interface AccessClaims {
  uid: string;
  clientId: string;
  grantId: string;
  scopes: Scope[];
}

function key(cfg: McpConfig): Uint8Array {
  return new TextEncoder().encode(cfg.tokenSecret);
}

/**
 * Access tokens: HS256 JWT, 15 minutes, audience = this MCP server's resource URL,
 * subject = Firebase uid. The same service issues and verifies them, so a shared
 * HMAC secret (Secret Manager) is enough and no JWKS is published.
 */
export async function signAccessToken(cfg: McpConfig, c: AccessClaims): Promise<string> {
  return new SignJWT({ scope: c.scopes.join(" "), client_id: c.clientId, gid: c.grantId })
    .setProtectedHeader({ alg: "HS256", typ: "at+jwt" })
    .setIssuer(cfg.publicUrl)
    .setAudience(cfg.resourceUrl)
    .setSubject(c.uid)
    .setIssuedAt()
    .setJti(randomToken(12))
    .setExpirationTime(`${ACCESS_TOKEN_TTL_SECONDS}s`)
    .sign(key(cfg));
}

/** Verifies signature, issuer, audience and expiry. Throws on anything wrong. */
export async function verifyAccessToken(cfg: McpConfig, token: string): Promise<AccessClaims> {
  const { payload } = await jwtVerify(token, key(cfg), {
    issuer: cfg.publicUrl,
    audience: cfg.resourceUrl,
    algorithms: ["HS256"],
    typ: "at+jwt",
  });
  if (typeof payload.sub !== "string" || !payload.sub) throw new Error("no subject");
  if (typeof payload.client_id !== "string" || typeof payload.gid !== "string") throw new Error("bad claims");
  return {
    uid: payload.sub,
    clientId: payload.client_id,
    grantId: payload.gid,
    scopes: parseScopes(payload.scope),
  };
}
