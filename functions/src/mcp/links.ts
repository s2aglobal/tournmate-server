/** Public TournMate links used on the connect pages and in tool messages. */
export const APP_STORE_URL = "https://apps.apple.com/us/app/tournmate/id6765781689";
export const PLAY_STORE_URL = "https://play.google.com/store/apps/details?id=com.s2aglobal.tournmate";

/**
 * The TournMate website for this Firebase project. Sign-up must happen on the
 * website backed by the same project, or the account lands in the wrong one
 * (a dev connect page must never send people to create prod accounts).
 */
export function websiteUrlFor(projectId: string): string {
  return projectId === "tournmate-dev" ? "https://tournmate-dev.web.app" : "https://www.tournmate.com";
}

export function websiteLoginUrl(websiteUrl: string): string {
  return websiteUrl.replace(/\/+$/, "") + "/login";
}

/** Website sign-up / profile setup that sends the user back to `authorizeUrl` when done. */
export function websiteHandoffUrl(websiteUrl: string, authorizeUrl: string, mode: "signup" | "login"): string {
  const u = new URL(websiteLoginUrl(websiteUrl));
  if (mode === "signup") u.searchParams.set("mode", "signup");
  u.searchParams.set("mcp_return", authorizeUrl);
  return u.toString();
}

/** What a user (or their AI assistant) should be told when they have no TournMate profile yet. */
export function getStartedMessage(websiteUrl: string): string {
  return "This TournMate sign-in has no player profile yet. Create one for free at " + websiteLoginUrl(websiteUrl) +
    " or in the TournMate app (App Store: " + APP_STORE_URL + " · Google Play: " + PLAY_STORE_URL +
    "), then try again.";
}
