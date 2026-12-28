import { cancelSession, createSession, finishSession, joinSession, leaveSession, updateSession } from "../callables/openPlay";
import { submitFeedback } from "../callables/feedback";
import { ratePlayer } from "../callables/ratings";
import { register } from "../callables/registrations";

/*
 * The ONLY app callables MCP tools may run (via runCallable in tools/common.ts).
 *
 * runCallable calls a callable's `.run()` directly, skipping the onCall
 * wrapper. That is intended: the MCP OAuth access token (verified in app.ts)
 * replaces the Firebase ID token and App Check. But it means:
 *  - App Check is NOT enforced for anything run this way.
 *  - The synthetic auth has only `uid` and sign_in_provider "mcp". There is no
 *    email, email_verified, phone_number or custom claims, and no rawRequest
 *    IP/headers. A callable that reads any of those gets nothing.
 *
 * Before adding a callable here, check it does not rely on App Check, on
 * auth.token fields beyond uid, or on rawRequest. Each one below was checked
 * on 2026-12-28 and reads only auth.uid. updateSession, cancelSession and
 * finishSession were checked the same way on 2026-12-28 (host check is
 * hostId === auth.uid; CALLABLE_OPTS sets no enforceAppCheck).
 */
export const MCP_CALLABLES = {
  createSession,
  updateSession,
  cancelSession,
  finishSession,
  joinSession,
  leaveSession,
  submitFeedback,
  ratePlayer,
  register,
} as const;

export type McpCallableName = keyof typeof MCP_CALLABLES;
