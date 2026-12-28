# TournMate MCP server

A public [Model Context Protocol](https://modelcontextprotocol.io) server so assistants (Muse, Claude, ChatGPT, etc.) can connect to a user's TournMate account with OAuth and search, host and join open play and tournaments, check status/activity and send feedback.

Branch: `muse-mcp`. Spec: `tournmate-mcp-server-spec.pdf` (shared separately).

> **Security rule for this repo:** no secrets, keys, tokens, service-account JSON or real credentials are ever committed. The only secret (`MCP_TOKEN_SECRET`) lives in Google Secret Manager (cloud) or `functions/.secret.local` (emulator, gitignored). Plain config lives in gitignored `functions/.env.*` files; only `functions/.env.example` (placeholders) is committed.

---

## What was added

All new code is under `functions/src/mcp/`. It is deployed as one HTTPS function, **`tournmateMcp`** (Cloud Functions v2, which runs on Cloud Run), in stateless mode with JSON responses (no long-lived SSE connections).

| File | Purpose |
|---|---|
| `mcp/index.ts` | `tournmateMcp` `onRequest` export (us-central1, public invoker, `secrets: [MCP_TOKEN_SECRET]`) |
| `mcp/app.ts` | HTTP router: MCP endpoint, OAuth endpoints, metadata, CORS, 401 challenge, rate limits |
| `mcp/config.ts` | `defineSecret` / `defineString` params, scope list, token lifetimes |
| `mcp/oauth.ts` | OAuth 2.1: DCR (RFC 7591), authorize + consent, token (PKCE S256), refresh rotation, revocation (RFC 7009), metadata (RFC 9728 / RFC 8414) |
| `mcp/loginPage.ts` | Hosted sign-in + consent page (Firebase Auth web SDK, strict nonce CSP) |
| `mcp/tokens.ts` | Access tokens (HS256 JWT via `jose`, 15 min, aud = `<MCP_PUBLIC_URL>/mcp`, sub = Firebase uid), PKCE check |
| `mcp/store.ts` | Server-only collections: `mcpClients`, `mcpAuthCodes`, `mcpGrants`, `mcpDrafts`, `mcpIdempotency`, `mcpAuditLog` |
| `mcp/rateLimit.ts` | Firestore fixed-window limits (`mcpRateLimits`) |
| `mcp/mcpServer.ts` | Tool registry (official `@modelcontextprotocol/sdk`), per-scope tool exposure, audit logging |
| `mcp/tools/*.ts` | Tool logic. Reuses the existing callables (`createSession`, `updateSession`, `cancelSession`, `finishSession`, `joinSession`, `leaveSession`, `register`, `submitFeedback`, `ratePlayer`) via `.run()`, so validation, limits and transactions are exactly the apps' |
| `mcp/test/unit.test.ts` | Unit tests (no emulator) |
| `mcp/test/flow.test.ts` | End-to-end OAuth + every tool against the Firestore emulator |

### Endpoints (all under `MCP_PUBLIC_URL`)

| Route | |
|---|---|
| `POST /mcp` | Streamable HTTP MCP endpoint (Bearer token). `GET`/`DELETE` return 405 (stateless). No token → `401` + `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource"` |
| `GET /.well-known/oauth-protected-resource` | RFC 9728 |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 (also served at `/.well-known/openid-configuration` for clients using a path-based issuer) |
| `POST /register` | Dynamic client registration (public clients, PKCE only, https or loopback redirect URIs) |
| `GET /authorize`, `POST /authorize/decision` | Sign in with the TournMate account, approve scopes |
| `POST /token` | `authorization_code` (+PKCE) and `refresh_token` (rotating; reuse revokes the grant) |
| `POST /revoke` | Revoke a refresh token (ends the connection immediately; live access tokens are rejected because `/mcp` checks the grant on every call) |
| `GET /healthz` | Health check |

### Scopes and tools

| Scope | Tools |
|---|---|
| `openplay:read` | `search_open_play` |
| `openplay:write` | `host_open_play` (draft → publish), `edit_open_play`, `cancel_open_play`, `finish_open_play` (host only; preview → `confirm: true`), `join_open_play`, `leave_open_play` |
| `tournaments:read` | `search_tournaments`, `get_tournament` |
| `tournaments:write` | `host_tournament` (draft → publish), `edit_tournament`, `cancel_tournament` (organizer only; preview → `confirm: true`), `join_tournament` |
| `profile:read` | `get_my_status`, `get_my_activity` (skill/Elo + calorie records) |
| `profile:write` (opt-in, not a default scope) | `update_preferred_sport` (preview → `confirm: true`; writes only `preferredSport` on the caller's own player doc; ratings never move) |
| `courts:read` | `find_nearby_courts` |
| `feedback:write` | `submit_app_feedback`, `list_players_played_with`, `give_player_feedback` |
| (any) | `get_app_link` |

21 tools in total. Host/organizer management tools are preview first: without `confirm: true` they return the session or tournament, what would change (current → new) and who would be notified, and write nothing.

* `edit_open_play` runs `updateSession` (same validation; once anyone besides the host has joined, start, length, game type, sport, cost and venue are locked). A new start is always saved with an IANA `timeZone` (explicit `time_zone`, else the session's own zone if the offset matches, else inferred from the offset), never UTC. `time_zone` alone fixes an older session saved as UTC.
* `cancel_open_play` runs `cancelSession`: joined and waitlisted players (not the host) get a "Session Cancelled" notification; a private session's invite code/link is revoked. Frees one of the host's 3 upcoming-session slots.
* `finish_open_play` runs `finishSession` (`status: "completed"`, like the app's Finish button). The preview says when the session hasn't started yet.
* `edit_tournament`: there is no tournament update callable (the apps write the doc under `firestore.rules`), so it writes only organizer-editable fields (title, start + timeZone, registration deadline, duration, location fields, prize info), never `tournamentServerFields()`, `createdBy` or `statusRaw`. Start, deadline and duration lock once `drawMade`. Moving the date does not notify registered players; the preview warns with the count.
* `cancel_tournament` sets `statusRaw: "cancelled"`, which `triggers/onTournamentCancelled.ts` turns into a "Tournament Cancelled" notification to every registered player.

Hosting is always two steps: the first call stores a draft in `mcpDrafts` and returns a preview; nothing is published until a second call with `{ draft_id, publish: true }`. Write tools accept an `idempotency_key`. Every call is written to `mcpAuditLog`. Tools never return another player's email, phone, location or date of birth (only id + "First L." name).

### Existing files changed (minimal wiring only)

* `functions/src/index.ts` – one added line: `export { tournmateMcp } from "./mcp";`
* `functions/package.json` – dependencies `@modelcontextprotocol/sdk`, `jose`, `zod`; scripts `test:mcp`, `test:emulator-mcp`
* `.gitignore` and `functions/.gitignore` – ignore local secret/config files

No existing callable, trigger, rule or index was changed. New collections are server-only and already denied to clients by the final deny-all in `firestore.rules`. No new composite indexes are needed.

---

## 1. Install and build

```bash
cd ~/tournmate-server            # i.e. /Users/SVADDI1/tournmate-server
git checkout muse-mcp
cd functions
npm install
npm run build
```

## 2. Tests

```bash
# Unit + HTTP smoke tests (no emulator)
npm run test:mcp

# End-to-end against the Firestore emulator (demo project; no real data, no secrets needed)
npm run test:emulator-mcp
```

The emulator test runs the real HTTP handler on localhost, registers a client, does authorize → token with PKCE, calls every tool through the official MCP client, then checks refresh rotation, refresh-token reuse detection and revocation. The token-signing key in tests is random per run, and Firebase ID-token checks are stubbed, so no secret file is needed for tests.

For running the function itself in the emulator (`npm run serve`), create `functions/.env.local` from `.env.example` and a gitignored `functions/.secret.local` containing `MCP_TOKEN_SECRET=` followed by the output of `openssl rand -base64 48`.

## 3. Pre-push checklist (run every time before `git push`)

```bash
cd ~/tournmate-server
git status                                   # review every file
git diff --cached --name-only                # what is staged
git diff --cached                            # read the staged changes

# Must print nothing:
git diff --cached --name-only | grep -Ei '(^|/)\.env($|\.)|\.secret\.local$|service-account.*\.json$|\.pem$|\.key$|\.p12$' | grep -v '\.env\.example$'

# Must print nothing (looks for secret-shaped values in staged changes):
git diff --cached -U0 | grep -E '^\+' | grep -Ei 'BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY|"private_key"|AIza[0-9A-Za-z_-]{35}|ya29\.|sk_(live|test)_|MCP_TOKEN_SECRET *= *[^ <]'

# Confirm the ignore rules work (each file should be listed as ignored):
git check-ignore -v functions/.env.tournmate-dev functions/.env.tournmate-prod functions/.secret.local
```

- [ ] No `.env`, `.env.<project>`, `.secret.local`, service-account JSON, `.pem` or `.key` file is staged
- [ ] Only `functions/.env.example` (placeholders) is staged from the env files
- [ ] Both grep checks print nothing

## 4. Commit

```bash
git add .gitignore functions/.gitignore functions/.env.example functions/package.json functions/package-lock.json \
        functions/src/index.ts functions/src/mcp MCP_README.md
git status                                   # re-check: nothing else staged
git commit -m "Add TournMate public MCP server with OAuth 2.1 (functions/src/mcp)"
git push -u origin muse-mcp
```

## 5. Test on dev first

`.firebaserc` aliases: `default`/`dev` = `tournmate-dev`, `prod` = `tournmate-prod`. The only exported function is **`tournmateMcp`**, so `--only functions:tournmateMcp` deploys just the MCP server and leaves every other function untouched.

Nothing in the code is tied to a domain: the issuer, the token audience, the metadata URLs and the sign-in page are all built from `MCP_PUBLIC_URL`, read per project from `functions/.env.<projectId>` (gitignored). Dev and prod each get their own URL, Firebase sign-in config and signing secret.

### 5.1 Local emulator test

```bash
cd ~/tournmate-server/functions
npm run test:mcp              # unit + HTTP smoke tests
npm run test:emulator-mcp     # full OAuth + every tool against the Firestore emulator (fake demo data)
```

### 5.2 Dev config (local file, never committed)

```bash
cd ~/tournmate-server/functions
cp .env.example .env.tournmate-dev
```

Edit `functions/.env.tournmate-dev`:

* `MCP_PUBLIC_URL` – for the first deploy use `https://us-central1-tournmate-dev.cloudfunctions.net/tournmateMcp`; after it's deployed, switch to the Cloud Run URL (5.4)
* `MCP_APP_LINK_BASE` – the dev deep-link base (or the prod one if dev builds use the same links)
* `MCP_FIREBASE_WEB_API_KEY`, `MCP_FIREBASE_AUTH_DOMAIN` – from the **tournmate-dev** web app (Firebase console → Project settings → Your apps)

### 5.3 Dev signing secret (Secret Manager; never typed, printed or saved)

```bash
openssl rand -base64 48 | tr -d '\n' | firebase functions:secrets:set MCP_TOKEN_SECRET --project dev --data-file=-
```

### 5.4 Deploy only the MCP function to dev

```bash
cd ~/tournmate-server
firebase deploy --only functions:tournmateMcp --project dev
```

Find its default HTTPS URLs (no custom domain needed):

```bash
gcloud run services describe tournmatemcp --region us-central1 --project tournmate-dev --format='value(status.url)'
#   -> https://tournmatemcp-<hash>-uc.a.run.app   (also shown in Cloud console → Cloud Run)
```

**Use the `run.app` URL.** It serves the endpoints at the origin root, so every MCP client finds the OAuth metadata. (The `cloudfunctions.net/tournmateMcp` URL also works with clients that fall back to `<issuer>/.well-known/openid-configuration`, which this server serves, but some clients only look at the origin root.)

Set `MCP_PUBLIC_URL=https://tournmatemcp-<hash>-uc.a.run.app` in `functions/.env.tournmate-dev` and redeploy:

```bash
firebase deploy --only functions:tournmateMcp --project dev
```

Then add `tournmatemcp-<hash>-uc.a.run.app` to **Firebase console (tournmate-dev) → Authentication → Settings → Authorized domains** so Google sign-in works on the consent page.

### 5.5 Smoke test the dev URL

```bash
DEV=https://tournmatemcp-<hash>-uc.a.run.app
curl -s  $DEV/healthz                                         # {"ok":true}
curl -s  $DEV/.well-known/oauth-protected-resource            # resource = $DEV/mcp
curl -s  $DEV/.well-known/oauth-authorization-server          # issuer = $DEV
curl -si -X POST $DEV/mcp | grep -i www-authenticate          # Bearer resource_metadata="$DEV/.well-known/..."
```

### 5.6 Connect with a dev test account

* **MCP Inspector:** `npx @modelcontextprotocol/inspector` → transport "Streamable HTTP" → URL `$DEV/mcp` → Connect → sign in with a **tournmate-dev test account** → approve scopes → list tools and try them (search, a host draft, join/leave on a test session, get_my_status).
* **Muse:** ask Muse to connect the MCP server at `$DEV/mcp`, sign in with the same dev test account, and run a few requests ("find open play near Austin", "draft an open play session for Saturday", "what am I signed up for?").
* Check Firestore in tournmate-dev: `mcpClients`, `mcpGrants`, `mcpAuditLog` and `mcpDrafts` fill in; drafts only become `playSessions`/`tournaments` after a publish call.
* Disconnect test: revoke from the client (or delete the `mcpGrants` doc); the next `/mcp` call returns 401.

### 5.7 Only then: prod

```bash
cd ~/tournmate-server/functions
cp .env.example .env.tournmate-prod           # prod values: prod web app config, prod URL
openssl rand -base64 48 | tr -d '\n' | firebase functions:secrets:set MCP_TOKEN_SECRET --project prod --data-file=-
cd ..
firebase deploy --only functions:tournmateMcp --project prod
```

Same as dev: read the prod `run.app` URL (or map the final domain, e.g. `mcp.tournmate.com`, to the `tournmatemcp` Cloud Run service), set `MCP_PUBLIC_URL` in `.env.tournmate-prod`, redeploy, add the domain to prod Auth's authorized domains, and repeat the 5.5 smoke test.

Use a different secret for each project. Rotating it later invalidates current access tokens only; clients get new ones with their refresh token, so users don't have to reconnect.

### Retention / TTL (required before production)

Every MCP collection carries an `expiresAt` field. Turn on a Firestore TTL policy for each one, once per project (dev and prod), or these collections grow forever:

```bash
for c in mcpClients mcpAuthCodes mcpGrants mcpAuditLog mcpIdempotency mcpDrafts mcpRateLimits; do
  gcloud firestore fields ttls update expiresAt --collection-group=$c --enable-ttl --project=tournmate-dev --async
done
```

Retention: audit log 90 days, idempotency results 30 days, drafts 7 days, auth codes 2 minutes, rate-limit counters minutes, grants 30 days after the user connected (they reconnect after that), clients 30 days after registration if never used (each use extends it). TTL deletion can lag up to a day; the server also checks `expiresAt` itself. Rows written before this change have no `expiresAt` and are never TTL-deleted.

### Security notes

- **Consent page:** client names are self-chosen, so the page always shows the host access is sent to, in bold. Only hosts in `src/mcp/clientTrust.ts` (`VERIFIED_CLIENT_HOSTS`) get a "Verified app" badge; everything else gets a warning. Names containing "TournMate"/"official", or a known assistant's name without its verified host, are replaced with "MCP client" at registration.
- **Per-IP limits** use the right-most `X-Forwarded-For` hop (the one Google's front end appends). If you put an external HTTPS load balancer in front for a custom domain, pass `trustedProxyHops = 1` to `clientIp`.
- **Callables:** MCP runs only the callables listed in `src/mcp/callables.ts`, without the onCall wrapper (no App Check, no email/email_verified on the token). Read the warning there before adding one.
- **Account deletion:** `cleanupAccount` calls `deleteMcpDataForUser`, which deletes the user's grants, codes, audit rows, idempotency results and drafts.

---

### Private sessions

- `host_open_play` takes `visibility: "private"` (needs `config/app.privateSessions = true`, like the apps). The draft preview says public/private; publishing returns the invite code and link for the host to share.
- `search_open_play` lists public sessions only; private sessions never appear.
- `join_open_play` joins a private session only if the host invited the player in the app (`joinSession` returns NOT_INVITED otherwise). Joining by invite code is not offered over MCP in v1.
- `get_my_status` includes private sessions the user hosts, joined or is waitlisted for (`memberUids`).

## Open questions / assumptions

1. **Domains.** Spec proposes `https://mcp.tournmate.com/mcp` with auth at `auth.tournmate.com`. This build serves the MCP endpoint and the authorization server from **one** origin (`MCP_PUBLIC_URL`, set per project), which is simpler and spec-compliant. Dev can use the default `run.app` URL; for prod, confirm the domain and map it to the `tournmatemcp` Cloud Run service.
2. **Signing secret.** Only `MCP_TOKEN_SECRET` (Secret Manager). Tokens are HS256 because the same service issues and verifies them. If other services must verify tokens later, switch to an asymmetric key in Secret Manager + a JWKS endpoint.
3. **Library choice.** The spec suggests `oidc-provider`. This build uses `jose` for token crypto and a small, tested OAuth layer limited to what MCP needs (public clients, PKCE S256 only, no implicit/password grants). If you prefer `oidc-provider`, the handlers in `oauth.ts` are the only part to replace.
4. **Cloud Run vs Functions.** Spec prefers Cloud Run for SSE. Stateless JSON mode avoids long-lived connections, so a v2 function (which is Cloud Run) is enough. Moving to a standalone Cloud Run service later only needs a small `server.ts` wrapper around `createMcpApp`.
5. **Calories (TODO).** `calorieRecords` is written by the apps; its field names aren't in this repo. `get_my_activity` returns the raw numeric/date fields without interpreting them. Confirm the schema and replace with typed totals.
6. **Courts (TODO).** There's no courts collection. `find_nearby_courts` lists venues from upcoming open play and tournaments, and says availability isn't tracked.
7. **Tournament creation.** There's no create-tournament callable (apps write directly). `host_tournament` publishes free tournaments only, with the apps' fields, `validateCreateTournament`, the live-sport check and the 5-per-day cap; no `formatConfigData`/`scoringConfigData` (sport defaults). Confirm no other field is required by the apps. Cricket/team entries and paid tournaments are out of scope for v1.
8. **Player feedback.** MCP adds one guard the app doesn't have: you can only rate someone you shared an open-play session or tournament with in the last 90 days.
9. **App feedback platform.** `submitFeedback` stores `appPlatform: null` for MCP. Add an `"mcp"` value if you want to tell them apart.
10. **Deep links.** `get_app_link` builds `MCP_APP_LINK_BASE/open-play/{id}`, `/tournaments/{id}`, etc. Confirm against the apps' universal-link / app-link routes.
11. **Connected apps UI / account deletion.** `revokeAllForUser()` in `store.ts` is ready for a future "Connected apps" screen and should be called from the account-deletion flow.
