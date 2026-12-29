/** Public TournMate links used on the connect pages and in tool messages. */
export const APP_STORE_URL = "https://apps.apple.com/us/app/tournmate/id6765781689";
export const PLAY_STORE_URL = "https://play.google.com/store/apps/details?id=com.s2aglobal.tournmate";
export const WEBSITE_LOGIN_URL = "https://www.tournmate.com/login";

/** Website sign-up / profile setup that sends the user back to `authorizeUrl` when done. */
export function websiteHandoffUrl(authorizeUrl: string, mode: "signup" | "login"): string {
  const u = new URL(WEBSITE_LOGIN_URL);
  if (mode === "signup") u.searchParams.set("mode", "signup");
  u.searchParams.set("mcp_return", authorizeUrl);
  return u.toString();
}

/** What a user (or their AI assistant) should be told when they have no TournMate profile yet. */
export const GET_STARTED_MESSAGE =
  "This TournMate sign-in has no player profile yet. Create one for free at " + WEBSITE_LOGIN_URL +
  " or in the TournMate app (App Store: " + APP_STORE_URL + " · Google Play: " + PLAY_STORE_URL +
  "), then try again.";
