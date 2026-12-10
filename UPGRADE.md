# UPGRADE.md — Universal API Server roadmap

Ideas are grouped by target version and marked by effort/impact.
Check off items as they ship; each shipped version gets its own GitHub
repository named by the version (v3.1 → `universal-api-server-v3.1`, …)
and a CHANGELOG.md entry.

Legend: 🟢 quick win · 🟡 medium · 🔴 project · 💰 costs money (needs card/plan)
⭐ = recommended next

---

## v3.2 — Identity — ✅ SHIPPED (2026-11-20)

Per-user B2 avatar storage, profile module, record-card UI. See CHANGELOG [3.2.0].

## v3.3 — Real-time core — ✅ SHIPPED (2026-11-26)

Event bus (D1 `events` table) + SSE stream + JSON poll + offline sync + kill
switch (`REALTIME_ENABLED`). 60/60 live tests in `tests/`. See CHANGELOG [3.3.0].

## v3.4 — AI Gateway — ✅ SHIPPED (2026-11-30)

Workers AI gateway (`/api/v1/ai/chat|embed|models|quota`), OpenAI-compatible
`POST /v1/chat/completions`, owner-class default API keys (minted at signup,
reloaded at every login, AES-GCM at rest, rotate-only), per-key D1 quotas with
429 + `Retry-After`, `test-ui/ai.html` playground. **21/21 live tests passing.**
See CHANGELOG [3.4.0]. LoRA adapter upload (`uas-default`) still pending — the
"my own trained model" step, path documented in `AI-MODELS.md`.

## v3.5 — Multi-app namespacing — ✅ SHIPPED (2026-11-30)

One account fronts many apps: `apps` table (owner-scoped, slug auto-derived),
app-scoped API keys (`POST /api/v1/apps/:id/keys`), app-scoped items with
server-side enforcement (an app key cannot escape its app — 403 on cross-app
writes), app-tagged events, delete-app un-scopes its keys instead of breaking
them. Test UI: new Apps console + upgraded API Keys page with the default-key
card. **50/50 live tests passing.** See CHANGELOG [3.5.0].

## v3.6 — "The AI remembers" — ✅ SHIPPED (2026-11-30)

Temiloluwa's chosen feature: persistent conversation history + distilled user
memory. Every chat is saved in D1 and syncs across devices; durable facts about
each user (explicit or auto-distilled every 4 turns) are injected into every
chat's context, so the AI never forgets anything about the user. Chat grew an
optional `conversation_id` (stateless default untouched); streaming chats
persist too. New AI-page UI: chats sidebar + chat thread + memory manager.
**49/49 live tests passing.** See CHANGELOG [3.6.0].

## v3.7 — Webhooks — ✅ SHIPPED (2026-11-30)

Outbox on the v3.3 event bus: subscriptions (`/api/v1/webhooks`, https-only,
secret shown once), HMAC-SHA256 signing with anti-replay timestamps, cron scan →
deliver with retries + backoff (2m→1h, 8 attempts, dead-letter visible). New
`webhooks.html` console with a live outbox view. **34/34 live tests.**
See CHANGELOG [3.7.0]. Temiloluwa's priority was webhooks-only; OTP email and
the rest wait.

## v3.8 — OpenAPI 3.1 + Swagger UI — ✅ SHIPPED (2026-12-01)

Temiloluwa picked docs first — it's the base the SDKs generate from.
`src/lib/openapi.ts` is the single spec source: 48 paths across all modules,
security declared per endpoint. Live at `GET /openapi.json` and `GET /docs`
(Swagger UI). Additive-only; no existing route changed. See CHANGELOG [3.8.0].

## v3.9 — SDKs (JS + Python) — ⭐ NEXT

(The next thing Temiloluwa announced: "next we can build sdks next so that we
can use our server anywhere". Generate/typed clients straight from the shipped
OpenAPI spec — auth (JWT+api key), apps, db items, ai chat/memory, webhooks +
signature verify — plus a registry entry (npm/PyPI) per SDK.)

1. **Real OTP delivery via Brevo** — wire `send-otp` to Brevo (free tier, no
  card needed) so codes actually reach users. 🟡
2. **Password reset flow** — `/auth/forgot` + `/auth/reset` on top of OTP
  delivery. 🟢
3. ⭐ **"My own model"** — train on Hugging Face (AutoTrain) and upload the
  `uas-default` LoRA adapter via `wrangler ai finetune` (free during beta,
  <300 MB, rank ≤ 8/32, supported bases only). Full path in `AI-MODELS.md`. 🟡
4. **SDKs (JS + Python)** — thin typed clients generated from the endpoint map
  (auth, apps, ai chat/memory, webhooks + signature verify) so the server is
  usable from anywhere without hand-rolling fetch calls. 🟡
5. ⭐ **OpenAPI 3.1 spec + Swagger UI** — document every endpoint, generate from
  route definitions, serve `/docs` on the worker. 🟡 huge DX win.

6. **Request/response validation with Zod** — replace hand-rolled checks with
  schemas; automatic 400s with field-level errors. 🟡

7. **Cursor pagination** — items and logs endpoints (offset pagination dies on
  D1 at scale). 🟢

8. **Filtering & sorting** — `/db/items?sort=created_at&order=desc`,
  `/admin/logs?status=429&path=…`. 🟢

9. **Rate-limit headers** — `X-RateLimit-Limit/Remaining/Reset` + `Retry-After`
  on 429s (retry_after already exists in the body). 🟢

10. **Per-route rate limits** — ✅ SHIPPED in v4.3 as hourly per-IP buckets on
  register/forgot (D1-first, `REGISTER_LIMIT_HOURLY` / `FORGOT_LIMIT_HOURLY`);
  login's protection is the lockout instead.

11. **Idempotency keys** — `Idempotency-Key` header on POST endpoints, stored in
  D1 for 24h, replay the original response. 🟡

12. **Bulk operations** — `POST /db/items/batch` (≤100 creates in one call). 🟢

## v3.7+ backlog — Data & multi-tenancy

13. ⭐ **Per-user items** — tag items with `user_id`, scope reads/writes to the
  owner; `GET /db/items?mine=true` for admins to see all. (Superseded in part
  by v3.5 app scoping — the remaining value is non-app data.) 🟡

14. **Soft delete** — `deleted_at` column + tombstone queries for items and users. 🟢

15. **User profile endpoints** — `GET/PATCH /auth/profile` (display name, avatar,
  metadata JSON). 🟢

16. **Audit trail** — who-changed-what table for admin actions (role changes,
  revocations). 🟡

17. **Analytics rollups** — daily counters table fed by the cron; admin dashboard
  charts from `/admin/stats?range=7d`. 🟡

18. **Data export** — `GET /admin/export?type=users|items|logs` → CSV/JSON in D1. 🟢

## v3.7+ backlog — Admin superpowers

19. ⭐ **Admin dashboard HTML** — dedicated `admin.html` on GitHub Pages (or a
  `ADMIN_UI=on` route on the worker) rendering stats/logs/users live. 🟡

20. **Maintenance mode** — `ADMIN_MAINTENANCE=true` var → all writes 503 with
  a friendly body; admin endpoints stay up. 🟢

21. **Announcements/banners** — admin sets a message served at `/banner`,
  rendered by the test UI. 🟢

22. **Impersonation** — admin mints a short-lived read-only token for a user to
  debug their issues; hard-logged, self-expiring. 🟡

23. **Feature flags** — per-user/per-key boolean flags from D1, checked in
  middleware. 🟡

## v4.6 — The professional-API pack — ✅ SHIPPED (2026-12-10)

X-RateLimit-Limit/Remaining/Reset on every response + Retry-After on 429,
cursor pagination on /db/items (opt-in via ?cursor&limit), Idempotency-Key
replay protection on the write-heavy POSTs (per-credential scoped, 24h TTL,
cron-pruned, 422 on key+body mismatch). 207/207 live. See CHANGELOG [4.6.0].

## v4.5 — Invites, join approval, admin room controls — ✅ SHIPPED (2026-12-10)

Invite codes + links that reuse the same rooms.html UI route (base via
ROOMS_UI_BASE / ROOMS_UI_BASE_DEV / ROOMS_UI_PATH vars), join-by-room-id as an
owner-approved pending request, member caps (409 room_full), closed rooms
(403 room_closed), admin rooms dashboard with stats/kick/limit/close/
force-approve, and the WS dials Store.base instead of location.host. 194/194
live. See CHANGELOG [4.5.0].

## v4.4 — Realtime rooms + OpenAI streaming — ✅ SHIPPED (2026-12-09)

Realtime rooms on Durable Objects: rooms + members + message log in D1 (the
truth), one `ChatRoom` DO per room for live WebSocket fanout on the Hibernation
API (typing + presence too), REST and socket posts share one insert path,
membership enforced in the Worker before the DO is touched (`x-uas-user` is a
Worker→DO header), cursor pagination on history, `ROOMS_ENABLED=false` kill
switch. Console: `test-ui/rooms.html` (create/join/leave, REST post, live chat).
Plus `POST /v1/chat/completions` with `stream: true` now emits real OpenAI SSE
chunks so the official SDK works against this server. 170/170 live; SDK smoke
16/16. See CHANGELOG [4.4.0].

## v4.3.2 — Breached-password check — ✅ SHIPPED (2026-12-08)

Register / change-password / reset now check new passwords against Have I Been
Pwned with the k-anonymity range query (only the first 5 chars of the SHA-1
leave the worker; the password never does). Breached → `400 password_breached`
with `breach_count`. Fails open on a HIBP outage; `HIBP_CHECK_ENABLED=false`
disables. Reset placement keeps the OTP code valid when the new password is
rejected. 149/149 live. See CHANGELOG [4.3.2].

## v4.3.1 — Configurable lockout + exact countdown — ✅ SHIPPED (2026-12-08)

Login lockout is now fully wrangler-var configurable
(`ENABLE_LOGIN_RATE_LIMIT`, `MAX_LOGIN_ATTEMPTS`,
`LOGIN_LOCKOUT_DURATION_SECONDS`; defaults true/5/900). The lockout message
shows the exact remaining time (`14m 59s`, `retry_after_seconds`), the timer
never restarts on retries, and an expired lock resets the counter to a fresh
set of attempts (the v4.3.0 counter used to stay pinned at max, re-locking on
the next single wrong password — fixed). Console: auth.html live countdown
badge. 138/138 live; toggle-off and short-lock configs both verified with
temporary deploys. See CHANGELOG [4.3.1].

## v4.3 — Auth hardening — ✅ SHIPPED (2026-12-07)

Login lockout (5 failed passwords per email → 15-minute lock, `429
account_locked`), OTP resend cooldown (one code per 60s per email), refresh-token
reuse detection (replaying a consumed token signs out every session), per-route
hourly limits on register/forgot, structured error codes. Console: paste &
activate any API key (validated live against `/ai/quota`) + compact key-swap box
on the AI page. **134/134 live tests.** See CHANGELOG [4.3.0].

Repo note: the console-only release previously tagged v4.3.0 was renamed
**v4.2.1** (API stayed 4.2.0), so the worker carries 4.3.0.

## v4.4 — Email delivery (NEXT)

Real OTP + password-reset emails via Brevo (then `DEV_OTP_ECHO` → false), email
verification, security-alert emails, then the `uas-default` LoRA training run
(Hugging Face AutoTrain → `wrangler ai finetune`).

## v4.0 — Platform thinking

24. **Multi-tenant workspaces** — orgs, members, invitations, roles
  (owner/admin/member/guest). 🔴 big schema change.

25. **OAuth2 provider** — turn the server into an identity provider:
  `/oauth/authorize`, `/oauth/token`, PKCE, client registration. 🔴

26. **Realtime** — Durable Object rooms for chat/notifications; WebSocket hub
  behind `/ws`. 🔴 (natural fit for a future messaging product.)

27. **Background jobs** — Cloudflare Queues for email sends, webhook delivery,
  exports; cron → queue → consumer split. 🟡

28. **Caching layer** — KV or Cache API for hot reads (items lists, stats),
  purged on writes. 🟡

29. **Custom domain + TLS** — put the API on a real domain (`api.yourdomain.dev`)
  instead of `*.workers.dev`. 💰 domain registration.

30. **Cloudflare Zero Trust in front** — email/OTP login gate on the worker URL
  for owner-only infra. 💰 needs a card; revisit if payments become possible.

31. **Multi-region D1 read replicas + location hints** — only worth it at scale.

---

## Cross-cutting chores (any version)

- 🟢 `CI: typecheck + test suite on push` (GitHub Actions, free for public repos).
- 🟢 `npm audit` + Dependabot.
- 🟡 Unit tests (Vitest + @cloudflare/vitest-pool-workers) — the live suite
  covers e2e; unit tests would cover pure logic (jwt, password, keyAllowsMethod).
- 🟡 Structured JSON logging (replace hono/logger) for log searchability.
- 🟡 Error tracking — Sentry or Cloudflare's Logpush to R2.
- 🟢 `GET /version` + `GET /healthz` aliases for monitoring tools.
- 🟡 Staging environment — `[env.staging]` in wrangler.toml, deploy previews
  before production.
- 🟢 `README.md` rewrite — architecture diagram, quickstart, scripts, links.

---

## Repo naming convention for releases

| Version | Repository | What it holds |
|---------|------------|---------------|
| v3 (baseline) | `universal-api-server-v3` | full source at 3.0.0 + newer |
| v3.1 | `universal-api-server-v3.1` | this release, tagged snapshot |
| v3.2 | `universal-api-server-v3.2` | identity milestone snapshot |
| v3.3 | `universal-api-server-v3.3` | real-time core snapshot |
| v3.4 | `universal-api-server-v3.4` | AI gateway snapshot (private) |
| v3.5 | `universal-api-server-v3.5` | multi-app namespacing snapshot (private) |
| v3.6 | `universal-api-server-v3.6` | AI memory snapshot (private) |
| v3.7 | `universal-api-server-v3.7` | webhooks snapshot (private) |
| v3.8 | `universal-api-server-v3.8` | OpenAPI docs snapshot (private) |
| … | … | … |

Rule: the local project folder is always the newest code; when a version ships,
push a tagged snapshot to that version's repo and add the CHANGELOG entry.