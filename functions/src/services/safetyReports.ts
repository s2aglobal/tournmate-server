import { DocumentData, Firestore, Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { currentProjectId, MailMessage, sendMail, subjectPrefix } from "./mailer";
import { formatTime } from "./feedbackEmails";
import { audienceOf } from "./familySessions";

/*
 * Safety reports (My Family slice 5, slice5-safety-analytics-spec.md).
 * `safetyReports/{id}` is server-only. Each new report is emailed to the
 * team at once (same mailer, secrets and recipient as feedback). Reports
 * are kept for SAFETY_KEEP_MS (Firestore TTL on `deleteAt`); when the
 * reporter deletes their account the reporter fields are cleared, the
 * report itself stays.
 */

export const SAFETY_REPORTS = "safetyReports";
export const SAFETY_REASONS = ["unsafe_play", "inappropriate_contact", "bullying", "wrong_age_group", "other"] as const;
export type SafetyReason = (typeof SAFETY_REASONS)[number];
export const SAFETY_REASON_LABELS: Record<SafetyReason, string> = {
  unsafe_play: "Unsafe or rough play",
  inappropriate_contact: "Inappropriate contact with a child",
  bullying: "Bullying or harassment",
  wrong_age_group: "Someone in the wrong age group",
  other: "Something else",
};
export const SAFETY_TARGETS = [
  "session", "tournament",
  // Partner search (services/partnerReports.ts).
  "partner_post", "partner_request", "partner_card", "kid_partner_request", "partner_chat",
] as const;
export type SafetyTarget = (typeof SAFETY_TARGETS)[number];
const TARGET_LABELS: Record<string, string> = {
  tournament: "Tournament",
  partner_post: "Partner post",
  partner_request: "Partner request",
  partner_card: "Kid Partner card",
  kid_partner_request: "Kid partner request",
  partner_chat: "Partner chat",
};
export const SAFETY_NOTE_MAX = 500;
export const SAFETY_DAILY_LIMIT = 5;
export const SAFETY_KEEP_MS = 365 * 24 * 3600_000;

/** Sessions with kids: Family-friendly and Kids & juniors (kids can't join the others). */
export function sessionInvolvesKids(s: DocumentData | undefined): boolean {
  const a = audienceOf(s);
  return a === "family" || a === "kids";
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function buildSafetyAlert(d: DocumentData, id: string, projectId = currentProjectId()): MailMessage {
  const reason = (SAFETY_REASONS as readonly string[]).includes(d.reason) ? (d.reason as SafetyReason) : "other";
  const created = d.createdAt instanceof Timestamp ? d.createdAt.toDate() : null;
  const rows: [string, string][] = [
    ["Reason", SAFETY_REASON_LABELS[reason]],
    ["Note", typeof d.note === "string" && d.note ? d.note : "(none)"],
    ["About", `${TARGET_LABELS[d.targetType as string] ?? (d.isPrivate ? "Private session" : "Open Play session")}: ${d.targetTitle ?? "(untitled)"} (${d.targetId})`],
    ["Kids involved", d.involvesKids ? `yes (${d.kidCount ?? 0} kid${d.kidCount === 1 ? "" : "s"} in it)` : "no"],
    ["Host / organizer uid", d.hostUid ?? "unknown"],
    ["Reporter", d.reporterPlayerId ? `${d.reporterName ?? "(no name)"} (${d.reporterPlayerId})` : "unknown"],
    ["Reporter is a parent here", d.reporterHasKidThere ? "yes" : "no"],
    ["App", `${d.appPlatform ?? "unknown"} ${d.appVersion ?? ""}`.trim()],
    ["Time", formatTime(created)],
    ["Report id", id],
    ["Project", projectId],
  ];
  const kidTag = d.involvesKids ? " [kids]" : "";
  return {
    subject: `${subjectPrefix(projectId)} Safety report${kidTag}: ${SAFETY_REASON_LABELS[reason]}`,
    text: rows.map(([k, v]) => `${k}: ${v}`).join("\n"),
    html: `<table cellpadding="4">${rows.map(([k, v]) =>
      `<tr><td><b>${k}</b></td><td>${esc(v).replace(/\n/g, "<br>")}</td></tr>`).join("")}</table>`,
  };
}

/** Emails a new report once, then stamps `alertedAt`. Idempotent and never throws. */
export async function alertOnSafetyReport(db: Firestore, id: string): Promise<boolean> {
  try {
    const ref = db.collection(SAFETY_REPORTS).doc(id);
    const d = (await ref.get()).data();
    if (!d || d.alertedAt) return false;
    if (!(await sendMail(buildSafetyAlert(d, id)))) return false;
    await ref.update({ alertedAt: Timestamp.now() });
    return true;
  } catch (e) {
    logger.error("safety report alert failed", { id, error: e });
    return false;
  }
}

/** Account deletion: keep the reports (safety record), drop who sent them. Returns how many changed. */
export async function forgetSafetyReporter(db: Firestore, uid: string): Promise<number> {
  let n = 0;
  for (;;) {
    const snap = await db.collection(SAFETY_REPORTS).where("reporterUid", "==", uid).limit(400).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach((doc) => batch.update(doc.ref, {
      reporterUid: null, reporterPlayerId: null, reporterName: null, reporterDeleted: true,
    }));
    await batch.commit();
    n += snap.size;
  }
  return n;
}
