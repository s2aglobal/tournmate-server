import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import { Firestore } from "firebase-admin/firestore";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { McpConfig } from "./config";
import {
  OAuthDeps, authorizationServerMetadata, handleAuthorizeDecision, handleAuthorizeGet, handleRegister, handleRevoke, handleToken,
  protectedResourceMetadata,
} from "./oauth";
import { verifyAccessToken } from "./tokens";
import { GRANTS, GrantDoc, grantMatchesToken } from "./store";
import { buildMcpServer } from "./mcpServer";
import { clientIp, hit, LIMITS } from "./rateLimit";

export interface AppDeps extends Omit<OAuthDeps, "cfg"> {
  db: Firestore;
  getConfig: () => McpConfig;
}

function cors(res: Response): void {
  // Bearer tokens only, no cookies, so any origin may call the API endpoints.
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID");
  res.set("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
  res.set("Access-Control-Max-Age", "600");
}

function unauthorized(res: Response, cfg: McpConfig, error?: string, description?: string, scope?: string): void {
  const parts = [`resource_metadata="${cfg.publicUrl}/.well-known/oauth-protected-resource"`];
  if (error) parts.push(`error="${error}"`);
  if (description) parts.push(`error_description="${description.replace(/"/g, "'")}"`);
  if (scope) parts.push(`scope="${scope}"`);
  res.set("WWW-Authenticate", `Bearer ${parts.join(", ")}`);
  res.status(401).json({ error: error ?? "unauthorized", error_description: description ?? "Sign in to TournMate to use this connector." });
}

function rpcError(res: Response, status: number, message: string): void {
  res.status(status).json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });
}

/**
 * One HTTP handler for the MCP endpoint and its OAuth authorization server.
 *   GET  /healthz
 *   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728
 *   GET  /.well-known/oauth-authorization-server       RFC 8414
 *   POST /register                                      RFC 7591 (DCR)
 *   GET  /authorize, POST /authorize/decision           OAuth 2.1 + PKCE (S256)
 *   POST /token, POST /revoke                           RFC 7009
 *   POST /mcp (GET/DELETE -> 405; stateless)            Streamable HTTP
 */
export function createMcpApp(deps: AppDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    const cfg = deps.getConfig();
    const oauth: OAuthDeps = { db: deps.db, cfg, verifyIdToken: deps.verifyIdToken, userStillValid: deps.userStillValid };
    const path = (req.path || "/").replace(/\/+$/, "") || "/";
    res.set("X-Content-Type-Options", "nosniff");
    const ip = clientIp(req.headers as Record<string, unknown>, req.ip, cfg.trustedProxyHops);

    try {
      if (path !== "/authorize" && path !== "/authorize/decision") cors(res);
      if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
      }

      if (path === "/healthz" && req.method === "GET") {
        res.status(200).json({ ok: true });
        return;
      }
      if ((path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") && req.method === "GET") {
        res.set("Cache-Control", "private, max-age=3600"); // private: never cached at the Hosting CDN edge, so a URL change takes effect at once
        res.status(200).json(protectedResourceMetadata(cfg));
        return;
      }
      // openid-configuration is served too: when MCP_PUBLIC_URL has a path (e.g. the default
      // cloudfunctions.net/<fn> URL), MCP clients fall back to "<issuer>/.well-known/openid-configuration".
      if ((path === "/.well-known/oauth-authorization-server" || path === "/.well-known/oauth-authorization-server/mcp" ||
        path === "/.well-known/openid-configuration") && req.method === "GET") {
        res.set("Cache-Control", "private, max-age=3600"); // private: never cached at the Hosting CDN edge, so a URL change takes effect at once
        res.status(200).json(authorizationServerMetadata(cfg));
        return;
      }
      if (path === "/register" && req.method === "POST") {
        if (!(await hit(deps.db, `reg:${ip}`, LIMITS.registerPerIpPerHour, 3600))) {
          res.status(429).json({ error: "rate_limited", error_description: "Too many registrations. Try again later." });
          return;
        }
        return await handleRegister(oauth, req, res);
      }
      if (path === "/authorize" && req.method === "GET") return await handleAuthorizeGet(oauth, req, res);
      if (path === "/authorize/decision" && req.method === "POST") {
        if (!(await hit(deps.db, `auth:${ip}`, LIMITS.authPerIpPerMinute, 60))) {
          res.status(429).send("Too many attempts. Wait a minute and try again.");
          return;
        }
        return await handleAuthorizeDecision(oauth, req, res);
      }
      if (path === "/token" && req.method === "POST") {
        if (!(await hit(deps.db, `tok:${ip}`, LIMITS.authPerIpPerMinute, 60))) {
          res.status(429).json({ error: "rate_limited", error_description: "Too many requests." });
          return;
        }
        return await handleToken(oauth, req, res);
      }
      if (path === "/revoke" && req.method === "POST") {
        if (!(await hit(deps.db, `rev:${ip}`, LIMITS.authPerIpPerMinute, 60))) {
          res.status(429).json({ error: "rate_limited", error_description: "Too many requests." });
          return;
        }
        return await handleRevoke(oauth, req, res);
      }

      if (path === "/mcp") {
        if (req.method !== "POST") {
          res.set("Allow", "POST");
          return rpcError(res, 405, "This server is stateless: use POST /mcp.");
        }
        const header = req.headers.authorization ?? "";
        const m = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/.exec(header);
        if (!m) return unauthorized(res, cfg);
        let claims;
        try {
          claims = await verifyAccessToken(cfg, m[1]);
        } catch {
          return unauthorized(res, cfg, "invalid_token", "The access token is invalid or expired.");
        }
        // Revocation takes effect immediately, not only at token expiry. The grant must also
        // belong to the same user and the same client the token was issued to.
        const grant = await deps.db.collection(GRANTS).doc(claims.grantId).get();
        if (!grant.exists || !grantMatchesToken(grant.data() as Partial<GrantDoc>, claims)) {
          return unauthorized(res, cfg, "invalid_token", "This connection was revoked. Connect TournMate again.");
        }
        if (!(await hit(deps.db, `u:${claims.uid}`, LIMITS.userPerMinute, 60))) {
          res.set("Retry-After", "60");
          return rpcError(res, 429, "Too many requests. Wait a minute and try again.");
        }
        const server = buildMcpServer({ uid: claims.uid, clientId: claims.clientId, scopes: claims.scopes, db: deps.db, cfg });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => {
          void transport.close();
          void server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        return;
      }

      res.status(404).json({ error: "not_found" });
    } catch (e) {
      console.error("mcp app error", { path, err: e instanceof Error ? e.message : String(e) });
      if (!res.headersSent) res.status(500).json({ error: "server_error" });
    }
  };
}
