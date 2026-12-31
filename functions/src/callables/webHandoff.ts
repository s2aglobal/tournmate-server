import { onCall } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { logger } from "firebase-functions/v2";
import { CALLABLE_OPTS, dataOf, requireUid } from "./shared";
import { fail } from "./errors";
import { countRate, rateSubject } from "../services/privateSessions";
import { firestoreHandoffStore, issueHandoff, maskEmail, redeemHandoff } from "../services/webHandoff";
import { webBase } from "../services/stripeBilling";

const HOUR_MS = 60 * 60 * 1000;
const ALLOWED_PATHS = ["/premium"];

/**
 * createWebHandoff({ path? }) -> { url, code, accountHint, expiresAt }
 * Signed-in app user only. `url` opens the website already signed in as the
 * same account (path defaults to /premium; only allow-listed paths).
 */
export const createWebHandoff = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = (req.data && typeof req.data === "object" && !Array.isArray(req.data)) ? req.data as Record<string, unknown> : {};
  const path = typeof d.path === "string" ? d.path : "/premium";
  if (!ALLOWED_PATHS.includes(path)) fail("invalid-argument", "INVALID_ARGUMENT", "That page can't be opened this way.");
  const db = getFirestore();
  await countRate(db, uid, "webHandoff", 20, HOUR_MS, "Too many tries. Please wait a bit and try again.");
  const { code, expiresAtMs } = await issueHandoff(firestoreHandoffStore(db), uid);
  const accountHint = maskEmail(req.auth?.token?.email as string | undefined);
  const params = new URLSearchParams({ handoff: code });
  if (accountHint) params.set("account", accountHint);
  return { url: `${webBase()}${path}?${params.toString()}`, code, accountHint, expiresAt: expiresAtMs };
});

/**
 * redeemWebHandoff({ code }) -> { token }
 * No sign-in needed (the code is the proof). Deletes the code, then returns a
 * Firebase custom token for its uid. Needs the Functions service account to
 * have "Service Account Token Creator" (iam.serviceAccounts.signBlob).
 */
export const redeemWebHandoff = onCall(CALLABLE_OPTS, async (req) => {
  const code = dataOf(req).code;
  const db = getFirestore();
  await countRate(db, rateSubject(null, req.rawRequest?.ip), "webHandoffRedeem", 30, HOUR_MS,
    "Too many tries. Please sign in instead.");
  const result = await redeemHandoff(firestoreHandoffStore(db), code);
  if (!result.ok) {
    fail("failed-precondition", "HANDOFF_INVALID", "This link has expired. Please sign in to continue.");
  }
  try {
    const user = await getAuth().getUser(result.uid);
    if (user.disabled) fail("failed-precondition", "HANDOFF_INVALID", "This link has expired. Please sign in to continue.");
  } catch (err) {
    if ((err as { code?: string }).code === "auth/user-not-found") {
      fail("failed-precondition", "HANDOFF_INVALID", "This link has expired. Please sign in to continue.");
    }
    throw err;
  }
  const token = await getAuth().createCustomToken(result.uid, { via: "app_handoff" });
  logger.info("webHandoff: redeemed", { uid: result.uid });
  return { token };
});
