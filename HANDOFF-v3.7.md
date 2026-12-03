# HANDOFF — v3.7 (webhooks) — 2026-11-30

## Status: SHIPPED & RELEASED
- Live: https://universal-api-server-v3.ecomadebisi8-94e.workers.dev (version 3.7.0, uptime/db connected)
- 34/34 live tests passing: tests/test-v3.7.mjs (results: tests/v3.7-results.txt)
- Repo: github.com/ecomadebisi8-png/universal-api-server-v3.7 (private, branch v3, tag v3.7.0)
- Milestone email sent to adebisitemiloluwa8@gmail.com
- Test UI webhooks.html synced to v3.1 repo Pages: https://ecomadebisi8-png.github.io/universal-api-server-v3.1/test-ui/webhooks.html
- Master README.md created IN THE PROJECT FOLDER (NOT deployed). Temiloluwa will say
  where to move it before it goes anywhere. It must be updated every release
  (banner version, §4 endpoint map, §6 test-UI table, §13 roadmap).

## What shipped
- POST/GET /api/v1/webhooks, GET /api/v1/webhooks/events (public), GET /api/v1/webhooks/:id,
  GET /api/v1/webhooks/:id/deliveries, PATCH /api/v1/webhooks/:id, DELETE /api/v1/webhooks/:id,
  POST /api/v1/webhooks/:id/test — JWT-only, ownership-scoped (404 on others'). https URLs only.
  Secret whsec_… shown once, hashed at rest, masked in listing.
- Delivery engine: cron (every minute) SCAN events → enqueue one webhook_deliveries row per
  subscribed webhook since watermark (initializes to log tip, no replay of old events); DELIVER
  pass POSTs due rows (10/tick, 10s timeout) with X-UAS-Signature/X-UAS-Event/X-UAS-Delivery.
  2xx delivered; 4xx (except 408/429) terminal; else retry 2m→→1h cap, 8 attempts → dead.
- Signing: t=<unix>,v1=hex(HMAC-SHA256("<t>.<raw body>")). Suite recomputes from stored body. Anti-replay 5 min.
- New events: ai.conversation.created/deleted, ai.message.created, ai.memory.added, webhook.created/deleted.
- Kill switch WEBHOOKS_ENABLED=false.
- test-ui/webhooks.html + nav entry (assets/app.js v3.7 labels).

## Gotchas discovered this release (do not repeat)
1. wrangler d1 execute --remote HANGS (timed out 180s AND 600s) — don't use it. Diagnose cron problems
   with wrangler tail instead (npx wrangler tail --format=pretty, background), or a probe script
   that registers a webhook, fires an event, then polls GET /api/v1/webhooks/:id/deliveries.
2. wrangler git clone of a private repo via plain https URL failed silently — use
   `gh repo clone <owner>/<repo> dir` for Pages syncs.
3. Cloudflare crons are best-effort: the scan tick enqueues a delivery row that the same tick's
   delivery pass can't see (D1 read-after-write lag ~1s), so the POST lands on the NEXT tick.
   Test polls for attempts >= 1 with a 200s window; don't assert attempts at first sight of the row.
4. The /api/v1/webhooks/events catalog is intentionally PUBLIC (harmless, like /ai/models).
   Keep test expectations aligned; the list endpoint is still 401 without a token.

## Next: v3.8 (from UPGRADE.md)
1. Real OTP delivery via Brevo (free tier, no card) + password reset
2. "My own model" — HF AutoTrain → wrangler ai finetune (uas-default LoRA)
3. SDKs (JS + Python) + OpenAPI 3.1/Swagger UI
(Webhooks was the base you asked for — SDKs are the announced step after.)

## Repo conventions (unchanged)
Own repo per version + tag; CHANGELOG newest-first; UPGRADE roadmap; milestone email to
adebisitemiloluwa8@gmail.com. Free-tier only. answer first, wait for GO before new work.