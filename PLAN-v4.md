# PLAN-v4.md: Universal API Server v4 master plan

> Written 2026-12-02. Updated 2026-12-03: v3.9.0 is shipped (PART A complete) and `universal-api-db-v4` is created (id `7091410f-8518-4d6a-95c3-ce8dff2cd869`). Execution plan for finishing the v3 line, forking into v4 on a fresh D1 database, then shipping auth completion, admin ops, comms and multi-tenancy as v4.x releases. The next agent in charge reads this together with UPGRADE.md, HANDOFF-v3.7.md and CHANGELOG.md.

## 0. Where we are (v3.9 state)

- Live: https://universal-api-server-v3.ecomadebisi8-94e.workers.dev (version 3.9.0)
- v3.8 shipped: OpenAPI 3.1 + Swagger UI at /docs and /openapi.json (48 paths, 10 module tags)
- v3.9 shipped: spec repair (ai chat messages[], ai embed texts[], 61 operationIds) + JS SDK (`~/uas-kestrel-12e461`) + Python SDK (`~/uas-python`) + examples
- Tests: 60/60 in tests/test-v3.7.mjs (58 server + 2 SDK smokes; appended per release, no new .mjs per release within the v3 line)
- DB: universal-api-db-v3 (id 493d267b-4661-40ee-9d3f-cf2e9083a5a3); v4 DB already created (see PART B)
- Release ritual per version: own private repo universal-api-server-v3.x, tag, CHANGELOG entry, milestone email to adebisitemiloluwa8@gmail.com (v3.9 ritual complete: repo, tag, CHANGELOG, email)

## PART A: v3.9, the last v3 release (SDKs) — ✅ DONE 2026-12-03

Goal: make the server usable from anywhere with typed clients. Additive only, zero behavior changes, so the v4 fork diff stays clean.

**Completion note:** all 7 steps shipped as v3.9.0 (commit 9d0e95f, live, repo + tag + CHANGELOG + milestone email). SDKs live at `~/uas-kestrel-12e461` (JS) and `~/uas-python` (Python), both 10/10 live smoke, wired into tests/test-v3.7.mjs (60/60 total). Publish names (npm/PyPI) were never confirmed with the user, so publishing stays open.

| # | Step | Notes |
|---|------|-------|
| 1 | Base source | `GET /openapi.json` already emits the full spec (48 paths, 10 tags, bearerAuth + apiKeyAuth). Nothing to rebuild. |
| 2 | JS SDK (npm) | Thin zero-dep typed client on fetch. Types from `openapi-typescript`, methods hand-written (skip `openapi-generator`, too heavy). Surface: auth (register, login, refresh, logout, me), api keys, apps, db items, ai chat + memory, webhooks + HMAC signature verify helper. Publish name confirmed with the user before pushing. |
| 3 | Python SDK (PyPI) | `httpx` based client, same surface, plus signature verify helper (`hmac` + `hashlib`). |
| 4 | Docs | README per SDK with quickstart + link to the live `/docs`. |
| 5 | Tests | Append SDK smoke tests to `tests/test-v3.7.mjs`: install from the local tarball, exercise login + AI chat + items CRUD against live. |
| 6 | Example apps | A tiny Node script + a Python script in the release repo showing real usage end to end. |
| 7 | Ship the ritual | Repo `universal-api-server-v3.9`, tag `v3.9.0`, CHANGELOG entry, milestone email. |

Why v3.9 stays boring: v4.0 forks the whole folder. Every extra change in v3.9 is one more thing to carry across and explain.

## PART B: the v4.0 fork (one-time setup, agent in charge + user)

### B1. User steps

1. **Create the new D1 database** — ✅ DONE 2026-12-03 (agent ran it with user approval)
   ```
   wrangler d1 create universal-api-db-v4
   ```
   Result: id `7091410f-8518-4d6a-95c3-ce8dff2cd869`, region WEUR.
2. **USER: pick the worker name strategy**
   - Recommended: a NEW worker `universal-api-server-v4` so the v3 worker keeps serving while v4 is proven
   - Cutover style: same worker name, swap `database_id` (v3 goes down the moment v4 deploys)
3. **USER: confirm secrets reuse** (JWT_SECRET freshly generated, B2 keys re-used from v3, Brevo key comes later in v4.4)

### B2. Agent steps (the fork)

1. Copy `universal-api-server-v3` to `universal-api-server-v4` (full copy)
2. Clean the copy: delete `.git` (fresh init later), delete `.wrangler/` local dev state, keep `node_modules` and `.dev.vars` (gitignored)
3. `wrangler.toml`: `name = "universal-api-server-v4"`, `database_name = "universal-api-db-v4"`, `database_id = "7091410f-8518-4d6a-95c3-ce8dff2cd869"`; keep `[triggers]` crons and `compatibility_date`
4. Version reset: `src/version.ts` to 4.0.0, `package.json` to 4.0.0
5. CHANGELOG.md: new `[4.0.0]` entry at top: the fork, fresh DB, no data migration, what is intentionally unchanged
6. Rename titles: test-ui page titles v3.1 to v4, README headers
7. Secrets + vars on the new worker:
   - `wrangler secret put JWT_SECRET` (fresh: `openssl rand -hex 32`)
   - `wrangler secret put B2_KEY_ID` / `B2_APP_KEY` (same values as v3)
   - vars: `ADMIN_EMAILS` = both owner emails, `ENVIRONMENT=production`, `CORS_ORIGINS` if used, `WEBHOOKS_ENABLED`, `REALTIME_ENABLED`
8. First deploy + verify: `npx wrangler deploy` (re-run once if the metrics dispatcher network error shows, known flake)
   - Schema self-creates on the first request (`ensureAuthTablesOnce`), so NO remote migration is needed
   - Do NOT use `wrangler d1 execute --remote` on this machine, it hangs; debug with `wrangler tail`
   - Register the owner account fresh (the new DB has zero users) with an ADMIN_EMAILS email
   - Verify: `GET /health`, `/api/v1/admin/stats`, `/docs`
9. Tests: create `tests/test-v4.mjs` (new growing file for the v4 line; the no-new-file rule was a v3-line rule) with a smoke pass over every v3 feature, then append per release like the v3 line did
10. Repo + tag: git init, private repo `universal-api-server-v4`, push, tag `v4.0.0`, milestone email
11. test-ui Pages: enable GitHub Pages on the v4 repo, update the API base URL in the test-ui store to the new worker URL

### B3. What does NOT migrate (by design)

- users, refresh tokens, api keys, apps, items, conversations, memories, webhooks, events all start empty on `universal-api-db-v4`
- If data must move later: the v4.2 data export plus an import script; decide with the user then, not during the fork

### B4. v3 sunset plan

- Keep the v3 worker live until v4.x is proven in real use (target: after v4.3)
- Then move any traffic, archive the v3 worker, final v3.9.x tag, cutover note in CHANGELOG

## PART C: the v4.x feature plan

Legend: 🟢 quick win · 🟡 medium · 🔴 project

### v4.0 Identity completion (fork + the auth gaps that matter)

Theme: finish the auth story and fix the role/security inconsistencies found in the v3.8 audit. Nothing here needs email delivery (that is v4.4).

| # | Feature | Why | Effort |
|---|---------|-----|--------|
| 1 | ✅ Password reset: `POST /auth/forgot` + `POST /auth/reset` (OTP based) — shipped in v4.1.0 | Users forget passwords; the OTP machine already exists, this wires it to a reset instead of a login | 🟢 |
| 2 | Email verification: token at register, `POST /auth/verify-email` + resend — DEFERRED by the user 2026-12-05, lands with Brevo in v4.4 | Anyone can register any email today, and OTP login means full access, so unverified inboxes are a real risk | 🟡 |
| 3 | ✅ Sessions: `GET /auth/sessions` + `DELETE /auth/sessions/:id` — shipped in v4.1.0 (device labels, current flagged) | Today it is logout-all or nothing; users want per-device sign out | 🟢 |
| 4 | ✅ Token version (`pv` claim) — shipped in v4.1.0; the check reads D1, not KV (KV writes lag up to 60s globally and would weaken the kill switch) | Stateless access tokens live 15 min; `pv` lets a password change or force-logout kill sessions instantly | 🟡 |
| 5 | ✅ Role system fixed — shipped in v4.1.0 as the `admins` table (owner/admin/readonly); only the owner (ADMIN_EMAILS) can mint or revoke grants; readonly = partial access (reads only, no logs, no writes) | Today promoting to admin in the DB gives zero access (the guard checks email only) and demoting removes zero access. On role change also revoke refresh tokens + bump `pv` | 🟡 |
| 6 | ✅ Zod validation on auth + admin bodies — shipped in v4.1.0 (`src/lib/validate.ts`, 400 `invalid_body` + field issues) | Field-level 400s instead of hand-rolled checks | 🟡 |
| 7 | ✅ Self-serve account deletion `DELETE /auth/account` — shipped in v4.1.0 (full cascade; owners refused) | GDPR-ish hygiene; password confirm, cascade keys and sessions | 🟢 |
| 8 | ✅ `tests/test-v4.mjs` smoke suite over every v3 feature — 94/94 live as of v4.1.0 | Prove the fork is equivalent before building on it | 🟡 |

Definition of done for v4.0: fork live on the new DB, smoke suite green, role fix deployed, password reset usable with echoed codes in dev.

### v4.1 Auth hardening

| # | Feature | Why | Effort |
|---|---------|-----|--------|
| 1 | Per-account login lockout (10 fails, 15 min lock) | The v3 limiter is per-IP only; credential stuffing across IPs sails through | 🟢 |
| 2 | OTP resend cooldown (60s per email, 5/hour cap) | `send-otp` can be spammed to email-bomb a user | 🟢 |
| 3 | Refresh token reuse detection (token families) | A stolen already-rotated refresh token is silently rejected today; reuse should kill the whole family | 🟡 |
| 4 | Breached password check (HIBP k-anonymity range endpoint, free) | Stop the worst passwords without storing anything | 🟢 |
| 5 | Password policy: configurable min length (default 10) + strength guidance | 8 chars is weak | 🟢 |
| 6 | Per-route rate limits: auth 10/min, admin 30/min, health 300/min | One global limiter cannot express intent | 🟢 |
| 7 | Structured error codes (`account_locked`, `invalid_otp`, `token_reused`) | Clients (and the v3.9 SDKs) can react programmatically | 🟢 |
| 8 | Turnstile on register/login/forgot behind `CAPTCHA_ENABLED` | Free on Cloudflare, same ecosystem, stops bots | 🟡 |

### v4.2 Admin ops 1

| # | Feature | Why | Effort |
|---|---------|-----|--------|
| 1 | ✅ Audit trail: `admin_audit` table (actor, action, target, detail, ts) + `GET /admin/audit` — SHIPPED in v4.2.0 | `logRequest` records the endpoint but not who changed what | 🟡 |
| 2 | ✅ User management: suspend/ban/reactivate/force-logout/delete (+ `users.status`, guards) — SHIPPED in v4.2.0 | Today an admin cannot stop a bad actor at all | 🟡 |
| 3 | Status enforcement in `jwtAuth` (KV-cached user status) | A banned user's tokens must die immediately | 🟡 |
| 4 | Runtime admins: `admins` table + `GET/POST/DELETE /admin/admins` | Adding an admin today means an env change + redeploy | 🟢 |
| 5 | ✅ Maintenance mode flag (`MAINTENANCE_MODE`, whole API 503 for non-admins) — SHIPPED in v4.2.0 | Safe deploys | 🟢 |
| 6 | ✅ Data export: `GET /admin/export?type=users|logs|items|audit` JSON/CSV — SHIPPED in v4.2.0 | Required before risky schema work | 🟢 |

### v4.3 Admin ops 2 + observability

| # | Feature | Why | Effort |
|---|---------|-----|--------|
| 1 | Admin-wide SSE stream `GET /admin/events` (full bus) | Make `admin.html` live instead of button-refresh | 🟡 |
| 2 | Cross-module stats: webhook outbox health, AI usage, event depth, rate-limit details | `/admin/stats` only counts the basics today | 🟡 |
| 3 | Analytics rollups: `daily_rollups` table fed by cron + `GET /admin/stats?range=7d|30d` | Trends, not just totals | 🟡 |
| 4 | Log filters + cursor pagination (status, path, user_id, from/to) | Offset pagination dies on D1 at scale | 🟢 |
| 5 | User detail `GET /admin/users/:id` (keys, apps, conversations, memories, sessions) | One call to debug a user | 🟡 |
| 6 | Admin key management: list + revoke ANY key by id | Users lose keys; admins must be able to kill them | 🟢 |
| 7 | Impersonation: `POST /admin/impersonate` gives a 15-min read-only token, hard-logged, self-expiring | Debug user issues without their password | 🟡 |
| 8 | Announcements: `banner` table + public `GET /banner` + admin CRUD, rendered by the test UI | Server-wide comms | 🟢 |
| 9 | Feature flags: `flags` table + middleware check + admin CRUD (per user/key) | Ship dark, enable per user | 🟡 |

### v4.4 Comms: OTP email + alerts (the deferred piece)

This is where "OTP sending later" lands. Everything before v4.4 that needs a code (reset, verification) works with the dev echo and becomes production-ready the day Brevo lands.

| # | Feature | Why | Effort |
|---|---------|-----|--------|
| 1 | Email provider abstraction (interface) + Brevo implementation | Swappable provider, one integration point | 🟡 |
| 2 | `send-otp` actually delivers via Brevo (`BREVO_API_KEY`, free tier, no card) | Production OTP login + password reset are both dead without it | 🟡 |
| 3 | Transactional templates: welcome, verify_email, reset_password, otp, security_alert | Consistent, branded emails | 🟡 |
| 4 | Email outbox table + cron delivery (reuse the v3.7 webhook outbox pattern) | Retries + dead letters for free | 🟡 |
| 5 | Security alerts: password-changed / new-IP-login emails with a per-user toggle | Users notice breaches | 🟢 |
| 6 | `email_log` table + admin view of sends | Support + debugging | 🟢 |

### v4.5 Multi-tenant workspaces (the deep schema change the fresh DB was made for)

| # | Feature | Why | Effort |
|---|---------|-----|--------|
| 1 | `workspaces` + `workspace_members` + `invitations` tables | Teams, not just solo users | 🔴 |
| 2 | Endpoints: `/workspaces` CRUD, members, invitations, role changes (owner/admin/member/guest) | The membership model everything else scopes to | 🔴 |
| 3 | Optional `workspace_id` on keys, apps, items, conversations | Keep personal data personal; add team scope | 🟡 |
| 4 | `requireWorkspaceMember(role)` middleware | One guard, reused everywhere | 🟡 |
| 5 | Auto-create a personal workspace for every new user; one-time backfill for users created in v4.0 to v4.4 | No orphan data at the switch | 🟡 |

## PART D: v5+ horizon (do not start before v4.5 ships)

- **OAuth2 provider**: `/oauth/authorize`, `/oauth/token`, PKCE, client registration
- **WebAuthn passkeys**: passwordless, phishing-proof login
- **TOTP 2FA + trusted devices**: authenticator apps, skip-OTP on trusted devices for 30 days
- **Durable Object rooms + WebSocket hub**: chat and notifications (the future messaging product)
- **Cloudflare Queues**: background jobs split (email sends, webhook delivery, exports) off cron
- **Custom domain + Zero Trust + multi-region D1 read replicas**: production polish at scale

Deliberately kept out of v4.x: 2FA and passkeys need their own ceremony work and would swamp the identity releases; they deserve their own versions.

## PART E: more suggestions (not yet in UPGRADE.md)

Already picked up by the plan above (mapped): Turnstile on auth endpoints (v4.1), HIBP breached-password check (v4.1), user security center with login history + download-my-data (v4.0/v4.2), email change flow with double verification (v4.4), API key reveal endpoint instead of echoing plaintext at every login (v4.0 polish), webhook test-send + replay from the admin console (v4.3), admin global search (v4.3).

Still unplaced backlog ideas:

1. **IP allowlist per API key** (optional): keys usable only from chosen networks; fits a v4.x hardening gap or v5
2. **Scheduled D1 backups to R2**: export API / time travel snapshots on a cron; cheap insurance before the v4.5 schema change
3. **Structured JSON logging + Logpush to R2**: replaces the hono logger, makes logs searchable; do it as a v4.2 chore
4. **CI: GitHub Actions typecheck + tests on push**: day-one v4.0 chore, catches what the smoke suite covers
5. **Uptime monitoring**: `/health` with DB latency, wired to a free monitor (Cloudflare health checks or Better Stack free tier)
6. **Bulk admin ops**: `POST /admin/users/bulk` for mass role changes or suspensions
7. **Email provider alternatives**: Resend or Mailgun behind the same interface if Brevo limits bite
8. **TOTP 2FA and passkeys**: parked in v5+ on purpose

## PART F: rules for the v4 line

- **Test file**: `tests/test-v4.mjs` grows per release. The "no new .mjs per release" rule was a v3-line rule; the v4 line starts its own file.
- **Release ritual per minor**: local folder always holds the newest code; on ship, push a tagged snapshot to `universal-api-server-v4.<minor>`, tag `v<minor>.0`, CHANGELOG entry (newest first), milestone email to adebisitemiloluwa8@gmail.com.
- **Additive-first inside a minor**: breaking changes only on minor bumps, called out in CHANGELOG.
- **Secrets never in git**: `.dev.vars` stays gitignored; everything else via `wrangler secret put`.
- **Known machine quirks (carried forward)**: `wrangler d1 execute --remote` hangs here, use `wrangler tail`; `wrangler deploy` flakes once and works on re-run; crons are best-effort; D1 read-after-write lag is about 1s.
- **DB rule**: the local `wrangler.toml` is the source of truth for which database a folder talks to. Never point two codebases at one DB by accident.
- **Old DBs untouched**: `universal-api-db-v3` keeps serving the v3 worker; legacy `universal-api-db` stays archived.

## PART G: fork definition of done (checklist)

All done 2026-12-03 except B2 keys (values only the user has).

- [x] `universal-api-server-v4` folder exists, git init, `.wrangler` state wiped
- [x] `wrangler.toml`: name `universal-api-server-v4`, database `universal-api-db-v4` + new id
- [x] version 4.0.0 in `src/version.ts` + `package.json`
- [x] CHANGELOG `[4.0.0]` entry: fork, fresh DB, no data migration
- [x] secrets set on the new worker: JWT_SECRET fresh; B2 keys from the user's new bucket `universal-api-avatarsv4` (key `uas-avatar-keyv4`, endpoint s3.us-east-005.backblazeb2.com, region us-east-005). Avatar chain verified live 2026-12-05: one-call upload 200, signed display url returns real bytes, raw object 401 (private). tests/test-v4.mjs now 40/40.
- [x] ADMIN_EMAILS set on the new worker (both owner emails, carried in `[vars]`)
- [x] first deploy green, schema self-created, owner account registered (ecomadebisi8@gmail.com, password set, reported in chat)
- [x] `tests/test-v4.mjs` smoke suite green against the live v4 worker — 34/34
- [x] repo `universal-api-server-v4` created, pushed, tag `v4.0.0` — PUBLIC, not private: GitHub Pages requires public on the current plan (same as v3.1/v3.3)
- [x] GitHub Pages on for the test UI (https://ecomadebisi8-png.github.io/universal-api-server-v4/test-ui/index.html), API base updated to the v4 worker URL
- [x] milestone email sent
- [x] v3 worker still live, sunset date noted in CHANGELOG

Owner login on v4: ecomadebisi8@gmail.com / password given in chat at fork time (change it from the test UI, v4 has /auth/change-password).