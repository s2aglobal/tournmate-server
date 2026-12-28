import { onRequest } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { getConfig, MCP_TOKEN_SECRET } from "./config";
import { createMcpApp } from "./app";

type Handler = ReturnType<typeof createMcpApp>;
let app: Handler | null = null;

/** Built on first request: functions/src/index.ts calls initializeApp() after module imports run. */
function handler(): Handler {
  app ??= createMcpApp({
    db: getFirestore(),
    getConfig,
    verifyIdToken: async (idToken) => {
      const t = await getAuth().verifyIdToken(idToken, true);
      return { uid: t.uid, authTimeSec: t.auth_time };
    },
    userStillValid: async (uid, sinceMs) => {
      try {
        const u = await getAuth().getUser(uid);
        if (u.disabled) return false;
        const revokedAt = u.tokensValidAfterTime ? Date.parse(u.tokensValidAfterTime) : 0;
        return !(revokedAt > sinceMs);
      } catch {
        return false;
      }
    },
  });
  return app;
}

/**
 * TournMate public MCP server + OAuth authorization server, as one HTTPS
 * function (Cloud Functions v2 runs on Cloud Run). Stateless JSON responses,
 * so no long-lived SSE connections are needed.
 *
 * Secrets: only MCP_TOKEN_SECRET, injected at runtime from Secret Manager.
 * Nothing secret is in this file or in the repo.
 */
export const tournmateMcp = onRequest(
  {
    region: "us-central1",
    invoker: "public",
    secrets: [MCP_TOKEN_SECRET],
    concurrency: 80,
    memory: "512MiB",
    timeoutSeconds: 60,
    maxInstances: 20,
  },
  (req, res) => handler()(req, res),
);
