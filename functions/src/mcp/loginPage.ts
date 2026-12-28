import { randomBytes } from "crypto";
import { SCOPES, Scope } from "./config";
import { ClientIdentity } from "./clientTrust";

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]!));
}

/** JSON safe to embed inside a <script> block. */
function scriptJson(v: unknown): string {
  return JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

const FIREBASE_SDK = "https://www.gstatic.com/firebasejs/10.14.1";

export interface LoginPageInput {
  /** From identifyClient(): verified name or self-chosen name, plus the host the code goes to. */
  client: ClientIdentity;
  scopes: Scope[];
  /** OAuth params echoed back on the decision POST. */
  params: Record<string, string>;
  firebase: { apiKey: string; authDomain: string; projectId: string };
}

/**
 * The hosted TournMate sign-in + consent page. The user signs in with their
 * existing TournMate account (Firebase Auth web SDK, email/password or Google),
 * sees who is asking (verified badge, or a warning plus the self-chosen
 * name), the host access will be sent to in bold, the scopes in plain language and the signed-in
 * account, then Allow posts the Firebase ID token to /authorize/decision,
 * where the server verifies it with the Admin SDK. The page never sees or
 * stores a TournMate password beyond the Firebase SDK call.
 */
export function loginPage(input: LoginPageInput): { html: string; csp: string } {
  const nonce = randomBytes(16).toString("base64");
  // Browsers apply form-action to the redirect that follows the form POST, so the
  // client's return address must be allowed too or Allow/Deny silently do nothing.
  let returnOrigin = "";
  try { returnOrigin = new URL(input.params.redirect_uri ?? "").origin; } catch { returnOrigin = ""; }
  const c = input.client;
  const name = esc(c.displayName);
  const host = esc(c.redirectHost);
  const trust = c.verified
    ? `<p class="ok">&#10003; Verified app. Access will be sent to <strong>${host}</strong>.</p>`
    : c.local
      ? `<p class="warn"><strong>Unverified app on this computer.</strong> It calls itself &ldquo;${name}&rdquo;. Access will be sent to <strong>${host}</strong>. Only continue if you started this from a tool you're running yourself.</p>`
      : `<p class="warn"><strong>TournMate hasn't verified this app.</strong> It calls itself &ldquo;${name}&rdquo;, but anyone can choose that name. Access will be sent to <strong>${host}</strong>. Only allow if you recognise that address and started this connection yourself.</p>`;
  const scopeItems = input.scopes.map((s) => `<li>${esc(SCOPES[s])}</li>`).join("");
  const hidden = Object.entries(input.params)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect an app to TournMate</title>
<style nonce="${nonce}">
  body{font-family:-apple-system,system-ui,sans-serif;max-width:420px;margin:40px auto;padding:0 16px;color:#111}
  h1{font-size:20px} .card{border:1px solid #ddd;border-radius:12px;padding:16px;margin:16px 0}
  input[type=email],input[type=password]{width:100%;padding:10px;margin:6px 0;box-sizing:border-box;border:1px solid #ccc;border-radius:8px}
  button{width:100%;padding:12px;margin-top:8px;border-radius:8px;border:0;font-size:15px;cursor:pointer}
  .primary{background:#0a7d4f;color:#fff} .secondary{background:#eee;color:#111}
  .hidden{display:none} .err{color:#b00020;font-size:14px} .muted{color:#555;font-size:13px}
  .ok{background:#e8f5ee;color:#0a5c3a;border-radius:8px;padding:10px;font-size:14px}
  .warn{background:#fff4e5;color:#7a4100;border:1px solid #f0c27a;border-radius:8px;padding:10px;font-size:14px}
</style></head><body>
<h1>Connect ${c.verified ? `<strong>${name}</strong>` : "an app"} to your TournMate account</h1>
${trust}
<div id="signin" class="card">
  <p>Sign in with your TournMate account.</p>
  <input id="email" type="email" autocomplete="username" placeholder="Email">
  <input id="password" type="password" autocomplete="current-password" placeholder="Password">
  <button id="emailBtn" class="primary">Sign in</button>
  <button id="googleBtn" class="secondary">Continue with Google</button>
  <p id="err" class="err"></p>
</div>
<div id="consent" class="card hidden">
  <p>Signed in as <strong id="who"></strong></p>
  <p><strong>${c.verified ? name : host}</strong> wants to:</p>
  <ul>${scopeItems}</ul>
  ${trust}
  <p class="muted">You can disconnect at any time. The app never sees your TournMate password.</p>
  <form id="decision" method="post" action="authorize/decision">
    ${hidden}
    <input type="hidden" name="id_token" id="idToken" value="">
    <input type="hidden" name="decision" id="decisionField" value="">
    <button type="button" id="allowBtn" class="primary">Allow</button>
    <button type="button" id="denyBtn" class="secondary">Deny</button>
  </form>
  <p id="consentErr" class="err"></p>
</div>
<script nonce="${nonce}" src="${FIREBASE_SDK}/firebase-app-compat.js"></script>
<script nonce="${nonce}" src="${FIREBASE_SDK}/firebase-auth-compat.js"></script>
<script nonce="${nonce}">
  firebase.initializeApp(${scriptJson(input.firebase)});
  const auth = firebase.auth();
  auth.setPersistence(firebase.auth.Auth.Persistence.SESSION);
  const $ = (id) => document.getElementById(id);
  const showErr = (e) => { $("err").textContent = (e && e.message) ? e.message : "Sign-in failed."; };
  $("emailBtn").onclick = () => auth.signInWithEmailAndPassword($("email").value, $("password").value).catch(showErr);
  $("googleBtn").onclick = () => auth.signInWithPopup(new firebase.auth.GoogleAuthProvider()).catch(showErr);
  auth.onAuthStateChanged((u) => {
    if (!u) return;
    $("who").textContent = u.displayName || u.email || "your account";
    $("signin").classList.add("hidden");
    $("consent").classList.remove("hidden");
  });
  const submit = async (d) => {
    try {
      $("decisionField").value = d;
      if (d === "allow") $("idToken").value = await auth.currentUser.getIdToken(true);
      $("decision").submit();
    } catch (e) { $("consentErr").textContent = (e && e.message) ? e.message : "Something went wrong. Try again."; }
  };
  $("allowBtn").onclick = () => submit("allow");
  $("denyBtn").onclick = () => submit("deny");
</script>
</body></html>`;
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' https://www.gstatic.com https://apis.google.com`,
    `style-src 'nonce-${nonce}'`,
    "connect-src https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com",
    `frame-src https://${input.firebase.authDomain} https://accounts.google.com`,
    "img-src 'self' data:",
    `form-action 'self'${returnOrigin && returnOrigin !== "null" ? " " + returnOrigin : ""}`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  return { html, csp };
}

export function errorPage(message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>TournMate</title></head>
<body style="font-family:system-ui;max-width:420px;margin:40px auto"><h1>Can't connect</h1><p>${esc(message)}</p></body></html>`;
}
