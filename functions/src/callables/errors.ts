import { HttpsError, FunctionsErrorCode } from "firebase-functions/v2/https";

/**
 * Machine-readable reasons sent in `HttpsError.details.reason`. Apps branch
 * on these; `message` is user-facing and shown as-is. Shared specs:
 * server-authority-spec.md, profile-photos-spec.md, cricket-live-contract.md,
 * racket-live-contract.md.
 */
export type FailReason =
  | "UNAUTHENTICATED"
  | "NO_PROFILE"
  | "NOT_FOUND"
  | "NOT_ORGANIZER"
  | "NOT_HOST"
  | "NOT_PARTICIPANT"
  | "SESSION_FULL"
  | "SESSION_CLOSED"
  | "SESSION_CLASH"
  | "HOST_LIMIT"
  | "GENDER_REQUIRED"
  | "GENDER_SLOT_FULL"
  | "GENDER_LOCKED"
  | "FIELDS_LOCKED"
  | "SPORT_NOT_ALLOWED"
  | "REG_CLOSED"
  | "REG_FULL"
  | "ALREADY_REGISTERED"
  | "ALREADY_ENTERED_TEAM"
  | "INVALID_SCORE"
  | "SCORE_LOCKED"
  | "DRAW_EXISTS"
  | "DRAW_LOCKED"
  | "TOO_FEW_ENTRIES"
  | "NOT_FINISHED"
  | "PHOTO_REJECTED"
  | "PHOTO_CHECK_FAILED"
  | "RATE_LIMITED"
  | "NOT_SCORER"
  | "SCORER_ACTIVE"
  | "LINEUP_LOCKED"
  | "INVALID_BALL"
  | "INNINGS_OVER"
  | "MATCH_FINISHED"
  | "INVALID_POINT"
  | "LIVE_SCORING_DISABLED"
  | "SELF_RATING"
  | "RATING_TEXT_REJECTED"
  | "RATING_CHECK_FAILED"
  | "OWN_REVIEW"
  | "PRIVATE_SESSIONS_DISABLED"
  | "NOT_INVITED"
  | "INVITE_INVALID"
  | "INVITE_RESET"
  | "REMOVED_FROM_SESSION"
  | "INVITE_LIMIT"
  | "FAMILY_DISABLED"
  | "ADULT_REQUIRED"
  | "KID_LIMIT"
  | "KID_AGE_RANGE"
  | "PARTNER_NOT_ALLOWED"
  | "KIDS_JUNIOR_ONLY"
  | "INVALID_NAME"
  | "CONSENT_REQUIRED"
  | "NOT_YOUR_KID"
  | "AGE_LOCKED"
  | "RATING_NOT_ALLOWED"
  | "UNKNOWN_METRIC"
  | "VALUE_OUT_OF_RANGE"
  | "KIDS_SESSION"
  | "KIDS_NOT_ALLOWED"
  | "NEEDS_FAMILY_ADULT"
  | "AGE_OUT_OF_RANGE"
  | "ADULTS_ONLY"
  | "COACH_LINK_INVALID"
  | "COACH_LINK_EXPIRED"
  | "COACH_LINK_STOPPED"
  | "COACH_LINK_FULL"
  | "COACH_LINK_LIMIT"
  | "COACH_NAME_LOCKED"
  | "NOTE_TEXT_REJECTED"
  | "INVALID_ARGUMENT";

/**
 * Throws `HttpsError(code, message, { reason, ...extra })`. `extra` carries
 * optional machine fields next to `reason` (e.g. `textReason` on
 * RATING_TEXT_REJECTED); older apps ignore them.
 */
export function fail(code: FunctionsErrorCode, reason: FailReason, message: string, extra?: Record<string, string>): never {
  throw new HttpsError(code, message, { ...(extra ?? {}), reason });
}
