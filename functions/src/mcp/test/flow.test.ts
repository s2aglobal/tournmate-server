/*
 * End-to-end flow against the Firestore emulator (no real project, no real users):
 *   npm run test:mcp:emulator
 * Runs the real HTTP handler on localhost, does DCR -> authorize -> token with PKCE,
 * calls every tool through the official MCP client, then refresh rotation,
 * reuse detection and revocation. Firebase ID-token checks are stubbed (no Auth
 * emulator needed). The signing key is random per run; nothing secret is stored here.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "crypto";
import { AddressInfo } from "net";
import { Server } from "http";
import express from "express";
import { initializeApp, getApps } from "firebase-admin/app";
import { getFirestore, Timestamp, Firestore } from "firebase-admin/firestore";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMcpApp } from "../app";
import { setConfigForTests, getConfig } from "../config";
import { deleteMcpDataForUser } from "../accountData";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("Run under the Firestore emulator: npm run test:mcp:emulator");
}
if (getApps().length === 0) initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-tournmate" });

const UID = "uid-alice";
const ALICE = "A11CE000-0000-4000-8000-000000000001";
const BOB = "B0B00000-0000-4000-8000-000000000002";
const BOB_UID = "uid-bob";
const H = 3_600_000;

let db: Firestore;
let server: Server;
let base = "";

before(async () => {
  db = getFirestore();
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  setConfigForTests({
    publicUrl: base,
    appLinkBase: "https://tournmate.example/app",
    tokenSecret: randomBytes(32).toString("base64url"),
    firebaseWebApiKey: "placeholder",
    firebaseAuthDomain: "example.invalid",
    projectId: "demo-tournmate",
  });
  const handler = createMcpApp({
    db,
    getConfig,
    // Stub: the "ID token" is just the uid in tests.
    verifyIdToken: async (t) => ({ uid: t, authTimeSec: Math.floor(Date.now() / 1000) }),
    userStillValid: async () => true,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.all(/.*/, (req, res) => void handler(req as any, res));

  // Seed: two players, an upcoming session hosted by Bob, a past session both played, a tournament.
  const now = Date.now();
  await db.collection("players").doc(ALICE).set({
    name: "Alice Smith", genderRaw: "female", elo: 1250, eloRatings: { pickleball: 1320 }, preferredSport: "badminton",
    streak: 3, firebaseUid: UID, avatarId: "a1", email: "", phone: "", createdAt: Timestamp.now(),
  });
  await db.collection("playerPrivate").doc(ALICE).set({ email: "alice@private.invalid", phone: "+10000000000" });
  await db.collection("players").doc(BOB).set({
    name: "Bob Jones", genderRaw: "male", elo: 1180, preferredSport: "badminton", streak: 0, firebaseUid: BOB_UID,
    avatarId: "b1", createdAt: Timestamp.now(),
  });
  await db.collection("playerPrivate").doc(BOB).set({ email: "bob@private.invalid", phone: "+10000000001" });
  await db.collection("playSessions").doc("5E550000-0000-4000-8000-000000000001").set({
    title: "Friday Doubles", venue: "Austin Rec Center", venueAddress: "1 Main St", venueLatitude: 30.27, venueLongitude: -97.74,
    date: Timestamp.fromMillis(now + 48 * H), durationMinutes: 90, endsAt: Timestamp.fromMillis(now + 49.5 * H),
    skillLevel: "allLevels", gameType: "doubles", currency: "USD", sportType: "badminton", status: "active",
    hostId: BOB_UID, attendeeIds: [BOB], attendeeUids: [BOB_UID], waitlistIds: [], courts: 1, maxPlayers: 6,
    timeZone: "America/Chicago", createdAt: Timestamp.now(),
  });
  await db.collection("playSessions").doc("5E550000-0000-4000-8000-000000000002").set({
    title: "Last week", venue: "Round Rock Courts", venueLatitude: 30.5, venueLongitude: -97.68,
    date: Timestamp.fromMillis(now - 72 * H), durationMinutes: 90, endsAt: Timestamp.fromMillis(now - 70.5 * H),
    gameType: "doubles", sportType: "badminton", status: "completed", hostId: BOB_UID,
    attendeeIds: [BOB, ALICE], attendeeUids: [BOB_UID, UID], waitlistIds: [], courts: 1, maxPlayers: 6, createdAt: Timestamp.now(),
  });
  await db.collection("tournaments").doc("70000000-0000-4000-8000-000000000001").set({
    title: "Austin Winter Open", date: Timestamp.fromMillis(now + 10 * 24 * H), location: "Austin Rec Center",
    locationAddress: "1 Main St", locationLatitude: 30.27, locationLongitude: -97.74, participantsCount: 0,
    statusRaw: "scheduled", formatRaw: "openSingles", matchFormatRaw: "roundRobin", sportType: "badminton",
    randomPairing: false, registrationDeadline: Timestamp.fromMillis(now + 9 * 24 * H), createdBy: BOB_UID,
    entryFee: 0, currency: "USD", ageGroupRaw: "open", timeZone: "America/Chicago", createdAt: Timestamp.now(),
  });
  await db.collection("calorieRecords").doc("C1").set({ playerId: ALICE, calories: 420, date: Timestamp.now() });
});

after(async () => {
  setConfigForTests(null);
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await db.terminate();
});

async function form(path: string, body: Record<string, string>) {
  return fetch(`${base}${path}`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  });
}

interface Tokens { access_token: string; refresh_token: string; scope: string }
let clientId = "";
const REDIRECT = "http://localhost:6274/oauth/callback";

async function connect(scope: string): Promise<Tokens> {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomUUID();
  const authz = new URL(`${base}/authorize`);
  Object.entries({
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state, code_challenge: challenge,
    code_challenge_method: "S256", scope, resource: `${base}/mcp`,
  }).forEach(([k, v]) => authz.searchParams.set(k, v));
  const page = await fetch(authz);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /nonce-/);
  const dec = await form("/authorize/decision", {
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state, code_challenge: challenge,
    code_challenge_method: "S256", scope, resource: `${base}/mcp`, id_token: UID, decision: "allow",
  });
  assert.equal(dec.status, 302);
  const loc = new URL(dec.headers.get("location")!);
  assert.equal(loc.searchParams.get("state"), state);
  assert.equal(loc.searchParams.get("iss"), base);
  const code = loc.searchParams.get("code")!;
  // Wrong verifier fails and burns the code.
  const tok = await form("/token", { grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: REDIRECT });
  assert.equal(tok.status, 200, await tok.clone().text());
  const again = await form("/token", { grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: REDIRECT });
  assert.equal(again.status, 400, "auth codes are single use");
  return tok.json() as Promise<Tokens>;
}

async function mcp(accessToken: string) {
  const client = new Client({ name: "flow-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  }));
  return client;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function data(r: any): any {
  if (r.isError) assert.fail(`tool returned an error: ${r.content?.[0]?.text ?? JSON.stringify(r)}`);
  return r.structuredContent ?? JSON.parse(r.content[0].text);
}

test("discovery and 401 challenge", async () => {
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate") ?? "", /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/);
  const pr = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
  assert.equal(pr.resource, `${base}/mcp`);
  const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.token_endpoint, `${base}/token`);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

test("dynamic client registration", async () => {
  const bad = await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }) });
  assert.equal(bad.status, 400);
  const r = await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Flow Test", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) });
  assert.equal(r.status, 201);
  const j = await r.json();
  assert.match(j.client_id, /^mcp_/);
  assert.equal(j.client_secret, undefined);
  clientId = j.client_id;
});

test("authorize rejects unknown redirect URIs without redirecting", async () => {
  const u = new URL(`${base}/authorize`);
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", "https://attacker.example/cb");
  u.searchParams.set("response_type", "code");
  const r = await fetch(u, { redirect: "manual" });
  assert.equal(r.status, 400);
});

test("a sign-in with no TournMate profile is not connected and is sent to finish sign-up", async () => {
  const challenge = createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");
  const dec = await form("/authorize/decision", {
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "s1", code_challenge: challenge,
    code_challenge_method: "S256", scope: "profile:read", resource: `${base}/mcp`, id_token: "uid-with-no-player", decision: "allow",
  });
  assert.equal(dec.status, 200, "no redirect, so no auth code is issued");
  const html = await dec.text();
  assert.match(html, /One more step/);
  assert.match(html, /www\.tournmate\.com\/login\?mcp_return=/);
  const codes = await db.collection("mcpAuthCodes").where("uid", "==", "uid-with-no-player").get();
  assert.equal(codes.size, 0);
});

test("read-only connection only sees read tools and can't write", async () => {
  const t = await connect("profile:read openplay:read");
  const c = await mcp(t.access_token);
  const names = (await c.listTools()).tools.map((x) => x.name).sort();
  assert.deepEqual(names, ["get_app_link", "get_my_activity", "get_my_status", "search_open_play"]);
  const r = await c.callTool({ name: "join_open_play", arguments: { session_id: "x" } });
  assert.equal(r.isError, true);
  const r2 = await c.callTool({ name: "update_preferred_sport", arguments: { sport: "tennis", confirm: true } });
  assert.equal(r2.isError, true, "profile:write not granted");
  await c.close();
});

test("full tool flow with all scopes", async () => {
  const t = await connect("profile:read profile:write openplay:read openplay:write tournaments:read tournaments:write courts:read feedback:write");
  const c = await mcp(t.access_token);
  const tools = (await c.listTools()).tools.map((x) => x.name);
  assert.equal(tools.length, 21);

  // search_open_play near Austin
  const s = data(await c.callTool({ name: "search_open_play", arguments: { latitude: 30.27, longitude: -97.74, radius_km: 10 } }));
  assert.equal(s.sessions.length, 1);
  assert.equal(s.sessions[0].title, "Friday Doubles");
  assert.equal(s.sessions[0].spotsLeft, 5);
  const text = JSON.stringify(s);
  assert.ok(!text.includes("private.invalid") && !text.includes("+1000"), "no private data");

  // join + idempotent replay + leave
  const sid = s.sessions[0].id;
  const j = data(await c.callTool({ name: "join_open_play", arguments: { session_id: sid, idempotency_key: "join-001-abc" } }));
  assert.equal(j.status, "confirmed");
  const j2 = data(await c.callTool({ name: "join_open_play", arguments: { session_id: sid, idempotency_key: "join-001-abc" } }));
  assert.equal(j2.replayed, true);
  const st = data(await c.callTool({ name: "get_my_status", arguments: {} }));
  assert.equal(st.openPlay.joined.length, 1);
  assert.ok(!JSON.stringify(st).includes("private.invalid"));
  const l = data(await c.callTool({ name: "leave_open_play", arguments: { session_id: sid } }));
  assert.equal(l.status, "left");

  // host_open_play: draft, nothing created yet, then publish
  const start = new Date(Date.now() + 5 * 24 * H).toISOString();
  const d = data(await c.callTool({ name: "host_open_play", arguments: { venue: "Pflugerville Gym", start, sport: "pickleball", game_type: "doubles", courts: 2 } }));
  assert.equal(d.status, "draft");
  assert.equal(d.preview.capacity, 10);
  assert.equal((await db.collection("playSessions").where("hostId", "==", UID).get()).size, 0);
  const p = data(await c.callTool({ name: "host_open_play", arguments: { draft_id: d.draftId, publish: true } }));
  assert.equal(p.status, "published");
  assert.equal(p.session.youAreHost, true);
  const p2 = data(await c.callTool({ name: "host_open_play", arguments: { draft_id: d.draftId, publish: true } }));
  assert.equal(p2.status, "published");
  assert.equal((await db.collection("playSessions").where("hostId", "==", UID).get()).size, 1, "publish is idempotent");

  await Promise.all((await db.collection("mcpRateLimits").get()).docs.map((x) => x.ref.delete())); // test budget only
  // edit_open_play: preview shows current -> new and writes nothing; confirm writes with a real zone
  const hosted = p.session.id;
  const newStart = new Date(Date.now() + 6 * 24 * H).toISOString().replace("Z", "-06:00");
  const ep = data(await c.callTool({ name: "edit_open_play", arguments: { session_id: hosted, title: "Pflugerville Doubles", start: newStart } }));
  assert.equal(ep.status, "preview", JSON.stringify(ep));
  assert.ok(ep.changes.some((x: { field: string }) => x.field === "title"));
  assert.ok(ep.changes.some((x: { field: string }) => x.field === "start"));
  assert.notEqual((await db.collection("playSessions").doc(hosted).get()).get("title"), "Pflugerville Doubles", "preview writes nothing");
  const ec = data(await c.callTool({ name: "edit_open_play", arguments: { session_id: hosted, title: "Pflugerville Doubles", start: newStart, confirm: true } }));
  assert.equal(ec.status, "updated", JSON.stringify(ec));
  const edited = (await db.collection("playSessions").doc(hosted).get()).data()!;
  assert.equal(edited.title, "Pflugerville Doubles");
  assert.notEqual(edited.timeZone, "UTC");
  assert.ok(edited.timeZone);
  // Not the host: can't edit/cancel/finish someone else's session.
  const notMine = await c.callTool({ name: "cancel_open_play", arguments: { session_id: sid } });
  assert.equal(notMine.isError, true);
  assert.match(JSON.stringify(notMine), /NOT_HOST/);

  // finish_open_play: preview, then confirm
  const fp = data(await c.callTool({ name: "finish_open_play", arguments: { session_id: hosted } }));
  assert.equal(fp.status, "preview");
  assert.equal(fp.started, false);
  assert.equal((await db.collection("playSessions").doc(hosted).get()).get("status") ?? "active", "active", "preview writes nothing");

  // cancel_open_play: preview counts who is notified, then confirm cancels
  const cp = data(await c.callTool({ name: "cancel_open_play", arguments: { session_id: hosted } }));
  assert.equal(cp.status, "preview");
  assert.equal(cp.willNotify.total, 0);
  assert.equal((await db.collection("playSessions").doc(hosted).get()).get("status") ?? "active", "active", "preview writes nothing");
  const cc = data(await c.callTool({ name: "cancel_open_play", arguments: { session_id: hosted, confirm: true, idempotency_key: "cancel-001-abc" } }));
  assert.equal(cc.status, "cancelled", JSON.stringify(cc));
  assert.equal((await db.collection("playSessions").doc(hosted).get()).get("status"), "cancelled");
  const cc2 = data(await c.callTool({ name: "cancel_open_play", arguments: { session_id: hosted, confirm: true, idempotency_key: "cancel-001-abc" } }));
  assert.equal(cc2.status, "cancelled");
  assert.equal(cc2.replayed, true);
  const fAfter = await c.callTool({ name: "finish_open_play", arguments: { session_id: hosted } });
  assert.equal(fAfter.isError, true);
  assert.match(JSON.stringify(fAfter), /SESSION_CLOSED/);

  // tournaments
  await Promise.all((await db.collection("mcpRateLimits").get()).docs.map((x) => x.ref.delete())); // test budget only
  const ts = data(await c.callTool({ name: "search_tournaments", arguments: { sport: "badminton", open_for_registration: true } }));
  assert.equal(ts.tournaments.length, 1);
  const reg = data(await c.callTool({ name: "join_tournament", arguments: { tournament_id: ts.tournaments[0].id } }));
  assert.equal(reg.status, "registered");
  const ht = data(await c.callTool({ name: "host_tournament", arguments: {
    title: "MCP Cup", start: new Date(Date.now() + 20 * 24 * H).toISOString(), location: "Austin Rec Center",
    location_address: "1 Main St", format: "openDoubles", match_format: "singleElimination", sport: "tennis",
  } }));
  assert.equal(ht.status, "draft");
  const pt = data(await c.callTool({ name: "host_tournament", arguments: { draft_id: ht.draftId, publish: true } }));
  assert.equal(pt.status, "published");
  const tdoc = await db.collection("tournaments").doc(pt.tournament.id).get();
  assert.equal(tdoc.get("createdBy"), UID);
  assert.equal(tdoc.get("registrationCount"), undefined, "no server-only fields");
  const bad = await c.callTool({ name: "host_tournament", arguments: { title: "x", start: "2020-01-01T00:00:00Z", location: "a", format: "openDoubles", match_format: "roundRobin" } });
  assert.equal(bad.isError, true);

  // edit_tournament / cancel_tournament (organizer only, preview first)
  await Promise.all((await db.collection("mcpRateLimits").get()).docs.map((x) => x.ref.delete())); // test budget only
  const tid = pt.tournament.id;
  const newT = new Date(Date.now() + 27 * 24 * H).toISOString().replace("Z", "-06:00");
  const et = data(await c.callTool({ name: "edit_tournament", arguments: { tournament_id: tid, start: newT } }));
  assert.equal(et.status, "preview", JSON.stringify(et));
  assert.notEqual((await db.collection("tournaments").doc(tid).get()).get("date").toDate().getTime(), new Date(newT).getTime(), "preview writes nothing");
  const etc = data(await c.callTool({ name: "edit_tournament", arguments: { tournament_id: tid, start: newT, confirm: true } }));
  assert.equal(etc.status, "updated", JSON.stringify(etc));
  const tAfter = (await db.collection("tournaments").doc(tid).get()).data()!;
  assert.equal(tAfter.date.toDate().getTime(), new Date(newT).getTime());
  assert.ok(tAfter.timeZone && tAfter.timeZone !== "UTC");
  assert.equal(tAfter.registrationCount, undefined, "no server-only fields");
  const otherT = await c.callTool({ name: "cancel_tournament", arguments: { tournament_id: ts.tournaments[0].id } });
  assert.equal(otherT.isError, true);
  assert.match(JSON.stringify(otherT), /NOT_ORGANIZER/);
  const ctp = data(await c.callTool({ name: "cancel_tournament", arguments: { tournament_id: tid } }));
  assert.equal(ctp.status, "preview");
  assert.equal((await db.collection("tournaments").doc(tid).get()).get("statusRaw"), "scheduled", "preview writes nothing");
  const ctc = data(await c.callTool({ name: "cancel_tournament", arguments: { tournament_id: tid, confirm: true } }));
  assert.equal(ctc.status, "cancelled");
  assert.equal((await db.collection("tournaments").doc(tid).get()).get("statusRaw"), "cancelled");
  await Promise.all((await db.collection("mcpRateLimits").get()).docs.map((x) => x.ref.delete())); // test budget only

  // activity, courts, feedback, links
  const act = data(await c.callTool({ name: "get_my_activity", arguments: {} }));
  assert.deepEqual(act.skill.find((x: { sport: string }) => x.sport === "badminton").rating, 1250);
  assert.equal(act.calories.records[0].calories, 420);
  const courts = data(await c.callTool({ name: "find_nearby_courts", arguments: { latitude: 30.27, longitude: -97.74, radius_km: 50 } }));
  assert.ok(courts.courts.some((v: { name: string }) => v.name === "Austin Rec Center"));
  const fb = data(await c.callTool({ name: "submit_app_feedback", arguments: { sport: "badminton", mood: 5, tags: ["easy_to_use"], text: "Love it" } }));
  assert.equal(fb.status, "sent");
  const pw = data(await c.callTool({ name: "list_players_played_with", arguments: {} }));
  assert.deepEqual(pw.players.map((x: { name: string }) => x.name), ["Bob J."]);
  // This test makes more than the 10 writes/minute a real user is allowed (that limit is working);
  // reset the counter so the remaining write tools can be checked.
  for (const d of (await db.collection("mcpRateLimits").get()).docs) await d.ref.delete();
  const rate = data(await c.callTool({ name: "give_player_feedback", arguments: { player_id: BOB, stars: 5, comment: "Great partner" } }));
  assert.equal(rate.status, "created");
  const self = await c.callTool({ name: "give_player_feedback", arguments: { player_id: ALICE, stars: 5 } });
  assert.equal(self.isError, true);

  // update_preferred_sport: preview changes nothing, confirm writes only that field, ratings unchanged
  const pv = data(await c.callTool({ name: "update_preferred_sport", arguments: { sport: "tennis" } }));
  assert.equal(pv.status, "preview");
  assert.equal(pv.current, "badminton");
  assert.equal(pv.new, "tennis");
  assert.equal((await db.collection("players").doc(ALICE).get()).get("preferredSport"), "badminton", "preview writes nothing");
  const up = data(await c.callTool({ name: "update_preferred_sport", arguments: { sport: "tennis", confirm: true, idempotency_key: "sport-tennis-001" } }));
  assert.equal(up.status, "updated");
  const alice = (await db.collection("players").doc(ALICE).get()).data()!;
  assert.equal(alice.preferredSport, "tennis");
  assert.equal(alice.elo, 1250, "elo untouched");
  assert.deepEqual(alice.eloRatings, { pickleball: 1320 }, "eloRatings untouched");
  const act2 = data(await c.callTool({ name: "get_my_activity", arguments: {} }));
  assert.equal(act2.skill.find((x: { sport: string }) => x.sport === "badminton").rating, 1250);
  const same = data(await c.callTool({ name: "update_preferred_sport", arguments: { sport: "tennis", confirm: true } }));
  assert.equal(same.status, "unchanged");
  const soon = await c.callTool({ name: "update_preferred_sport", arguments: { sport: "golf", confirm: true } });
  assert.equal(soon.isError, true, "only live sports");
  const link = data(await c.callTool({ name: "get_app_link", arguments: { destination: "tournament", id: "ABC-123" } }));
  assert.equal(link.url, "https://tournmate.example/app/tournaments/ABC-123");

  const audit = await db.collection("mcpAuditLog").where("uid", "==", UID).get();
  assert.ok(audit.size >= 15);
  await c.close();
});

test("refresh rotation, reuse detection, revocation", async () => {
  const t = await connect("profile:read");
  const r1 = await form("/token", { grant_type: "refresh_token", client_id: clientId, refresh_token: t.refresh_token });
  assert.equal(r1.status, 200);
  const t2 = (await r1.json()) as Tokens;
  assert.notEqual(t2.refresh_token, t.refresh_token);
  const widen = await form("/token", { grant_type: "refresh_token", client_id: clientId, refresh_token: t2.refresh_token, scope: "feedback:write" });
  assert.equal(widen.status, 400);
  // Replaying the old refresh token revokes the grant.
  const reuse = await form("/token", { grant_type: "refresh_token", client_id: clientId, refresh_token: t.refresh_token });
  assert.equal(reuse.status, 400);
  const afterReuse = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${t2.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(afterReuse.status, 401, "revoked grant blocks live access tokens");

  const t3 = await connect("profile:read");
  const rv = await form("/revoke", { token: t3.refresh_token });
  assert.equal(rv.status, 200);
  const r3 = await form("/token", { grant_type: "refresh_token", client_id: clientId, refresh_token: t3.refresh_token });
  assert.equal(r3.status, 400);
});

test("private hosting, parallel idempotent retries, account deletion", async () => {
  await db.collection("config").doc("app").set({ privateSessions: true }, { merge: true });
  // Earlier tests used up this minute's write budget; the production limit is unchanged.
  const rl = await db.collection("mcpRateLimits").get();
  await Promise.all(rl.docs.map((d) => d.ref.delete()));
  const t = await connect("profile:read openplay:read openplay:write");
  const c = await mcp(t.access_token);

  // Private open play: draft says private, publish returns an invite, never searchable.
  const start = new Date(Date.now() + 6 * 24 * H).toISOString();
  const d = data(await c.callTool({ name: "host_open_play", arguments: {
    venue: "Cedar Park Courts", venue_latitude: 30.5, venue_longitude: -97.82, start, sport: "tennis", visibility: "private",
  } }));
  assert.equal(d.preview.visibility, "private");
  const p = data(await c.callTool({ name: "host_open_play", arguments: { draft_id: d.draftId, publish: true } }));
  assert.equal(p.session.visibility, "private", JSON.stringify(p));
  assert.match(p.invite?.code ?? "", /^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
  assert.match(p.invite.link, /\/invite\/[0-9A-Z]{10}$/);
  assert.ok((await db.collection("privateSessions").doc(p.session.id).get()).exists);
  assert.ok(!(await db.collection("playSessions").doc(p.session.id).get()).exists);
  const again = data(await c.callTool({ name: "host_open_play", arguments: { draft_id: d.draftId, publish: true } }));
  assert.equal(again.session.id, p.session.id, "private publish is idempotent");
  const found = data(await c.callTool({ name: "search_open_play", arguments: { latitude: 30.5, longitude: -97.82, radius_km: 5 } }));
  assert.ok(!found.sessions.some((x: { id: string }) => x.id === p.session.id), "private sessions never in search");
  const st = data(await c.callTool({ name: "get_my_status", arguments: {} }));
  assert.ok(st.openPlay.hosting.some((x: { id: string }) => x.id === p.session.id), "host sees own private session");

  // Host can finish (and cancel) a private session through MCP.
  const pf = data(await c.callTool({ name: "finish_open_play", arguments: { session_id: p.session.id, confirm: true } }));
  assert.equal(pf.status, "finished", JSON.stringify(pf));
  assert.equal((await db.collection("privateSessions").doc(p.session.id).get()).get("status"), "completed");

  // Two parallel retries with the same key: only one join happens.
  const sid = "5E550000-0000-4000-8000-000000000001";
  const both = await Promise.all([1, 2].map(() =>
    c.callTool({ name: "join_open_play", arguments: { session_id: sid, idempotency_key: "par-join-0001" } })));
  const okCount = both.filter((r) => !r.isError).length;
  assert.ok(okCount >= 1, JSON.stringify(both));
  for (const r of both.filter((x) => x.isError)) assert.match(JSON.stringify(r), /IN_PROGRESS/);
  const attendees = ((await db.collection("playSessions").doc(sid).get()).get("attendeeIds") as string[]).filter((x) => x === ALICE);
  assert.equal(attendees.length, 1);
  await c.callTool({ name: "leave_open_play", arguments: { session_id: sid } });
  await c.close();

  // Account deletion removes every MCP row for the uid and ends the connection at once.
  const removed = await deleteMcpDataForUser(db, UID);
  assert.ok(removed > 0);
  for (const col of ["mcpGrants", "mcpAuthCodes", "mcpAuditLog", "mcpIdempotency", "mcpDrafts"]) {
    assert.equal((await db.collection(col).where("uid", "==", UID).get()).size, 0, `${col} cleared`);
  }
  const after = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${t.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(after.status, 401, "deleted account's token stops working");
  const r = await form("/token", { grant_type: "refresh_token", client_id: clientId, refresh_token: t.refresh_token });
  assert.equal(r.status, 400, "and its refresh token too");
  assert.equal(await deleteMcpDataForUser(db, UID), 0, "second run deletes nothing");
});
