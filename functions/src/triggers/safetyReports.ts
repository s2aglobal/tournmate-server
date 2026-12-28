import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { getFirestore } from "firebase-admin/firestore";
import { FEEDBACK_SMTP_PASS, FEEDBACK_SMTP_USER } from "../services/mailer";
import { alertOnSafetyReport } from "../services/safetyReports";

/** Every safety report is emailed to the team right away. */
export const onSafetyReportCreated = onDocumentCreated(
  { document: "safetyReports/{id}", region: "us-central1", secrets: [FEEDBACK_SMTP_USER, FEEDBACK_SMTP_PASS] },
  async (event) => {
    await alertOnSafetyReport(getFirestore(), event.params.id);
  });
