import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import { Firestore } from "firebase-admin/firestore";
import { ACCESS_TOKEN_TTL_SECONDS, ALL_SCOPES, DEFAULT_SCOPES, McpConfig, SCOPES, Scope, parseScopes } from "./config";
import {
  consumeCode, createGrant, getClient, issueCode, registerClient, revokeByRefreshToken, revokeGrant,
  rotateRefreshToken, touchClient, validRedirectUri,
} from "./store";
import { identifyClient, safeClientName } from "./clientTrust";
import { pkceMatches, signAccessToken } from "./tokens";
import { errorPage, loginPage, needsProfilePage } from "./loginPage";
import { playerForUid } from "../services/identity";

/** Verifies a Firebase ID token (checkRevoked) and returns the uid. Injected so tests can stub it. */
export type IdTokenVerifier = (idToken: string) => Promise<{ uid: string; authTimeSec: number }>;
/** Whether the Firebase user is still allowed: not disabled, no sign-out-everywhere after `sinceMs`. */
export type UserChecker = (uid: string, sinceMs: number) => Promise<boolean>;

export interface OAuthDeps {
  db: Firestore;
  cfg: McpConfig;
  verifyIdToken: IdTokenVerifier;
  userStillValid: UserChecker;
}

function noStore(res: Response): void {
  res.set("Cache-Control", "no-store");
  res.set("Pragma", "no-cache");
}

function oauthError(res: Response, status: number, error: string, description: string): void {
  noStore(res);
  res.status(status).json({ error, error_description: description });
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 && v.length <= 4096 ? v : undefined;
}

/** Body fields: form-encoded or JSON (Cloud Functions parses both). */
function field(req: Request, name: string): string | undefined {
  const b = (req.body ?? {}) as Record<string, unknown>;
  return str(b[name]);
}

// ─── Metadata ───────────────────────────────────────────

/** RFC 9728 Protected Resource Metadata. */
export function protectedResourceMetadata(cfg: McpConfig) {
  return {
    resource: cfg.resourceUrl,
    authorization_servers: [cfg.publicUrl],
    scopes_supported: ALL_SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "TournMate",
    resource_documentation: `${cfg.publicUrl}/`,
  };
}

/** RFC 8414 Authorization Server Metadata. */
export function authorizationServerMetadata(cfg: McpConfig) {
  return {
    issuer: cfg.publicUrl,
    authorization_endpoint: `${cfg.publicUrl}/authorize`,
    token_endpoint: `${cfg.publicUrl}/token`,
    registration_endpoint: `${cfg.publicUrl}/register`,
    revocation_endpoint: `${cfg.publicUrl}/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ALL_SCOPES,
    authorization_response_iss_parameter_supported: true,
  };
}

// ─── Dynamic Client Registration (RFC 7591) ─────────────

export async function handleRegister(deps: OAuthDeps, req: Request, res: Response): Promise<void> {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every(validRedirectUri)) {
    return oauthError(res, 400, "invalid_redirect_uri", "redirect_uris must be 1-10 https (or loopback http) URLs.");
  }
  const method = b.token_endpoint_auth_method ?? "none";
  if (method !== "none") {
    return oauthError(res, 400, "invalid_client_metadata", "Only public clients (token_endpoint_auth_method=none) with PKCE are supported.");
  }
  const grantTypes = (b.grant_types as unknown[] | undefined) ?? ["authorization_code", "refresh_token"];
  if (!Array.isArray(grantTypes) || grantTypes.some((g) => g !== "authorization_code" && g !== "refresh_token")) {
    return oauthError(res, 400, "invalid_client_metadata", "Unsupported grant_types.");
  }
  // Self-chosen and unverified: no "TournMate"/"official", no known brand unless it redirects to that brand's host.
  const name = safeClientName(b.client_name, uris as string[]);
  const clientUri = typeof b.client_uri === "string" && validRedirectUri(b.client_uri) ? b.client_uri : null;
  const { clientId, doc } = await registerClient(deps.db, name, uris as string[], clientUri);
  noStore(res);
  res.status(201).json({
    client_id: clientId,
    client_id_issued_at: Math.floor(doc.createdAt.toMillis() / 1000),
    client_name: name,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
}

// ─── Authorization endpoint ─────────────────────────────

interface AuthzParams {
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes: Scope[];
  resource: string;
}

type AuthzCheck =
  | { ok: true; p: AuthzParams }
  | { ok: false; redirect: false; message: string }
  | { ok: false; redirect: true; redirectUri: string; state: string; error: string; description: string };

/** Validates authorize params. Client and redirect URI are checked first; until they pass, never redirect. */
async function checkAuthz(deps: OAuthDeps, src: Record<string, unknown>): Promise<AuthzCheck> {
  const client = await getClient(deps.db, src.client_id);
  if (!client) return { ok: false, redirect: false, message: "Unknown app. Ask the app to reconnect." };
  const redirectUri = str(src.redirect_uri);
  if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
    return { ok: false, redirect: false, message: "This app's return address doesn't match its registration." };
  }
  const state = str(src.state) ?? "";
  const bad = (error: string, description: string): AuthzCheck =>
    ({ ok: false, redirect: true, redirectUri, state, error, description });
  if (src.response_type !== "code") return bad("unsupported_response_type", "Only response_type=code is supported.");
  const challenge = str(src.code_challenge);
  if (!challenge || src.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return bad("invalid_request", "PKCE with code_challenge_method=S256 is required.");
  }
  const resource = str(src.resource) ?? deps.cfg.resourceUrl;
  if (resource !== deps.cfg.resourceUrl) return bad("invalid_target", "Unknown resource.");
  const requested = src.scope === undefined ? DEFAULT_SCOPES : parseScopes(src.scope);
  if (requested.length === 0) return bad("invalid_scope", "No supported scopes requested.");
  return {
    ok: true,
    p: { clientId: src.client_id as string, clientName: client.clientName, redirectUri, state, codeChallenge: challenge, scopes: requested, resource },
  };
}

/** GET /authorize address for these params (the page people come back to from tournmate.com). */
function authorizeUrlFor(cfg: McpConfig, p: AuthzParams): string {
  const u = new URL(cfg.publicUrl + "/authorize");
  const q: Record<string, string> = {
    response_type: "code", client_id: p.clientId, redirect_uri: p.redirectUri, state: p.state,
    code_challenge: p.codeChallenge, code_challenge_method: "S256", scope: p.scopes.join(" "), resource: p.resource,
  };
  for (const [k, v] of Object.entries(q)) if (v) u.searchParams.set(k, v);
  return u.toString();
}

function redirectWith(res: Response, uri: string, params: Record<string, string>): void {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  noStore(res);
  res.redirect(302, u.toString());
}

export async function handleAuthorizeGet(deps: OAuthDeps, req: Request, res: Response): Promise<void> {
  const check = await checkAuthz(deps, req.query as Record<string, unknown>);
  if (!check.ok) {
    if (!check.redirect) {
      res.status(400).type("html").send(errorPage(check.message));
      return;
    }
    return redirectWith(res, check.redirectUri, { error: check.error, error_description: check.description, state: check.state, iss: deps.cfg.publicUrl });
  }
  const p = check.p;
  const { html, csp } = loginPage({
    client: identifyClient(p.clientName, p.redirectUri),
    scopes: p.scopes,
    params: {
      response_type: "code",
      client_id: p.clientId,
      redirect_uri: p.redirectUri,
      state: p.state,
      code_challenge: p.codeChallenge,
      code_challenge_method: "S256",
      scope: p.scopes.join(" "),
      resource: p.resource,
    },
    firebase: { apiKey: deps.cfg.firebaseWebApiKey, authDomain: deps.cfg.firebaseAuthDomain, projectId: deps.cfg.projectId },
    authorizeUrl: authorizeUrlFor(deps.cfg, p),
    websiteUrl: deps.cfg.websiteUrl,
    accountReady: (req.query as Record<string, unknown>).account_ready === "1",
    switchAccount: (req.query as Record<string, unknown>).switch_account === "1",
  });
  noStore(res);
  res.set("Content-Security-Policy", csp);
  res.set("X-Frame-Options", "DENY");
  res.set("Referrer-Policy", "no-referrer");
  res.status(200).type("html").send(html);
}

/** Max age of the Firebase sign-in behind an approval. */
const MAX_AUTH_AGE_SEC = 15 * 60;

export async function handleAuthorizeDecision(deps: OAuthDeps, req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const check = await checkAuthz(deps, body);
  if (!check.ok) {
    if (!check.redirect) {
      res.status(400).type("html").send(errorPage(check.message));
      return;
    }
    return redirectWith(res, check.redirectUri, { error: check.error, error_description: check.description, state: check.state, iss: deps.cfg.publicUrl });
  }
  const p = check.p;
  if (body.decision !== "allow") {
    return redirectWith(res, p.redirectUri, { error: "access_denied", state: p.state, iss: deps.cfg.publicUrl });
  }
  const idToken = str(body.id_token);
  let uid: string;
  try {
    if (!idToken) throw new Error("missing");
    const v = await deps.verifyIdToken(idToken);
    if (Date.now() / 1000 - v.authTimeSec > MAX_AUTH_AGE_SEC) throw new Error("stale sign-in");
    uid = v.uid;
  } catch {
    res.status(401).type("html").send(errorPage("Your sign-in couldn't be verified or has expired."));
    return;
  }
  // No TournMate profile yet (e.g. first-time Google/Apple sign-in): connect nothing and send
  // them to finish sign-up on tournmate.com, which includes the 13+ date-of-birth check.
  if (!(await playerForUid(deps.db, uid))) {
    noStore(res);
    res.status(200).type("html").send(needsProfilePage(deps.cfg.websiteUrl, authorizeUrlFor(deps.cfg, p)));
    return;
  }
  const code = await issueCode(deps.db, {
    clientId: p.clientId, redirectUri: p.redirectUri, codeChallenge: p.codeChallenge, uid, scopes: p.scopes, resource: p.resource,
  });
  redirectWith(res, p.redirectUri, { code, state: p.state, iss: deps.cfg.publicUrl });
}

// ─── Token endpoint ─────────────────────────────────────

function tokenResponse(res: Response, accessToken: string, refreshToken: string, scopes: Scope[]): void {
  noStore(res);
  res.status(200).json({
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
    scope: scopes.join(" "),
  });
}

export async function handleToken(deps: OAuthDeps, req: Request, res: Response): Promise<void> {
  const grantType = field(req, "grant_type");
  const clientId = field(req, "client_id");
  const client = clientId ? await getClient(deps.db, clientId) : null;
  if (!client || !clientId) return oauthError(res, 401, "invalid_client", "Unknown client_id.");

  if (grantType === "authorization_code") {
    const code = field(req, "code");
    const verifier = field(req, "code_verifier");
    const redirectUri = field(req, "redirect_uri");
    if (!code || !verifier || !redirectUri) return oauthError(res, 400, "invalid_request", "code, code_verifier and redirect_uri are required.");
    const c = await consumeCode(deps.db, code);
    if (!c || c.clientId !== clientId || c.redirectUri !== redirectUri || !pkceMatches(verifier, c.codeChallenge)) {
      return oauthError(res, 400, "invalid_grant", "The code is invalid, expired, or doesn't match.");
    }
    const resource = field(req, "resource");
    if (resource && resource !== c.resource) return oauthError(res, 400, "invalid_target", "Resource mismatch.");
    const { grantId, refreshToken } = await createGrant(deps.db, { uid: c.uid, clientId, clientName: client.clientName, scopes: c.scopes });
    await touchClient(deps.db, clientId, client);
    const at = await signAccessToken(deps.cfg, { uid: c.uid, clientId, grantId, scopes: c.scopes });
    return tokenResponse(res, at, refreshToken, c.scopes);
  }

  if (grantType === "refresh_token") {
    const rt = field(req, "refresh_token");
    if (!rt) return oauthError(res, 400, "invalid_request", "refresh_token is required.");
    const r = await rotateRefreshToken(deps.db, rt, clientId);
    if (!r.ok) return oauthError(res, 400, "invalid_grant", `Refresh token ${r.reason}.`);
    // Password change / sign-out-everywhere / disabled account ends the connection.
    if (!(await deps.userStillValid(r.grant.uid, r.grant.createdAt.toMillis()))) {
      await revokeGrant(deps.db, r.grantId, "firebase_user_revoked");
      return oauthError(res, 400, "invalid_grant", "The account's sessions were revoked. Connect again.");
    }
    let scopes = r.grant.scopes;
    const narrowed = field(req, "scope");
    if (narrowed) {
      const asked = parseScopes(narrowed);
      if (asked.some((s) => !scopes.includes(s))) return oauthError(res, 400, "invalid_scope", "Can't widen scopes on refresh.");
      scopes = asked;
    }
    await touchClient(deps.db, clientId, client);
    const at = await signAccessToken(deps.cfg, { uid: r.grant.uid, clientId, grantId: r.grantId, scopes });
    return tokenResponse(res, at, r.refreshToken, scopes);
  }

  return oauthError(res, 400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
}

/** RFC 7009. Only refresh tokens are revocable here; access tokens expire within 1 hour and every request re-checks the grant. */
export async function handleRevoke(deps: OAuthDeps, req: Request, res: Response): Promise<void> {
  const token = field(req, "token");
  if (token) await revokeByRefreshToken(deps.db, token);
  noStore(res);
  res.status(200).json({});
}

export const SCOPE_DESCRIPTIONS = SCOPES;
