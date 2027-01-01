import { initializeApp } from "firebase-admin/app";

// ─── Firebase Admin Init ────────────────────────────────
// The legacy REST `api` function (Express) was removed (player privacy S8):
// no app called it, and its players route was an email-enumeration path.
initializeApp();

// ─── Firestore Triggers ─────────────────────────────────
export { onTournamentCreated } from "./triggers/onTournamentCreated";
export { onTournamentCancelled } from "./triggers/onTournamentCancelled";
export { onRegistrationCreated } from "./triggers/onRegistrationCreated";
export { onRegistrationDeleted } from "./triggers/onRegistrationDeleted";
export { onMatchFinished } from "./triggers/onMatchFinished";
export { onMatchFamilyProgress } from "./triggers/onMatchFamilyProgress";
export { onPlaySessionCreated } from "./triggers/onPlaySessionCreated";
export { onSessionJoined } from "./triggers/onSessionJoined";
export { onPrivateSessionUpdated } from "./triggers/onPrivateSessionUpdated";
export { onMatchWritten } from "./triggers/onMatchWritten";
export { onRegistrationWrittenStandings } from "./triggers/onRegistrationWrittenStandings";
export { onRegistrationWrittenMemberUids, onMatchWrittenMemberUids } from "./triggers/memberUids";
export { onPlayerWritten } from "./triggers/onPlayerWritten";

// ─── Callables (server authority) ───────────────────────
export { createSession, updateSession, joinSession, leaveSession, cancelSession, finishSession, deleteSession } from "./callables/openPlay";
export {
  previewInvite, joinByInvite, resetInviteLink, listCoPlayers, invitePlayers, removeSessionPlayer,
} from "./callables/privateSessions";
export { setGender, setProfilePhoto, removeProfilePhoto } from "./callables/profile";
export { deleteAccount } from "./callables/account";
export { addKid, updateKid, removeKid, setPinned } from "./callables/family";
export {
  createCoachLink, listCoachLinks, stopCoachLink, previewCoachLink, sendCoachNote, reviewCoachNote,
} from "./callables/coachNotes";
export { reportSafetyConcern } from "./callables/safetyReports";
// Partner search (flag off: config/app.partners / kidPartners + pilot uids).
export {
  partnerStatus, suggestEvents, addExternalEvent, createPartnerPost, listPartnerPosts, getPartnerPost, myPartnerActivity,
  sendPartnerRequest, respondPartnerRequest, withdrawPartnerRequest, closePartnerPost, previewPartnerShare, blockPartnerUser,
  listPartnerChat, sendPartnerChatMessage, closePartnerChat,
} from "./callables/partners";
export {
  getPartnerCard, upsertPartnerCard, setPartnerVisibility, addPartnerResult, removePartnerResult, addLookingFor, closeLookingFor,
  searchKidPartners, getKidPartnerCard, sendKidPartnerRequest, respondKidPartnerRequest, withdrawKidPartnerRequest,
  listKidPartnerActivity,
} from "./callables/kidPartners";
export { dailyPartnerJobs } from "./triggers/partnerJobs";
export { onSafetyReportCreated } from "./triggers/safetyReports";
export { logActivity, editActivity, deleteActivity, setGoal } from "./callables/familyActivity";
export { findPlayerByContact, updatePrivateProfile } from "./callables/playerPrivate";
export { submitFeedback } from "./callables/feedback";
export { ratePlayer, deleteRating, reportRating } from "./callables/ratings";
export { onRatingCreated } from "./triggers/onRatingCreated";
export { ratingReportDigest } from "./triggers/ratingReportEmails";
export { onFeedbackCreated, feedbackDailyDigest } from "./triggers/feedbackEmails";
export { orphanAccountSweep } from "./triggers/orphanAccountSweep";
export { register, withdraw, joinAsPartner, changePartner, updateRoster, setRoles, previewEntry } from "./callables/registrations";
export { generateDraw, advanceRound, resetDraw, generateRandomPairs, createManualMatches } from "./callables/draw";
export { submitScore, confirmScore, disputeScore, resolveDispute } from "./callables/scores";
export { setTournamentAwards } from "./callables/awards";
export {
  setLineup, startScoring, setToss, startInnings, recordBall, undoBall, setRevisedTarget, endInnings, abandonMatch,
  finishLiveMatch, stopLiveScoring,
} from "./callables/cricketLive";
export { startRacketScoring, recordPoint, undoPoint, setServer, finishRacketMatch } from "./callables/racketLive";

// ─── Scheduled Jobs ─────────────────────────────────────
export { hourlyCleanup, dailyReminders, spamCleanup } from "./triggers/scheduledJobs";
export { autoDrawJob } from "./triggers/autoDrawJob";
export { autoCloseSessions } from "./triggers/autoCloseSessions";
export { photoUploadSweep } from "./triggers/photoUploadSweep";

// ─── Muse / MCP server (public remote MCP + OAuth) ──────
export { tournmateMcp } from "./mcp";

