/*
 * Unit tests for the MCP/OAuth helpers. No network, no emulator.
 *   npm run test:mcp
 * The signing key is generated randomly per run; no secret is stored here.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "crypto";
import { parseScopes, setConfigForTests, getConfig, ALL_SCOPES, DEFAULT_SCOPES, SCOPES, parseHops, Scope } from "../config";
import { ratingsToPin } from "../tools/player";
import { pkceMatches, signAccessToken, verifyAccessToken, sha256 } from "../tokens";
import { grantMatchesToken, validRedirectUri } from "../store";
import { identifyClient, safeClientName } from "../clientTrust";
import { clientIp } from "../rateLimit";
import { MCP_CALLABLES } from "../callables";
import { authorizationServerMetadata, protectedResourceMetadata } from "../oauth";
import { ugc, decodeCursor, encodeCursor, distanceKm, when } from "../tools/common";
import { loginPage, esc, needsProfilePage } from "../loginPage";
import { websiteHandoffUrl, getStartedMessage, websiteUrlFor, APP_STORE_URL, PLAY_STORE_URL } from "../links";
import { EDIT_LOCKED_FIELDS, editChanges, editPayload, notifyCounts, zoneForEdit } from "../tools/openPlay";
import { TOOLS } from "../mcpServer";
import { TOURNAMENT_EDITABLE, TOURNAMENT_SERVER_FIELDS, tournamentEditChanges, tournamentEditValues } from "../tools/tournaments";
import { Timestamp } from "firebase-admin/firestore";
import { readFileSync } from "fs";
import { join } from "path";

const testCfg = () => {
  setConfigForTests({
    publicUrl: "http://localhost:5099",
    appLinkBase: "https://example.invalid/app",
    tokenSecret: randomBytes(32).toString("base64url"),
    firebaseWebApiKey: "placeholder",
    firebaseAuthDomain: "example.invalid",
    projectId: "demo-tournmate",
  });
  return getConfig();
};

test("config refuses a missing or short signing secret", () => {
  setConfigForTests({ publicUrl: "http://localhost:5099", tokenSecret: "short" });
  assert.throws(() => getConfig(), /MCP_TOKEN_SECRET/);
  setConfigForTests({ publicUrl: "http://evil.example", tokenSecret: randomBytes(32).toString("hex") });
  assert.throws(() => getConfig(), /https/);
  setConfigForTests(null);
});

test("parseScopes keeps only known scopes, deduplicated", () => {
  assert.deepEqual(parseScopes("openplay:read bogus openplay:read profile:read"), ["openplay:read", "profile:read"]);
  assert.deepEqual(parseScopes(""), []);
  assert.deepEqual(parseScopes(undefined), []);
  assert.equal(ALL_SCOPES.length, 8);
});

test("PKCE S256", () => {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  assert.equal(pkceMatches(verifier, challenge), true);
  assert.equal(pkceMatches(verifier + "x", challenge), false);
  assert.equal(pkceMatches("short", challenge), false);
});

test("access tokens: round trip, audience, expiry, tampering", async () => {
  const cfg = testCfg();
  const at = await signAccessToken(cfg, { uid: "u1", clientId: "mcp_abcdefghijkl", grantId: "g1", scopes: ["profile:read"] });
  const c = await verifyAccessToken(cfg, at);
  assert.equal(c.uid, "u1");
  assert.deepEqual(c.scopes, ["profile:read"]);
  // Wrong audience
  await assert.rejects(verifyAccessToken({ ...cfg, resourceUrl: "http://localhost:5099/other" }, at));
  // Different key
  await assert.rejects(verifyAccessToken({ ...cfg, tokenSecret: randomBytes(32).toString("hex") }, at));
  // Tampered payload
  const [h, p, s] = at.split(".");
  const payload = JSON.parse(Buffer.from(p, "base64url").toString());
  payload.sub = "attacker";
  await assert.rejects(verifyAccessToken(cfg, `${h}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${s}`));
  // alg=none
  const none = `${Buffer.from(JSON.stringify({ alg: "none", typ: "at+jwt" })).toString("base64url")}.${p}.`;
  await assert.rejects(verifyAccessToken(cfg, none));
  setConfigForTests(null);
});

test("redirect URIs: https or loopback http only, no fragments", () => {
  assert.equal(validRedirectUri("https://claude.ai/api/mcp/auth_callback"), true);
  assert.equal(validRedirectUri("http://localhost:6274/oauth/callback"), true);
  assert.equal(validRedirectUri("http://127.0.0.1:33418/cb"), true);
  assert.equal(validRedirectUri("http://example.com/cb"), false);
  assert.equal(validRedirectUri("https://example.com/cb#frag"), false);
  assert.equal(validRedirectUri("javascript:alert(1)"), false);
  assert.equal(validRedirectUri(42), false);
});

test("metadata documents (RFC 9728 / RFC 8414)", () => {
  const cfg = testCfg();
  const pr = protectedResourceMetadata(cfg);
  assert.equal(pr.resource, "http://localhost:5099/mcp");
  assert.deepEqual(pr.authorization_servers, ["http://localhost:5099"]);
  const as = authorizationServerMetadata(cfg);
  assert.equal(as.issuer, "http://localhost:5099");
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.ok(as.registration_endpoint.endsWith("/register"));
  assert.ok(as.revocation_endpoint.endsWith("/revoke"));
  assert.deepEqual(as.token_endpoint_auth_methods_supported, ["none"]);
  setConfigForTests(null);
});

test("user text is cleaned and capped", () => {
  assert.equal(ugc("  hi\u0000there\u202e "), "hithere");
  assert.equal(ugc("a".repeat(300), 10)?.length, 10);
  assert.equal(ugc(5), null);
});

test("cursor, distance and time helpers", () => {
  const c = encodeCursor(1700000000000, "ABC");
  assert.deepEqual(decodeCursor(c), { ms: 1700000000000, id: "ABC" });
  assert.equal(decodeCursor("!!"), null);
  const d = distanceKm(30.2672, -97.7431, 30.5083, -97.6789); // Austin -> Round Rock
  assert.ok(d > 25 && d < 30, `distance ${d}`);
  const w = when(new Date("2027-01-09T00:00:00Z"), "America/Chicago");
  assert.equal(w.timeZone, "America/Chicago");
  assert.match(w.local ?? "", /Jan 8/);
  assert.equal(when(new Date(0), "Not/AZone").timeZone, "UTC");
});

test("login page escapes the client name and sets a nonce CSP", () => {
  const { html, csp } = loginPage({
    client: identifyClient("<script>alert(1)</script>", "https://evil.example/cb"),
    scopes: ["profile:read"],
    params: { state: "\"><img src=x>" },
    firebase: { apiKey: "placeholder", authDomain: "example.invalid", projectId: "demo" },
    authorizeUrl: "https://mcp.tournmate.com/authorize?client_id=c&state=s",
    websiteUrl: "https://www.tournmate.com",
  });
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(html.includes(esc("<script>alert(1)</script>")));
  assert.ok(!html.includes("\"><img src=x>"));
  assert.match(csp, /script-src 'nonce-/);
  assert.match(csp, /frame-ancestors 'none'/);
});

test("sha256 helper", () => {
  assert.equal(sha256("abc"), createHash("sha256").update("abc").digest("hex"));
  assert.match(sha256("abc"), /^[0-9a-f]{64}$/);
});

test("base URL is config-driven per environment (no hard-coded domain)", () => {
  for (const url of [
    "https://tournmatemcp-abc123-uc.a.run.app",
    "https://us-central1-tournmate-dev.cloudfunctions.net/tournmateMcp",
    "https://mcp.example.com/",
  ]) {
    setConfigForTests({ publicUrl: url, tokenSecret: randomBytes(32).toString("hex") });
    const cfg = getConfig();
    const base = url.replace(/\/+$/, "");
    assert.equal(cfg.publicUrl, base);
    assert.equal(cfg.resourceUrl, `${base}/mcp`);
    assert.equal(authorizationServerMetadata(cfg).issuer, base);
    assert.equal(authorizationServerMetadata(cfg).token_endpoint, `${base}/token`);
    assert.equal(protectedResourceMetadata(cfg).resource, `${base}/mcp`);
  }
  setConfigForTests(null);
});

test("HTTP smoke: health, discovery, 401 challenge, stateless GET (no Firestore needed)", async () => {
  const express = (await import("express")).default;
  const { createMcpApp } = await import("../app");
  const app = express();
  app.use(express.json());
  const server = await new Promise<import("http").Server>((r) => {
    const s = app.listen(0, "127.0.0.1", () => r(s));
  });
  const base = `http://127.0.0.1:${(server.address() as import("net").AddressInfo).port}/tournmateMcp`;
  setConfigForTests({ publicUrl: base, tokenSecret: randomBytes(32).toString("hex") });
  const noDb = new Proxy({}, { get: () => { throw new Error("db not expected"); } }) as never;
  const handler = createMcpApp({ db: noDb, getConfig, verifyIdToken: async () => { throw new Error(); }, userStillValid: async () => false });
  // Mimic Cloud Functions: the function name is not part of req.path.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.use("/tournmateMcp", (req, res) => void handler(req as any, res));
  try {
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    const pr = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
    assert.equal(pr.resource, `${base}/mcp`);
    for (const p of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
      const as = await (await fetch(`${base}${p}`)).json();
      assert.equal(as.issuer, base);
      assert.equal(as.registration_endpoint, `${base}/register`);
    }
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(r.status, 401);
    assert.equal(r.headers.get("www-authenticate"), `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`);
    const bad = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: "Bearer not.a.jwt", "content-type": "application/json" }, body: "{}" });
    assert.equal(bad.status, 401);
    assert.match(bad.headers.get("www-authenticate") ?? "", /error="invalid_token"/);
    assert.equal((await fetch(`${base}/mcp`)).status, 405);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
  } finally {
    setConfigForTests(null);
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test("profile:write is opt-in and described on the consent page", () => {
  assert.ok(ALL_SCOPES.includes("profile:write"));
  assert.ok(!DEFAULT_SCOPES.includes("profile:write"));
  assert.equal(SCOPES["profile:write"], "Update your profile preferences");
  const cfg = testCfg();
  assert.ok((authorizationServerMetadata(cfg).scopes_supported as string[]).includes("profile:write"));
  assert.ok((protectedResourceMetadata(cfg).scopes_supported as string[]).includes("profile:write"));
});

test("changing preferred sport never moves a rating", () => {
  // Usual doc (server keeps elo == eloRatings.badminton): nothing to pin.
  assert.equal(ratingsToPin(1250, { badminton: 1250, cricket: 1177 }, "badminton", "tennis"), null);
  assert.equal(ratingsToPin(1200, undefined, "badminton", "tennis"), null);
  // Legacy doc: an old client stored the tennis rating in elo while tennis was preferred.
  // Switching to badminton must not turn that tennis number into the badminton rating.
  const pin = ratingsToPin(1400, { badminton: 1210, tennis: 1400 }, "tennis", "badminton");
  assert.deepEqual(pin, { eloRatings: { badminton: 1210, tennis: 1400 }, elo: 1210 });
  // Reverse: badminton preferred, tennis happens to equal elo, stale eloRatings.badminton.
  const pin2 = ratingsToPin(1300, { badminton: 1250, tennis: 1300 }, "badminton", "tennis");
  assert.deepEqual(pin2, { eloRatings: { badminton: 1300, tennis: 1300 }, elo: 1300 });
});

test("consent page: unknown clients get a warning and the redirect host in bold; verified hosts get a badge", () => {
  const fake = loginPage({
    client: identifyClient("ChatGPT", "https://evil.example/oauth/cb"),
    scopes: ["profile:read"],
    params: { redirect_uri: "https://evil.example/oauth/cb" },
    firebase: { apiKey: "placeholder", authDomain: "example.invalid", projectId: "demo" },
    authorizeUrl: "https://mcp.tournmate.com/authorize?client_id=c&state=s",
    websiteUrl: "https://www.tournmate.com",
  }).html;
  assert.match(fake, /hasn't verified this app/);
  assert.match(fake, /<strong>evil\.example<\/strong>/);
  assert.ok(!/Verified app/.test(fake));
  const muse = loginPage({
    client: identifyClient("Muse", "https://agent.meta.ai/api/hatch/oauth/callback"),
    scopes: ["profile:read"],
    params: { redirect_uri: "https://agent.meta.ai/api/hatch/oauth/callback" },
    firebase: { apiKey: "placeholder", authDomain: "example.invalid", projectId: "demo" },
    authorizeUrl: "https://mcp.tournmate.com/authorize?client_id=c&state=s",
    websiteUrl: "https://www.tournmate.com",
  }).html;
  assert.match(muse, /Verified app/);
  assert.match(muse, /<strong>agent\.meta\.ai<\/strong>/);
  const portal = identifyClient("MCP client", "https://platform.muse.ai/oauth/callback");
  assert.equal(portal.verified, true);
  assert.equal(portal.displayName, "Muse (Meta)");
  assert.equal(identifyClient("x", "https://platform.muse.ai.evil.example/cb").verified, false);
  assert.equal(identifyClient("x", "http://platform.muse.ai/cb").verified, false);
  assert.equal(identifyClient("x", "http://localhost:6274/cb").local, true);
  assert.equal(identifyClient("x", "http://localhost:6274/cb").verified, false);
});

test("client names can't impersonate TournMate or a known assistant", () => {
  assert.equal(safeClientName("TournMate Official", ["https://evil.example/cb"]), "MCP client");
  assert.equal(safeClientName("Tourn Mate", ["https://evil.example/cb"]), "MCP client");
  assert.equal(safeClientName("ChatGPT", ["https://evil.example/cb"]), "MCP client");
  assert.equal(safeClientName("Muse", ["https://agent.meta.ai/api/hatch/oauth/callback"]), "Muse");
  assert.equal(safeClientName("My Club Bot", ["https://club.example/cb"]), "My Club Bot");
  assert.equal(safeClientName(undefined, ["https://club.example/cb"]), "MCP client");
});

test("rate-limit IP is the right-most X-Forwarded-For hop (left side is client-controlled)", () => {
  assert.equal(clientIp({ "x-forwarded-for": "1.2.3.4, 9.9.9.9" }), "9.9.9.9");
  assert.equal(clientIp({ "x-forwarded-for": "6.6.6.6,7.7.7.7, 9.9.9.9" }), "9.9.9.9");
  assert.equal(clientIp({ "x-forwarded-for": "9.9.9.9" }), "9.9.9.9");
  assert.equal(clientIp({ "x-forwarded-for": "1.1.1.1, 9.9.9.9, 10.0.0.1" }, undefined, 1), "9.9.9.9");
  assert.equal(clientIp({}, "8.8.8.8"), "8.8.8.8");
  // MCP_TRUSTED_PROXY_HOPS parsing: 0..2, anything else -> 0
  assert.equal(parseHops("1"), 1);
  assert.equal(parseHops(" 2 "), 2);
  assert.equal(parseHops("3"), 0);
  assert.equal(parseHops("-1"), 0);
  assert.equal(parseHops("abc"), 0);
  assert.equal(parseHops(""), 0);
});

test("access token must match its grant's user, client and scopes", () => {
  const future = { toMillis: () => Date.now() + 60_000 } as never;
  const grant = { uid: "u1", clientId: "mcp_A", scopes: ["profile:read", "openplay:read"], revoked: false, expiresAt: future } as never;
  const claims = { uid: "u1", clientId: "mcp_A", scopes: ["profile:read"] as never };
  assert.equal(grantMatchesToken(grant, claims), true);
  assert.equal(grantMatchesToken(grant, { ...claims, clientId: "mcp_B" }), false);
  assert.equal(grantMatchesToken(grant, { ...claims, uid: "u2" }), false);
  assert.equal(grantMatchesToken(grant, { ...claims, scopes: ["openplay:write"] as never }), false);
  assert.equal(grantMatchesToken({ ...(grant as object), revoked: true } as never, claims), false);
  assert.equal(grantMatchesToken(undefined, claims), false);
});

test("MCP may only run the allowlisted callables", () => {
  assert.deepEqual(Object.keys(MCP_CALLABLES).sort(),
    ["cancelSession", "createSession", "finishSession", "joinSession", "leaveSession", "ratePlayer", "register", "submitFeedback", "updateSession"]);
});

// ─── edit / cancel / finish open play ───────────────────

test("21 tools; edit/cancel/finish need openplay:write and are write tools", () => {
  assert.equal(TOOLS.length, 21);
  for (const name of ["edit_open_play", "cancel_open_play", "finish_open_play"]) {
    const t = TOOLS.find((x) => x.name === name);
    assert.ok(t, name);
    assert.equal(t!.scope, "openplay:write");
    assert.equal(t!.write, true);
    assert.ok("confirm" in t!.input && "session_id" in t!.input && "idempotency_key" in t!.input, `${name} input`);
    assert.ok(!("uid" in t!.input) && !("user_id" in t!.input) && !("host_id" in t!.input), `${name} never takes a user id`);
  }
  assert.equal(TOOLS.find((x) => x.name === "cancel_open_play")!.destructive, true);
});

test("cancel notifies joined + waitlisted players, minus the host, de-duplicated", () => {
  const s = { attendeeIds: ["HOST-1", "p2", "P3"], waitlistIds: ["p4", "p2", "host-1"] };
  assert.deepEqual(notifyCounts(s, "host-1"), { attendees: 2, waitlisted: 1, total: 3 });
  assert.deepEqual(notifyCounts({ attendeeIds: ["HOST-1"] }, "HOST-1"), { attendees: 0, waitlisted: 0, total: 0 });
  assert.deepEqual(notifyCounts({}, null), { attendees: 0, waitlisted: 0, total: 0 });
});

test("edited start always gets a real time zone, never UTC", () => {
  const dec = new Date("2027-01-12T23:00:00.000Z");
  assert.equal(zoneForEdit(undefined, "2027-01-12T17:00:00-06:00", dec, "UTC"), "America/Chicago");
  assert.equal(zoneForEdit(undefined, "2027-01-12T17:00:00-06:00", dec, undefined), "America/Chicago");
  assert.equal(zoneForEdit(undefined, "2027-01-12T18:00:00-05:00", dec, "America/Chicago"), "America/New_York");
  assert.equal(zoneForEdit("Asia/Kolkata", "2027-01-12T17:00:00-06:00", dec, "America/Chicago"), "Asia/Kolkata");
  // Keeps the session's own non-US zone when the offset matches it.
  const ist = new Date("2027-01-12T11:30:00.000Z");
  assert.equal(zoneForEdit(undefined, "2027-01-12T17:00:00+05:30", ist, "Asia/Kolkata"), "Asia/Kolkata");
  assert.equal(zoneForEdit(undefined, "2027-01-12T23:00:00Z", dec, "UTC"), "America/Chicago");
});

test("editPayload maps tool fields to the updateSession shape and rejects bad input", () => {
  const future = new Date(Date.now() + 3 * 86_400_000);
  const iso = future.toISOString().replace("Z", "-06:00");
  const p = editPayload({ session_id: "S1", title: "New", notes: null, start: iso, courts: 2, cost_per_person: null }, { timeZone: "UTC" });
  assert.equal(p.title, "New");
  assert.equal(p.notes, null);
  assert.equal(p.courts, 2);
  assert.equal(p.costPerPerson, null);
  assert.equal(typeof p.date, "string");
  assert.notEqual(p.timeZone, "UTC");
  assert.ok(!("sessionId" in p) && !("hostId" in p));
  assert.deepEqual(editPayload({ session_id: "S1", time_zone: "America/Chicago" }, {}), { timeZone: "America/Chicago" });
  assert.throws(() => editPayload({ session_id: "S1", time_zone: "Bogus/Zone" }, {}), /IANA/);
  assert.throws(() => editPayload({ session_id: "S1", start: "2020-01-01T10:00:00-06:00" }, {}), /future/);
});

test("editChanges shows current -> new and drops no-op changes", () => {
  const s = { title: "Open Play", notes: "bring water", durationMinutes: 90, timeZone: "UTC", gameTypeRaw: "doubles" };
  const c = editChanges(s, { title: "Open Play ", notes: "bring water", durationMinutes: 120, timeZone: "America/Chicago", courts: 1, gameType: "doubles" });
  assert.deepEqual(c, [
    { field: "durationMinutes", current: 90, new: 120 },
    { field: "timeZone", current: "UTC", new: "America/Chicago" },
  ]);
  assert.deepEqual(editChanges({ costPerPerson: undefined }, { costPerPerson: null }), []);
});

test("edit locked fields match the backend's LOCKED_FIELDS", () => {
  // Source of truth is callables/openPlay.ts; read it so the two lists can't drift.
  const src = readFileSync(join(__dirname, "../../../src/callables/openPlay.ts"), "utf8");
  const m = /const LOCKED_FIELDS = new Set\(\[([\s\S]*?)\]\)/.exec(src);
  assert.ok(m, "LOCKED_FIELDS found");
  const backend = [...m![1].matchAll(/"([A-Za-z]+)"/g)].map((x) => x[1]).sort();
  assert.deepEqual([...EDIT_LOCKED_FIELDS].sort(), backend);
});

// ─── edit / cancel tournament ───────────────────────────

test("edit/cancel tournament: tournaments:write, organizer only, never a user id", () => {
  for (const name of ["edit_tournament", "cancel_tournament"]) {
    const t = TOOLS.find((x) => x.name === name)!;
    assert.ok(t, name);
    assert.equal(t.scope, "tournaments:write");
    assert.equal(t.write, true);
    assert.ok("confirm" in t.input && "tournament_id" in t.input && "idempotency_key" in t.input);
    assert.ok(!("uid" in t.input) && !("created_by" in t.input) && !("status" in t.input));
  }
  assert.equal(TOOLS.find((x) => x.name === "cancel_tournament")!.destructive, true);
});

test("edit_tournament never writes a server-only field (matches firestore.rules)", () => {
  const rules = readFileSync(join(__dirname, "../../../../firestore.rules"), "utf8");
  const m = /function tournamentServerFields\(\) \{\s*return \[([\s\S]*?)\];/.exec(rules);
  assert.ok(m, "tournamentServerFields found");
  const fromRules = [...m![1].matchAll(/'([A-Za-z]+)'/g)].map((x) => x[1]).sort();
  assert.deepEqual([...TOURNAMENT_SERVER_FIELDS].sort(), fromRules);
  for (const f of TOURNAMENT_EDITABLE) assert.ok(!fromRules.includes(f), f);
  assert.ok(!(TOURNAMENT_EDITABLE as readonly string[]).includes("createdBy"));
  assert.ok(!(TOURNAMENT_EDITABLE as readonly string[]).includes("statusRaw"));
});

test("tournament edit values: real zone, deadline before start, validation", () => {
  const now = Date.parse("2027-01-01T12:00:00Z");
  const t = { title: "Winter Cup", date: Timestamp.fromDate(new Date("2027-01-20T15:00:00Z")),
    registrationDeadline: Timestamp.fromDate(new Date("2027-01-18T15:00:00Z")), timeZone: "UTC" };
  const u = tournamentEditValues({ tournament_id: "T1", start: "2027-01-27T09:00:00-06:00" }, t, now);
  assert.equal((u.date as Timestamp).toDate().toISOString(), "2027-01-27T15:00:00.000Z");
  assert.equal(u.timeZone, "America/Chicago");
  assert.throws(() => tournamentEditValues({ tournament_id: "T1", start: "2027-01-17T09:00:00-06:00" }, t, now), /deadline/);
  assert.throws(() => tournamentEditValues({ tournament_id: "T1", start: "2027-01-01T06:30:00-06:00" }, t, now), /1 hour/);
  assert.throws(() => tournamentEditValues({ tournament_id: "T1", title: "ab" }, t, now), /3-100/);
  assert.throws(() => tournamentEditValues({ tournament_id: "T1", time_zone: "Bogus/Zone" }, t, now), /IANA/);
  const ok = tournamentEditValues({ tournament_id: "T1", start: "2027-01-17T09:00:00-06:00", registration_deadline: "2027-01-15T09:00:00-06:00" }, t, now);
  assert.ok(ok.registrationDeadline instanceof Timestamp);
  const changes = tournamentEditChanges(t, { title: "Winter Cup", ...u });
  assert.deepEqual(changes.map((c) => c.field), ["date", "timeZone"]);
});

test("new users: sign-up link hands off to tournmate.com and comes back; Apple button present", () => {
  const authz = "https://mcp.tournmate.com/authorize?client_id=c&state=a%26b";
  const html = loginPage({
    client: identifyClient("Muse", "https://agent.meta.ai/api/hatch/oauth/callback"),
    scopes: ["profile:read"],
    params: { redirect_uri: "https://agent.meta.ai/api/hatch/oauth/callback" },
    firebase: { apiKey: "placeholder", authDomain: "example.invalid", projectId: "demo" },
    authorizeUrl: authz,
    websiteUrl: "https://www.tournmate.com",
    accountReady: true,
  }).html;
  const signup = new URL(websiteHandoffUrl("https://www.tournmate.com", authz, "signup"));
  assert.equal(signup.origin + signup.pathname, "https://www.tournmate.com/login");
  assert.equal(signup.searchParams.get("mode"), "signup");
  assert.equal(signup.searchParams.get("mcp_return"), authz);
  assert.ok(html.includes(esc(signup.toString())));
  assert.match(html, /id="appleBtn"/);
  assert.match(html, /apple\.com/);
  assert.match(html, /account is ready/);
  assert.ok(html.includes(APP_STORE_URL) && html.includes(PLAY_STORE_URL));
  const page = needsProfilePage("https://www.tournmate.com", authz);
  assert.match(page, /no TournMate profile/);
  assert.match(page, /Nothing has been connected/);
  assert.ok(page.includes(esc(websiteHandoffUrl("https://www.tournmate.com", authz, "login"))));
  assert.ok(!page.includes("mode=signup"));
  assert.ok(page.includes("switch_account=1"), "different-account button signs out first");
  const msg = getStartedMessage("https://www.tournmate.com");
  assert.ok(msg.includes(APP_STORE_URL) && msg.includes(PLAY_STORE_URL) && msg.includes("https://www.tournmate.com/login"));
});

test("sign-up hand-off goes to the website of the same Firebase project", () => {
  assert.equal(websiteUrlFor("tournmate-dev"), "https://tournmate-dev.web.app");
  assert.equal(websiteUrlFor("tournmate-prod"), "https://www.tournmate.com");
  const authz = "https://tournmate-mcp-dev.web.app/authorize?client_id=c";
  assert.ok(websiteHandoffUrl(websiteUrlFor("tournmate-dev"), authz, "signup").startsWith("https://tournmate-dev.web.app/login?"));
  assert.ok(getStartedMessage(websiteUrlFor("tournmate-dev")).includes("https://tournmate-dev.web.app/login"));
});

test("connect page keeps the account-ready note on the Allow screen and can sign out first", () => {
  const base = {
    client: identifyClient("Muse", "https://agent.meta.ai/api/hatch/oauth/callback"),
    scopes: ["profile:read"] as Scope[],
    params: { redirect_uri: "https://agent.meta.ai/api/hatch/oauth/callback" },
    firebase: { apiKey: "placeholder", authDomain: "example.invalid", projectId: "demo" },
    authorizeUrl: "https://mcp.tournmate.com/authorize?client_id=c",
    websiteUrl: "https://www.tournmate.com",
  };
  const ready = loginPage({ ...base, accountReady: true }).html;
  assert.match(ready, /if \(readyNote\) say\(readyNote, "success"\); else say\(""\)/);
  assert.match(ready, /start connecting again from your assistant/);
  assert.match(loginPage({ ...base, switchAccount: true }).html, /let switching = true;/);
  assert.match(loginPage(base).html, /let switching = false;/);
});
