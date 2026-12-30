/*
 * Who is asking for access, as shown on the consent page.
 *
 * Dynamic client registration is open (MCP clients register themselves), so a
 * client's name is self-chosen and proves nothing. The consent page therefore
 * never relies on the name alone: it always shows, in bold, the host the
 * authorization code will be sent to (the redirect URI being used), and it
 * marks only the hosts below as verified. Everything else gets a warning.
 *
 * To verify another assistant, add its exact OAuth callback host here after
 * checking it in that product's own documentation.
 */
export const VERIFIED_CLIENT_HOSTS: Record<string, string> = {
  "agent.meta.ai": "Muse (Meta)",
  // Meta's Muse Connector Platform (developer portal + reviewer test sign-ins).
  "platform.muse.ai": "Muse (Meta)",
  "chatgpt.com": "ChatGPT (OpenAI)",
  "chat.openai.com": "ChatGPT (OpenAI)",
  "claude.ai": "Claude (Anthropic)",
};

export interface ClientIdentity {
  /** Label to show: the verified product name, or the client's self-chosen name. */
  displayName: string;
  /** Host the code goes to, e.g. "agent.meta.ai" or "localhost:6274". */
  redirectHost: string;
  verified: boolean;
  /** Loopback redirect: an app running on the user's own computer (e.g. MCP Inspector). */
  local: boolean;
}

export function identifyClient(clientName: string, redirectUri: string): ClientIdentity {
  let url: URL | null = null;
  try {
    url = new URL(redirectUri);
  } catch {
    url = null;
  }
  const hostname = url?.hostname.toLowerCase() ?? "";
  const redirectHost = url ? url.host.toLowerCase() : "unknown";
  const verifiedName = url?.protocol === "https:" ? VERIFIED_CLIENT_HOSTS[hostname] : undefined;
  const local = url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  return {
    displayName: verifiedName ?? clientName,
    redirectHost,
    verified: Boolean(verifiedName),
    local,
  };
}

/**
 * Registration-time name check: a client may not call itself TournMate or
 * claim to be official, and only clients redirecting to a verified host may
 * use a verified product's name. Returns a safe name.
 */
export function safeClientName(raw: unknown, redirectUris: string[]): string {
  const cleaned = typeof raw === "string"
    // eslint-disable-next-line no-control-regex
    ? raw.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim().slice(0, 80)
    : "";
  if (!cleaned) return "MCP client";
  const lower = cleaned.toLowerCase().replace(/\s+/g, "");
  if (/tourn\W*mate|official|verified/.test(lower)) return "MCP client";
  const allVerified = redirectUris.length > 0 && redirectUris.every((u) => identifyClient("", u).verified);
  const claimsKnownBrand = /muse|meta|chatgpt|openai|claude|anthropic/.test(lower);
  if (claimsKnownBrand && !allVerified) return "MCP client";
  return cleaned;
}
