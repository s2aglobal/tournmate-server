import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { getFirestore } from "firebase-admin/firestore";
import { MatchDoc } from "../types";
import { refreshMatchProgress, resultChanged } from "../services/familyMatches";

/**
 * My Family match badges: when a match finishes, or a finished result is
 * corrected or undone, recount `matches` / `wins` for the kids and family
 * adults on it (services/familyMatches.ts). No-op for everyone else.
 */
export const onMatchFamilyProgress = onDocumentWritten("matches/{matchId}", async (event) => {
  const before = event.data?.before.data() as MatchDoc | undefined;
  const after = event.data?.after.data() as MatchDoc | undefined;
  if (!resultChanged(before, after)) return;
  await refreshMatchProgress(getFirestore(), (after ?? before)!);
});
