import { randomBytes } from "crypto";
import { SCOPES, Scope } from "./config";
import { ClientIdentity } from "./clientTrust";
import { APP_STORE_URL, PLAY_STORE_URL, websiteHandoffUrl } from "./links";

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]!));
}

/** JSON safe to embed inside a <script> block. */
function scriptJson(v: unknown): string {
  return JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

/** TournMate app icon (96px), inline so the page needs no extra file on any host. */
const ICON_DATA_URI = "data:image/png;base64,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";

const FIREBASE_SDK = "https://www.gstatic.com/firebasejs/10.14.1";

export interface LoginPageInput {
  /** From identifyClient(): verified name or self-chosen name, plus the host the code goes to. */
  client: ClientIdentity;
  scopes: Scope[];
  /** OAuth params echoed back on the decision POST. */
  params: Record<string, string>;
  firebase: { apiKey: string; authDomain: string; projectId: string };
  /** This page's own address (GET /authorize with the same params), so tournmate.com can send people back. */
  authorizeUrl: string;
  /** TournMate website for this project (sign-up hand-off). */
  websiteUrl: string;
  /** Set when the user just came back from creating their account on tournmate.com. */
  accountReady?: boolean;
  /** Set by "Use a different account": sign out any remembered login before showing the page. */
  switchAccount?: boolean;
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
    ? `<div class="trust ok"><span class="trust-icon">&#10003;</span><div><strong>Verified app.</strong> Access will be sent to <strong>${host}</strong>.</div></div>`
    : c.local
      ? `<div class="trust warn"><span class="trust-icon">!</span><div><strong>Unverified app on this computer.</strong> It calls itself &ldquo;${name}&rdquo;. Access will be sent to <strong>${host}</strong>. Only continue if you started this from a tool you're running yourself.</div></div>`
      : `<div class="trust warn"><span class="trust-icon">!</span><div><strong>TournMate hasn't verified this app.</strong> It calls itself &ldquo;${name}&rdquo;, but anyone can choose that name. Access will be sent to <strong>${host}</strong>. Only allow if you recognise that address and started this connection yourself.</div></div>`;
  const scopeItems = input.scopes.map((s) => `<li><span class="tick">&#10003;</span>${esc(SCOPES[s])}</li>`).join("");
  const hidden = Object.entries(input.params)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#0F172A">
<title>Connect an app to TournMate</title>
<style nonce="${nonce}">
  :root{--purple:#7D38ED;--purple-light:#9B5FFF;--purple-dark:#6620CC;--navy:#0F172A;--g50:#F8FAFC;--g100:#F1F5F9;--g200:#E2E8F0;--g400:#94A3B8;--g500:#64748B;--g600:#475569;--g800:#1E293B;--danger:#EF4444}
  *,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
  body{font-family:-apple-system,BlinkMacSystemFont,'SF Pro Display','Segoe UI',Roboto,sans-serif;color:var(--g800);background:var(--g50);line-height:1.55;-webkit-font-smoothing:antialiased;min-height:100vh;display:flex;flex-direction:column;align-items:center;padding:40px 20px 32px}
  body::before{content:'';position:fixed;top:-220px;left:50%;transform:translateX(-50%);width:760px;height:520px;background:radial-gradient(ellipse,rgba(125,56,237,.14) 0%,transparent 70%);pointer-events:none;z-index:0}
  .wrap{position:relative;z-index:1;width:100%;max-width:440px}
  .brand{display:flex;align-items:center;justify-content:center;margin-bottom:22px;font-weight:700;font-size:1.2rem;color:var(--navy);letter-spacing:-.02em}
  .brand img{width:36px;height:36px;border-radius:8px;margin-right:10px}
  .card{background:#fff;border-radius:24px;padding:48px 40px;box-shadow:0 4px 24px rgba(0,0,0,.06),0 1px 4px rgba(0,0,0,.04)}
  h1{font-size:1.6rem;font-weight:800;color:var(--navy);letter-spacing:-.03em;line-height:1.2;text-align:center;margin-bottom:8px}
  h1 strong{background:linear-gradient(135deg,var(--purple),var(--purple-light));-webkit-background-clip:text;background-clip:text;color:transparent}
  .sub{font-size:.95rem;color:var(--g500);text-align:center;margin-bottom:24px}
  .trust{display:flex;align-items:flex-start;border-radius:14px;padding:14px 16px;font-size:.88rem;line-height:1.5;margin-bottom:24px}
  .trust-icon{flex:none;width:22px;height:22px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:.8rem;font-weight:800;color:#fff;margin-top:1px;margin-right:12px}
  .trust.ok{background:#ECFDF3;color:#166534}.trust.ok .trust-icon{background:#22C55E}
  .trust.warn{background:#FFF8EB;color:#7A4100;border:1px solid #F5D29A}.trust.warn .trust-icon{background:#F59E0B}
  label{display:block;font-size:.85rem;font-weight:600;color:var(--g600);margin-bottom:6px}
  .field{margin-bottom:16px}
  input[type=email],input[type=password]{width:100%;padding:12px 16px;border:1.5px solid var(--g200);border-radius:12px;font-size:.95rem;font-family:inherit;color:var(--navy);background:#fff;outline:none;transition:border-color .2s,box-shadow .2s}
  input[type=email]:focus,input[type=password]:focus{border-color:var(--purple);box-shadow:0 0 0 3px rgba(125,56,237,.1)}
  input::placeholder{color:var(--g400)}
  button{width:100%;font-family:inherit;cursor:pointer;transition:transform .2s,box-shadow .2s,background .2s,border-color .2s}
  .primary{padding:14px 24px;border:none;border-radius:12px;background:var(--purple);color:#fff;font-size:1rem;font-weight:600}
  .primary:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 4px 20px rgba(125,56,237,.3)}
  .secondary{margin-top:10px;padding:12px 24px;border:1.5px solid var(--g200);border-radius:12px;background:#fff;color:var(--navy);font-size:.95rem;font-weight:600;display:-webkit-box;-webkit-box-pack:center;-webkit-box-align:center;display:flex;align-items:center;justify-content:center;text-align:center}
  .secondary:hover:not(:disabled){border-color:var(--g400);background:var(--g50)}
  .secondary svg{width:20px;height:20px;margin-right:10px;flex:none}
  button:disabled{opacity:.45;cursor:not-allowed}
  .linkbtn{width:auto;background:none;border:none;color:var(--purple);font-size:.85rem;font-weight:600;padding:4px 0}.linkbtn:hover{color:var(--purple-dark)}
  .who .linkbtn{margin-left:12px;flex:none}
  .center{text-align:center;margin-top:12px}
  .alert{padding:12px 16px;border-radius:12px;font-size:.85rem;font-weight:500;margin-bottom:20px}
  .alert.error{background:rgba(239,68,68,.08);color:var(--danger)}
  .alert.success{background:rgba(34,197,94,.08);color:#16A34A}
  input.invalid{border-color:var(--danger)}
  .divider{display:flex;align-items:center;margin:24px 0}
  .divider span{margin:0 16px}
  .divider::before,.divider::after{content:'';flex:1;height:1px;background:var(--g200)}
  .divider span{font-size:.8rem;color:var(--g400);font-weight:500;text-transform:uppercase}
  .who{display:flex;align-items:center;background:var(--g100);border-radius:14px;padding:12px 14px;margin-bottom:22px;font-size:.88rem;color:var(--g500)}
  .avatar{flex:none;margin-right:12px;width:36px;height:36px;border-radius:50%;background:linear-gradient(135deg,var(--purple),var(--purple-light));color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700}
  .who strong{display:block;color:var(--navy);font-size:.95rem;word-break:break-all}
  .asks{font-size:.95rem;color:var(--navy);margin-bottom:12px}
  ul.scopes{list-style:none;margin-bottom:22px}
  ul.scopes li{display:flex;align-items:flex-start;padding:9px 0;border-bottom:1px solid var(--g100);font-size:.93rem;color:var(--g800)}
  ul.scopes li:last-child{border-bottom:0}
  .tick{flex:none;margin-right:12px;width:22px;height:22px;border-radius:50%;background:rgba(125,56,237,.1);color:var(--purple);display:flex;align-items:center;justify-content:center;font-size:.72rem;font-weight:800;margin-top:1px}
  .hidden{display:none}
  .secondary+.secondary{margin-top:12px}
  .newuser{margin-top:22px;padding-top:18px;border-top:1px solid var(--g100);text-align:center;font-size:.9rem;color:var(--g500)}
  .newuser a{color:var(--purple);font-weight:600;text-decoration:none}.newuser a:hover{text-decoration:underline}
  .newuser .stores{display:block;margin-top:6px;font-size:.82rem}
  .muted{color:var(--g500);font-size:.82rem;text-align:center;margin:4px 0 18px}
  footer{position:relative;z-index:1;margin-top:24px;font-size:.8rem;color:var(--g400);text-align:center}
  footer a{color:var(--g500);text-decoration:none;margin:0 6px}footer a:hover{color:var(--purple)}
  @media (max-width:480px){.card{padding:32px 22px;border-radius:20px}h1{font-size:1.4rem}body{padding-top:28px}}
</style></head><body>
<div class="wrap">
<div class="brand"><img src="${ICON_DATA_URI}" alt="" width="36" height="36">TournMate</div>
<div class="card">
<h1>Connect ${c.verified ? `<strong>${name}</strong>` : "an app"} to your TournMate account</h1>
<p class="sub" id="subtitle">Sign in to continue.</p>
${trust}
<div id="alert" class="alert hidden" role="alert" aria-live="polite"></div>
<div id="signin">
  <button id="googleBtn" class="secondary" type="button"><svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.6 5.4 2.6 13.3l7.9 6.1C12.4 13.7 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.7 6c4.5-4.2 6.9-10.3 6.9-17.7z"/><path fill="#FBBC05" d="M10.5 28.6c-.5-1.4-.8-3-.8-4.6s.3-3.2.8-4.6l-7.9-6.1C1 16.6 0 20.2 0 24s1 7.4 2.6 10.7l7.9-6.1z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.7-6c-2.2 1.5-5 2.3-8.2 2.3-6.3 0-11.6-4.2-13.5-9.9l-7.9 6.1C6.6 42.6 14.6 48 24 48z"/></svg>Continue with Google</button>
  <button id="appleBtn" class="secondary" type="button"><svg viewBox="0 0 24 24" aria-hidden="true" fill="#0F172A"><path d="M17.05 20.28c-.98.95-2.05.88-3.08.4-1.09-.5-2.08-.48-3.24 0-1.44.62-2.2.44-3.06-.4C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.93 3.57-.84 1.51.12 2.65.72 3.4 1.8-3.12 1.87-2.38 5.98.48 7.13-.57 1.5-1.31 2.99-2.54 4.09zM12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.32 2.32-2.11 4.45-3.74 4.25z"/></svg>Continue with Apple</button>
  <div class="divider"><span>or</span></div>
  <div class="field"><label for="email">Email</label><input id="email" type="email" autocomplete="username" placeholder="you@example.com"></div>
  <div class="field"><label for="password">Password</label><input id="password" type="password" autocomplete="current-password" placeholder="Your TournMate password"></div>
  <button id="emailBtn" class="primary" type="button">Log In</button>
  <div class="center"><button id="forgotBtn" class="linkbtn" type="button">Forgot password?</button></div>
  <div class="newuser">New to TournMate? <a href="${esc(websiteHandoffUrl(input.websiteUrl, input.authorizeUrl, "signup"))}">Create an account</a>
    <span class="stores">or get the app: <a href="${APP_STORE_URL}">App Store</a> &middot; <a href="${PLAY_STORE_URL}">Google Play</a></span></div>
</div>
<div id="consent" class="hidden">
  <div class="who"><span class="avatar" id="avatar">T</span><div style="flex:1;min-width:0">Signed in as<strong id="who"></strong></div><button id="switchBtn" class="linkbtn" type="button">Not you?</button></div>
  <p class="asks"><strong>${c.verified ? name : host}</strong> wants to:</p>
  <ul class="scopes">${scopeItems}</ul>
  <p class="muted">You can disconnect at any time. The app never sees your TournMate password.</p>
  <form id="decision" method="post" action="authorize/decision">
    ${hidden}
    <input type="hidden" name="id_token" id="idToken" value="">
    <input type="hidden" name="decision" id="decisionField" value="">
    <button type="button" id="allowBtn" class="primary">Allow</button>
    <button type="button" id="denyBtn" class="secondary">Deny</button>
  </form>
</div>
</div>
<footer><a href="https://www.tournmate.com/privacy">Privacy</a>&middot;<a href="https://www.tournmate.com/terms">Terms</a>&middot;<a href="https://www.tournmate.com/mcp/">Help</a></footer>
</div>
<script nonce="${nonce}" src="${FIREBASE_SDK}/firebase-app-compat.js"></script>
<script nonce="${nonce}" src="${FIREBASE_SDK}/firebase-auth-compat.js"></script>
<script nonce="${nonce}">
  const $ = (id) => document.getElementById(id);
  const alertBox = $("alert");
  const say = (msg, kind) => { alertBox.textContent = msg || ""; alertBox.className = "alert " + (kind || "error") + (msg ? "" : " hidden"); };
  const clear = () => { say(""); $("email").classList.remove("invalid"); $("password").classList.remove("invalid"); };
  const signInButtons = ["emailBtn", "googleBtn", "appleBtn", "forgotBtn"];
  const setBusy = (ids, busy, label) => {
    ids.forEach((id) => { $(id).disabled = busy; });
    if (label) $(label[0]).textContent = busy ? "Please wait..." : label[1];
  };
  // Same wording as the tournmate.com login page.
  const friendly = (e) => {
    const m = String((e && (e.code || e.message)) || "");
    if (/user-not-found|wrong-password|invalid-credential|invalid-login-credentials/.test(m)) return "Invalid email or password. Please check and try again.";
    if (/too-many-requests/.test(m)) return "Too many attempts. Please wait a moment and try again.";
    if (/invalid-email/.test(m)) return "Please enter a valid email address.";
    if (/user-disabled/.test(m)) return "This account has been disabled. Contact contact@s2agloballlc.com for help.";
    if (/network-request-failed/.test(m)) return "Network error. Please check your internet connection.";
    if (/operation-not-allowed/.test(m)) return "This sign-in method isn't available right now. Try another way to sign in.";
    return "Something went wrong. Please try again.";
  };
  const dismissed = (e) => /popup-closed|cancelled-popup-request|user-cancelled/.test(String((e && (e.code || e.message)) || ""));
  if (typeof firebase === "undefined") {
    say("Couldn't load sign-in. Check your internet connection and refresh this page.");
    signInButtons.forEach((id) => { $(id).disabled = true; });
  } else {
  firebase.initializeApp(${scriptJson(input.firebase)});
  const auth = firebase.auth();
  auth.setPersistence(firebase.auth.Auth.Persistence.SESSION);
  // The server rejects approvals more than 15 minutes after sign-in; ask again a little before that.
  const MAX_SIGNIN_AGE_MS = 14 * 60 * 1000;
  const showSignIn = (msg, kind) => {
    $("consent").classList.add("hidden");
    $("signin").classList.remove("hidden");
    $("subtitle").textContent = "Sign in to continue.";
    setBusy(["allowBtn", "denyBtn", "switchBtn"], false, ["allowBtn", "Allow"]);
    say(msg || "", kind);
  };
  $("emailBtn").onclick = async () => {
    clear();
    const email = $("email").value.trim(), password = $("password").value;
    if (!email || !password) {
      if (!email) $("email").classList.add("invalid");
      if (!password) $("password").classList.add("invalid");
      say("Please fill in all fields.");
      return;
    }
    setBusy(signInButtons, true, ["emailBtn", "Log In"]);
    try { await auth.signInWithEmailAndPassword(email, password); }
    catch (e) {
      const msg = friendly(e);
      if (/email or password/.test(msg)) { $("password").classList.add("invalid"); $("password").value = ""; }
      if (/valid email/.test(msg)) $("email").classList.add("invalid");
      say(msg);
    }
    finally { setBusy(signInButtons, false, ["emailBtn", "Log In"]); }
  };
  ["email", "password"].forEach((id) => $(id).addEventListener("keydown", (e) => { if (e.key === "Enter" && !$("emailBtn").disabled) $("emailBtn").click(); }));
  $("googleBtn").onclick = async () => {
    clear();
    setBusy(signInButtons, true);
    try { await auth.signInWithPopup(new firebase.auth.GoogleAuthProvider()); }
    catch (e) {
      if (/popup-blocked/.test(String(e && (e.code || e.message)))) say("Your browser blocked the Google sign-in window. Allow pop-ups for this page and try again.");
      else if (!dismissed(e)) say("Google sign-in failed. Please try again.");
    }
    finally { setBusy(signInButtons, false); }
  };
  $("appleBtn").onclick = async () => {
    clear();
    setBusy(signInButtons, true);
    try {
      const apple = new firebase.auth.OAuthProvider("apple.com");
      apple.addScope("email"); apple.addScope("name");
      await auth.signInWithPopup(apple);
    } catch (e) {
      if (/popup-blocked/.test(String(e && (e.code || e.message)))) say("Your browser blocked the Apple sign-in window. Allow pop-ups for this page and try again.");
      else if (!dismissed(e)) say("Apple sign-in failed. Please try again.");
    }
    finally { setBusy(signInButtons, false); }
  };
  $("forgotBtn").onclick = async () => {
    clear();
    const email = $("email").value.trim();
    if (!email) { $("email").classList.add("invalid"); say("Enter your email above, then tap Forgot password."); return; }
    setBusy(signInButtons, true);
    try { await auth.sendPasswordResetEmail(email); say("If that email has a TournMate account, a reset link is on its way. Check your inbox.", "success"); }
    catch (e) { say(/invalid-email/.test(String(e && (e.code || e.message))) ? "Please enter a valid email address." : "Could not send reset email. Check the email address."); }
    finally { setBusy(signInButtons, false); }
  };
  const readyNote = ${input.accountReady ? JSON.stringify("Your TournMate account is ready. Sign in with it if asked, then tap Allow to finish connecting. If your assistant says the sign-in expired, start connecting again from your assistant.") : '""'};
  if (readyNote) say(readyNote, "success");
  // "Use a different account": forget the remembered login before showing anything.
  let switching = ${input.switchAccount ? "true" : "false"};
  if (switching) auth.signOut().catch(() => {}).finally(() => { switching = false; });
  $("switchBtn").onclick = async () => { await auth.signOut().catch(() => {}); showSignIn(); };
  auth.onAuthStateChanged((u) => {
    if (!u || switching) return;
    const label = u.email || u.displayName || "your account";
    $("who").textContent = label;
    $("avatar").textContent = (u.displayName || u.email || "T").trim().charAt(0).toUpperCase();
    $("subtitle").textContent = "Review what this app can do.";
    if (readyNote) say(readyNote, "success"); else say("");
    $("signin").classList.add("hidden");
    $("consent").classList.remove("hidden");
  });
  const submit = async (d) => {
    say("");
    setBusy(["allowBtn", "denyBtn", "switchBtn"], true, d === "allow" ? ["allowBtn", "Allow"] : null);
    try {
      $("decisionField").value = d;
      if (d === "allow") {
        const u = auth.currentUser;
        if (!u) { showSignIn("Your sign-in ended. Please sign in again."); return; }
        const r = await u.getIdTokenResult(true);
        if (Date.now() - new Date(r.authTime).getTime() > MAX_SIGNIN_AGE_MS) {
          await auth.signOut().catch(() => {});
          showSignIn("For your security, please sign in again before allowing access.");
          return;
        }
        $("idToken").value = r.token;
      }
      $("decision").submit();
      return; // page navigates away; keep buttons disabled so it can't be sent twice
    } catch (e) {
      say(friendly(e));
    }
    setBusy(["allowBtn", "denyBtn", "switchBtn"], false, d === "allow" ? ["allowBtn", "Allow"] : null);
  };
  $("allowBtn").onclick = () => submit("allow");
  $("denyBtn").onclick = () => submit("deny");
  }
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
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Can't connect · TournMate</title></head>
<body style="margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:40px 20px;background:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Display','Segoe UI',Roboto,sans-serif;color:#1E293B;line-height:1.55;box-sizing:border-box">
<div style="display:flex;align-items:center;margin-bottom:22px;font-weight:700;font-size:1.2rem;color:#0F172A;letter-spacing:-.02em"><img src="${ICON_DATA_URI}" alt="" width="36" height="36" style="border-radius:8px;margin-right:10px">TournMate</div>
<div style="max-width:440px;width:100%;box-sizing:border-box;background:#fff;border-radius:24px;padding:48px 40px;box-shadow:0 4px 24px rgba(0,0,0,.06),0 1px 4px rgba(0,0,0,.04);text-align:center">
<h1 style="margin:0 0 16px;font-size:1.6rem;font-weight:800;color:#0F172A;letter-spacing:-.03em">Can't connect</h1>
<div role="alert" style="padding:12px 16px;border-radius:12px;font-size:.9rem;font-weight:500;background:rgba(239,68,68,.08);color:#EF4444;margin-bottom:20px">${esc(message)}</div>
<p style="margin:0 0 24px;color:#64748B;font-size:.9rem">Close this window and start connecting again from your AI assistant.</p>
<a href="https://www.tournmate.com/mcp/" style="display:block;padding:12px 24px;border:1.5px solid #E2E8F0;border-radius:12px;color:#0F172A;font-weight:600;font-size:.95rem;text-decoration:none">Connection help</a></div>
<p style="margin-top:24px;font-size:.8rem;color:#94A3B8">Need a hand? <a href="mailto:contact@s2agloballlc.com" style="color:#64748B;text-decoration:none">contact@s2agloballlc.com</a></p>
</body></html>`;
}

/**
 * Shown after Allow when the signed-in Firebase login has no TournMate player
 * profile (for example a first-time Google or Apple sign-in). Nothing is
 * connected: the user finishes sign-up on tournmate.com (email check, 13+ date
 * of birth, profile), which sends them back here.
 */
export function needsProfilePage(websiteUrl: string, authorizeUrl: string): string {
  const setup = esc(websiteHandoffUrl(websiteUrl, authorizeUrl, "login"));
  const other = new URL(authorizeUrl);
  other.searchParams.set("switch_account", "1");
  const btn = "display:block;padding:12px 24px;border-radius:12px;font-weight:600;font-size:.95rem;text-decoration:none;margin-top:12px";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Finish setting up · TournMate</title></head>
<body style="margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:40px 20px;background:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Display','Segoe UI',Roboto,sans-serif;color:#1E293B;line-height:1.55;box-sizing:border-box">
<div style="display:flex;align-items:center;margin-bottom:22px;font-weight:700;font-size:1.2rem;color:#0F172A;letter-spacing:-.02em"><img src="${ICON_DATA_URI}" alt="" width="36" height="36" style="border-radius:8px;margin-right:10px">TournMate</div>
<div style="max-width:440px;width:100%;box-sizing:border-box;background:#fff;border-radius:24px;padding:48px 40px;box-shadow:0 4px 24px rgba(0,0,0,.06),0 1px 4px rgba(0,0,0,.04);text-align:center">
<h1 style="margin:0 0 12px;font-size:1.6rem;font-weight:800;color:#0F172A;letter-spacing:-.03em">One more step</h1>
<p style="margin:0 0 8px;color:#64748B;font-size:.95rem">You're signed in, but there's no TournMate profile for this account yet. Nothing has been connected.</p>
<p style="margin:0 0 20px;color:#64748B;font-size:.95rem">Create your free profile on the TournMate website (it takes a minute). Sign in there with the same account, and we'll bring you back here to finish connecting.</p>
<a href="${setup}" style="${btn};background:#7D38ED;color:#fff">Create your profile</a>
<a href="${esc(other.toString())}" style="${btn};border:1.5px solid #E2E8F0;color:#0F172A">Use a different account</a>
<p style="margin:22px 0 0;font-size:.85rem;color:#64748B">Prefer the app? <a href="${APP_STORE_URL}" style="color:#7D38ED;font-weight:600;text-decoration:none">App Store</a> &middot; <a href="${PLAY_STORE_URL}" style="color:#7D38ED;font-weight:600;text-decoration:none">Google Play</a></p></div>
<p style="margin-top:24px;font-size:.8rem;color:#94A3B8">Need a hand? <a href="mailto:contact@s2agloballlc.com" style="color:#64748B;text-decoration:none">contact@s2agloballlc.com</a></p>
</body></html>`;
}
