import { onDocumentUpdated } from "firebase-functions/v2/firestore";
import { getFirestore } from "firebase-admin/firestore";
import { notifySessionFinished } from "./onSessionJoined";

/**
 * Private sessions (private-open-play-design.md): only the Open Play
 * callables write them, so the old-app checks in onSessionJoined don't
 * apply and joins / leaves are notified by the callables. This trigger
 * only sends "Session Complete" when a session becomes completed (host
 * Finish or autoCloseSessions), like public sessions get.
 */
export const onPrivateSessionUpdated = onDocumentUpdated(
  "privateSessions/{sessionId}",
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after) return;
    if (before.status !== "completed" && after.status === "completed") {
      await notifySessionFinished(getFirestore(), event.params.sessionId, after);
    }
  },
);
