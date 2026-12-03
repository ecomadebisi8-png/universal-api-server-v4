# HANDOFF — Universal API Server v3.3 (Real-Time Core)

_State as of 2026-11-23. Written for the next agent (or Temiloluwa)._

---

## 1. What shipped in v3.3

**Theme: "push once, appears everywhere" — real-time event bus + SSE.**

| Area | What | Where |
|---|---|---|
| Event bus | Append-only D1 `events` table (seq AUTOINCREMENT), `publishEvent`, `listEventsSince`, `maxEventSeq`, in-isolate subscriber fast-path | `src/lib/events.ts` |
| SSE stream | `GET /api/v1/events` — live push, 2s D1 poll + instant in-isolate wake, heartbeat 15s, `Last-Event-ID` resume | `src/routes/events.ts` |
| JSON poll | `GET /api/v1/events/history?since=&limit=` | same |
| Offline sync | `GET /api/v1/sync/changes?since=N` (delta pull for mobile) | same |
| DB | `events` table + `idx_events_user_seq` in `ensureAuthTables`, standalone `ensureEventsTable`, events pruned at 14d by cron | `src/lib/db.ts` |
| Event publishers | user.registered, user.login, user.password_changed, api_key.created, api_key.revoked, item.created, item.deleted, profile.avatar_updated, profile.avatar_removed | hook calls in `src/routes/*.ts` |
| API-key ownership | `c.set('apiKey', {..., user_id})` so key streams see owner events | `src/middleware/auth.ts`, `src/types.ts` |
| Kill switch | `REALTIME_ENABLED` var (wrangler `[vars]`), `"false"` → 503 on all 3 endpoints | `wrangler.toml`, `src/types.ts` |
| Login hotfix | Rate limiter: memory-first counters, D1 confirm only past 25/window (cap still globally 100/min) | `src/middleware/rate-limit.ts` |
| Logging hotfix | api_logs sampled: 100% of 4xx/5xx + security paths, 20% of 2xx | `src/middleware/logging.ts` |
| Version | `3.3.0` | `src/version.ts` |

**Deployed live:** `https://universal-api-server-v3.ecomadebisi8-94e.workers.dev`
(Version ID at deploy: `5ecca5e4-01c1-48b0-9529-c197a62b5e76`)

**Visibility rule:** `user_id = NULL` → global event (every subscriber). Otherwise only
that user AND API keys owned by that user. D1 `seq` is the client cursor.

---

## 2. Git state (commit + tag before anything else)

```
cd C:/Users/Temiloluwa/universal-api-server-v3
git add -A
git commit -m "v3.3: real-time event bus (SSE + sync) + login-500 hotfix"
git tag v3.3.0
```

**Repo convention (non-negotiable):** every release gets its OWN GitHub repo named by
version. v3.3 → `universal-api-server-v3.3`, snapshot + tag. The local folder always
holds the newest code. Push script pattern (same as v3.1/v3.2):

```bash
# create repo (GH PAT is in C:/Users/Temiloluwa/API-SERVER-ACCESS.md)
curl -sf -X POST https://api.github.com/user/repos -H "Authorization: Bearer <PAT>" \
  -d '{"name":"universal-api-server-v3.3","private":false,"description":"Universal API Server v3.3 - real-time core"}' >/dev/null
git remote add v33 https://github.com/ecomadebisi8-png/universal-api-server-v3.3.git
git push v33 v3:main --tags
```

---

## 3. Exactly what is NOT done yet (next agent's queue)

1. **Live test suite** — `tests/test-v3.3.mjs` has NOT been written/run. Cover:
   regression (health/register/login/me/change-password/keys/items/profile), events
   (history since=0 contains api_key.created + item.created; cursor advances;
   since=cursor returns []), SSE (connect with Bearer, receive item.created within 4s
   while creating an item), SSE with API key (same), SSE without auth → 401,
   REALTIME_ENABLED kill switch (documented, needs redeploy to test).
   Pattern from v3.1's 49-test suite; run against the live URL, not localhost.
2. **CHANGELOG.md entry for 3.3.0** — insert section 1 above as a `## [3.3.0]` block
   right after the file header (newest-first rule).
3. **UPGRADE.md realignment** — the old file still shows v3.3 as "OpenAPI/Zod".
   Rewrite so: v3.3 = real-time (SHIPPED), v3.4 = AI Gateway, v3.5 = multi-app +
   email/webhooks, v3.6 = DX polish (the old v3.3 ideas move here), v4.0 = platform.
   Old v3.2-v3.5 items that are still good (Zod, pagination, OpenAPI, webhooks,
   analytics rollups, soft delete, per-user items, maintenance mode) become the
   backlog pool — AI-MODELS.md and the roadmap live in UPGRADE.md too.
4. **Test UI page** — `test-ui/events.html` (live event stream viewer + send-test-event
   button) following the existing 8-page pattern (renderChrome + favicon + tokens bar).
5. **Email the milestone** — subject "Universal API Server v3.3 — real-time core is
   live", body = section 1 table + GitHub repo link, to adebisitemiloluwa8@gmail.com.
6. **GitHub repo push** per section 2 above.

DO NOT touch: frozen modules (auth routes, api-keys, profile, admin, db items) except
to add event publishers — they are production-verified.

---

## 4. Gotchas for the next agent

- **Isolates don't share memory.** In-isolate subscribers are a latency optimization
  only; the D1 poll (2s) is the correctness mechanism. Never treat the Map as durable.
- **`publishEvent` never throws** (logs a warning, returns null) — safe to call after
  any mutation without try/catch at call sites.
- **DB write budget:** with the hotfixes, normal traffic does ~0-2 D1 writes/request
  instead of 2-5. Keep it that way: no new per-request D1 writes without escalation.
- **B2 secrets** (B2_KEY_ID, B2_APP_KEY, B2_BUCKET, B2_ENDPOINT, B2_REGION) are worker
  secrets; see C:/Users/Temiloluwa/API-SERVER-ACCESS.md. Never commit them.
- **JWT_SECRET** is also a worker secret — a fresh clone won't boot endpoints until
  `wrangler secret put JWT_SECRET` (or ask Temiloluwa for it from the access file).
- **wrangler.toml vars** REALTIME_ENABLED=true and ADMIN_EMAILS are committed and fine.
- Local dev: `npx wrangler dev` (remote D1) or `--local`. `npx tsc --noEmit` must be
  clean before every deploy; `wrangler deploy --dry-run` before every deploy.
