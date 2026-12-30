import { defineSecret, defineString } from "firebase-functions/params";
import { websiteUrlFor } from "./links";

/*
 * MCP server configuration.
 *
 * NO SECRET VALUES LIVE IN THIS REPO.
 * - MCP_TOKEN_SECRET is a Firebase secret (Google Secret Manager). Set it once with
 *   `firebase functions:secrets:set MCP_TOKEN_SECRET` (see MCP_README.md). Locally it
 *   comes from functions/.secret.local (gitignored), never from a committed file.
 * - The other values are plain config read from functions/.env.<projectId> (gitignored);
 *   only functions/.env.example (placeholders) is committed.
 */

/** HMAC key (>= 32 random bytes) that signs MCP access tokens. Secret Manager only. */
export const MCP_TOKEN_SECRET = defineSecret("MCP_TOKEN_SECRET");

/** Public origin the MCP + OAuth endpoints are served from, e.g. https://mcp.tournmate.com (no trailing slash). */
export const MCP_PUBLIC_URL = defineString("MCP_PUBLIC_URL", {
  description: "Public HTTPS origin of the MCP server (no trailing slash)",
});

/** Base for deep links into the apps, e.g. https://tournmate.com/app */
export const MCP_APP_LINK_BASE = defineString("MCP_APP_LINK_BASE", {
  description: "Universal link / app link base for deep links",
});

/** Firebase web config used by the hosted sign-in page (kept out of the repo per owner policy). */
export const MCP_FIREBASE_WEB_API_KEY = defineString("MCP_FIREBASE_WEB_API_KEY", {
  description: "Firebase Web API key for the sign-in page",
});
export const MCP_FIREBASE_AUTH_DOMAIN = defineString("MCP_FIREBASE_AUTH_DOMAIN", {
  description: "Firebase auth domain for the sign-in page",
});

/**
 * How many proxies of ours sit in front of Cloud Run and append to X-Forwarded-For.
 * 0 when clients call the run.app URL directly; 1 when the public URL is served through
 * Firebase Hosting (it appends its own address). Used only for per-IP rate limits.
 */
export const MCP_TRUSTED_PROXY_HOPS = defineString("MCP_TRUSTED_PROXY_HOPS", {
  description: "Proxies in front of Cloud Run that append to X-Forwarded-For (0 direct, 1 via Firebase Hosting)",
  default: "0",
});

export interface McpConfig {
  publicUrl: string;
  resourceUrl: string;
  appLinkBase: string;
  tokenSecret: string;
  firebaseWebApiKey: string;
  firebaseAuthDomain: string;
  projectId: string;
  trustedProxyHops: number;
  /** TournMate website for this project (sign-up hand-off), derived from projectId. */
  websiteUrl: string;
}

let override: Partial<McpConfig> | null = null;

/** Tests only. */
export function setConfigForTests(c: Partial<McpConfig> | null): void {
  override = c;
}

function stripSlash(s: string): string {
  return s.replace(/\/+$/, "");
}

/** 0..2, anything else -> 0. */
export function parseHops(raw: string): number {
  const n = Number.parseInt(String(raw).trim(), 10);
  return Number.isInteger(n) && n >= 0 && n <= 2 ? n : 0;
}

export function getConfig(): McpConfig {
  const read = <T>(f: () => T, fallback: T): T => {
    try {
      return f();
    } catch {
      return fallback;
    }
  };
  const publicUrl = stripSlash(override?.publicUrl ?? read(() => MCP_PUBLIC_URL.value(), ""));
  const cfg: McpConfig = {
    publicUrl,
    resourceUrl: override?.resourceUrl ?? `${publicUrl}/mcp`,
    appLinkBase: stripSlash(override?.appLinkBase ?? read(() => MCP_APP_LINK_BASE.value(), "")),
    tokenSecret: override?.tokenSecret ?? read(() => MCP_TOKEN_SECRET.value(), ""),
    firebaseWebApiKey: override?.firebaseWebApiKey ?? read(() => MCP_FIREBASE_WEB_API_KEY.value(), ""),
    firebaseAuthDomain: override?.firebaseAuthDomain ?? read(() => MCP_FIREBASE_AUTH_DOMAIN.value(), ""),
    projectId: override?.projectId ?? process.env.GCLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT ?? "",
    trustedProxyHops: override?.trustedProxyHops ?? parseHops(read(() => MCP_TRUSTED_PROXY_HOPS.value(), "0")),
    websiteUrl: "",
  };
  cfg.websiteUrl = stripSlash(override?.websiteUrl ?? websiteUrlFor(cfg.projectId));
  if (!cfg.publicUrl.startsWith("https://") && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(cfg.publicUrl)) {
    throw new Error("MCP_PUBLIC_URL must be an https:// origin (http://localhost allowed for local testing).");
  }
  if (Buffer.byteLength(cfg.tokenSecret, "utf8") < 32) {
    throw new Error("MCP_TOKEN_SECRET is missing or shorter than 32 bytes.");
  }
  return cfg;
}

// ─── Scopes ─────────────────────────────────────────────

export const SCOPES = {
  "profile:read": "See your profile, skill level, and activity",
  "profile:write": "Update your profile preferences",
  "openplay:read": "See open-play sessions near you",
  "openplay:write": "Host and join open-play sessions",
  "tournaments:read": "See tournaments and your entries",
  "tournaments:write": "Host tournaments and enter you in them",
  "courts:read": "See nearby courts and availability",
  "feedback:write": "Send feedback and rate players you played with",
} as const;

export type Scope = keyof typeof SCOPES;
export const ALL_SCOPES = Object.keys(SCOPES) as Scope[];
export const DEFAULT_SCOPES: Scope[] = ["profile:read", "openplay:read", "tournaments:read", "courts:read"];

export function parseScopes(raw: unknown): Scope[] {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  const out = new Set<Scope>();
  for (const s of raw.trim().split(/\s+/)) {
    if ((ALL_SCOPES as string[]).includes(s)) out.add(s as Scope);
  }
  return [...out];
}

// Muse's connector platform requires access tokens that last at least an hour.
// Revocation is still immediate: every request re-checks the grant in Firestore.
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const REFRESH_TOKEN_TTL_DAYS = 30;
export const AUTH_CODE_TTL_SECONDS = 120;
