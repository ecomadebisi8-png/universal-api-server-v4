/* ============================================================
   Universal API Server v3 — integration file
   Only wires modules together. All logic lives in:
     src/types.ts        shared types
     src/lib/            jwt, password, random, db
     src/middleware/     rate-limit, logging, auth
     src/routes/         health, auth, api-keys, project-alpha,
                         project-beta, database
   ============================================================ */

import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import { prettyJSON } from 'hono/pretty-json'

import type { Bindings, Variables } from './types'
import { rateLimitMiddleware } from './middleware/rate-limit'
import { routeLimit } from './middleware/route-limits'
import { requestLogMiddleware } from './middleware/logging'
import { ensureAuthTablesOnce, getAdminByEmail, pruneOldData } from './lib/db'
import { verifyJWT } from './lib/jwt'
import { scanEventsForWebhooks, deliverDueWebhooks } from './lib/webhooks'
import { openApiSpec } from './lib/openapi'

import health from './routes/health'
import auth from './routes/auth'
import apiKeys from './routes/api-keys'
import admin from './routes/admin'
import projectAlpha from './routes/project-alpha'
import projectBeta from './routes/project-beta'
import database from './routes/database'
import profile from './routes/profile'
import events from './routes/events'
import ai from './routes/ai'
import aiConversations from './routes/ai-conversations'
import aiAgent from './routes/ai-agent'
import aiDocs from './routes/ai-docs'
import openaiCompat from './routes/openai-compat'
import apiKeysDefault from './routes/api-keys-default'
import apps from './routes/apps'
import webhooks from './routes/webhooks'
import rooms from './routes/rooms'
import { idempotency } from './middleware/idempotency'
import { pruneIdempotencyKeys } from './lib/idempotency'
import { turnstileGuard } from './middleware/turnstile'
// v4.4: the live side of a room (one Durable Object per room id)
export { ChatRoom } from './durable-objects/ChatRoom'

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>()

// CORS: open by default (test UI needs it), lock down with CORS_ORIGINS env.
// Access-Control-Allow-Origin carries one value, so echo the request origin
// when it matches the allow-list.
app.use('*', cors({
  origin: (origin: string, c) => {
    const list: string[] = (c.env.CORS_ORIGINS ?? '').split(',').map((o: string) => o.trim()).filter(Boolean)
    if (list.length === 0) return '*'
    return list.includes(origin) ? origin : list[0]
  },
}))

app.use('*', logger())

// Never let the edge cache a dynamic API response (auth, tokens, items...).
// Caching here silently bypasses middleware like the rate limiter.
app.use('*', async (c, next) => {
  await next()
  c.res.headers.set('Cache-Control', 'no-store')
})
app.use('*', prettyJSON())
app.use('*', rateLimitMiddleware())
app.use('*', requestLogMiddleware)

// v4.3: per-route hourly limits on the expensive auth paths. Register and
// forgot are rare by definition, so a D1-first counter is cheap and truly
// global across isolates. Login relies on the lockout instead. Override per
// environment with REGISTER_LIMIT_HOURLY / FORGOT_LIMIT_HOURLY vars.
app.post('/_wireprobe', async (c) => {
  // TEMP diagnostic (v4.8.7): replay an exact agent wire and return the raw reply
  const body = await c.req.json().catch(() => null)
  const messages = body?.messages ?? []
  try {
    const res = await fetch(`${String(c.env.EXTERNAL_AI_BASE_URL).replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.env.EXTERNAL_AI_API_KEY}` },
      body: JSON.stringify({ model: c.env.EXTERNAL_AI_MODEL, messages, max_tokens: 1536, temperature: 0.3, stream: false }),
      signal: AbortSignal.timeout(60000),
    })
    const result: any = await res.json()
    const text = result?.choices?.[0]?.message?.content ?? JSON.stringify(result).slice(0, 300)
    return c.json({ raw: text, finish: result?.choices?.[0]?.finish_reason })
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) })
  }
})
app.post('/_adminprobe', async (c) => {
  // TEMP diagnostic (v4.8.7): what level does an X-API-Key caller resolve to?
  const { adminLevelOf } = await import('./lib/ai-tools')
  const presented = c.req.header('X-API-Key') ?? ''
  const hashed = await (async () => {
    const { hashApiKey } = await import('./lib/random')
    return presented ? await hashApiKey(presented) : ''
  })()
  const row = hashed ? await c.env.DB.prepare(`SELECT id, user_id, key_class FROM api_keys WHERE key = ? LIMIT 1`).bind(hashed).first<any>() : null
  const userRow = row?.user_id ? await c.env.DB.prepare(`SELECT email FROM users WHERE id = ? LIMIT 1`).bind(row.user_id).first<any>() : null
  const level = row?.user_id ? await adminLevelOf(c.env.DB, c.env as any, String(row.user_id), userRow?.email) : 'no key'
  return c.json({ key_found: !!row, key_user_id: row?.user_id ?? null, user_email: userRow?.email ?? null, admin_emails_env: c.env.ADMIN_EMAILS ?? null, level })
})
app.use('/api/v1/auth/register', routeLimit('register', 20))
app.use('/api/v1/auth/forgot', routeLimit('forgot', 10))
/* v4.7: Turnstile bot shield on the credential endpoints. Inert unless
   TURNSTILE_SECRET_KEY is set AND TURNSTILE_ENABLED != "false" (ships off). */
app.use('/api/v1/auth/register', turnstileGuard())
app.use('/api/v1/auth/login', turnstileGuard())
app.use('/api/v1/auth/forgot', turnstileGuard())
/* v4.6: Idempotency-Key replay protection on the write-heavy POST paths.
   No header → the routes behave exactly as before (opt-in). Must be
   registered BEFORE the route mounts below — Hono runs handlers in
   registration order, so middleware added after a route would never
   intercept its request. */
app.use('/api/v1/db/items', idempotency())
app.use('/api/v1/webhooks', idempotency())
app.use('/api/v1/apps', idempotency())
app.use('/api/v1/rooms', idempotency())

// Idempotent table bootstrap, once per isolate (endpoints also self-heal)
app.use('*', async (c, next) => {
  try {
    await ensureAuthTablesOnce(c.env.DB)
  } catch {
    // best effort only; the memo resets so the next request retries
  }
  await next()
})

// Baseline security headers for a dynamic JSON API
app.use('*', async (c, next) => {
  await next()
  c.res.headers.set('X-Content-Type-Options', 'nosniff')
  c.res.headers.set('X-Frame-Options', 'DENY')
  c.res.headers.set('Referrer-Policy', 'no-referrer')
})

// v4.2: maintenance mode. MAINTENANCE_MODE=true closes the public API with a
// 503 while admins keep working: the admin routes and /health stay open, and
// a caller with a valid admin access token (owner/admin/readonly) passes too.
// Zero cost when off: the middleware short-circuits on the var.
app.use('*', async (c, next) => {
  if (c.env.MAINTENANCE_MODE !== 'true') { await next(); return }
  const path = c.req.path
  // Admins must be able to sign in and refresh during a window, so the auth
  // entry points stay open alongside health, docs and the admin routes.
  if (path === '/' || path === '/api/v1/auth/login' || path === '/api/v1/auth/refresh' || path.startsWith('/api/v1/admin') || path.startsWith('/docs') || path.startsWith('/openapi.json')) {
    await next()
    return
  }
  const authHeader = c.req.header('Authorization')
  if (authHeader?.startsWith('Bearer ')) {
    const payload = await verifyJWT(authHeader.slice(7), c.env.JWT_SECRET, 'access')
    if (payload) {
      const owners = (c.env.ADMIN_EMAILS ?? '').split(',').map((e: string) => e.trim().toLowerCase()).filter(Boolean)
      const isOwner = owners.includes(String(payload.email).toLowerCase())
      const grant = isOwner ? null : await getAdminByEmail(c.env.DB, payload.email)
      if (isOwner || grant) { await next(); return }
    }
  }
  return c.json(
    {
      error: 'Service unavailable: maintenance in progress',
      code: 'maintenance_mode',
      retry_after_seconds: 900,
    },
    503
  )
})

app.onError((err, c) => {
  console.error('[API ERROR]', err)
  // Never leak internals in production; the full error is in the worker logs
  const detail = c.env.ENVIRONMENT === 'production' ? undefined : (err instanceof Error ? err.message : String(err))
  return c.json({ error: 'Internal Server Error', ...(detail ? { message: detail } : {}) }, 500)
})

app.notFound((c) => c.json({ error: 'Not Found', path: c.req.path }, 404))

// v3.8: OpenAPI docs — public, mounted before the events catch-all.
app.get('/openapi.json', (c) => c.json(openApiSpec))
app.get('/docs', (c) =>
  c.html(`<!DOCTYPE html><html lang="en"><head>
<meta charset="utf-8"><title>Universal API Server — API docs</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css">
<style>body{margin:0;background:#0b0d12}#swagger-ui{background:#fff;padding:12px;border-radius:12px;margin:12px}</style>
</head><body><div id="swagger-ui"></div>
<script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>window.ui=SwaggerUIBundle({url:'/openapi.json',dom_id:'#swagger-ui',deepLinking:true})</script>
</body></html>`))

// Route mounting
app.route('/', health)
app.route('/api/v1/auth', auth)
app.route('/api/v1/auth/api-keys', apiKeys)
app.route('/api/v1/admin', admin)
app.route('/api/v1/project-alpha', projectAlpha)
app.route('/api/v1/project-beta', projectBeta)
app.route('/api/v1/db', database)
app.route('/api/v1/profile', profile)
// Mount specific prefixes BEFORE the catch-all events app: events mounts at
// /api/v1 with authOrApiKey on '*', so it would otherwise 401 unauthenticated
// requests to the public AI catalog (/api/v1/ai/models) and /v1 routes.
app.route('/api/v1/ai', ai)
app.route('/api/v1/ai/docs', aiDocs)
// v3.6: persistent conversations + user memory — specific prefixes BEFORE
// the events catch-all, same rule as ai/openai-compat.
app.route('/api/v1/ai', aiConversations)
app.route('/api/v1/ai', aiAgent)
app.route('/v1', openaiCompat)
app.route('/api/v1/auth/api-keys', apiKeysDefault)
// v3.5: multi-app namespacing (JWT-only, no catch-all auth)
app.route('/api/v1/apps', apps)
// v3.7: webhook subscriptions (JWT-only, no catch-all auth)
app.route('/api/v1/webhooks', webhooks)
// v4.4: realtime rooms (REST + a WS proxy to a Durable Object per room) —
// mounted BEFORE the events catch-all, same rule as ai/webhooks.
app.route('/api/v1/rooms', rooms)
// v3.8: OpenAPI (src/lib/openapi.ts) — specific prefixes BEFORE the events
// catch-all, same rule as ai/webhooks.
app.route('/api/v1', events)

// Scheduled housekeeping (v3.7 webhooks outbox + v3.1 data prune).
// Configured via [triggers] in wrangler.toml — crons fire every minute.
export default {
  fetch: app.fetch,
  async scheduled(event: any, env: Bindings, ctx: any) {
    const run = async () => {
      if (env.WEBHOOKS_ENABLED !== 'false') {
        try {
          // v3.7: events → delivery rows → POST them (retries, dead letters)
          const scan = await scanEventsForWebhooks(env.DB)
          const sent = await deliverDueWebhooks(env.DB)
          if (scan.enqueued > 0 || sent.attempted > 0) {
            console.log('[CRON][webhooks] scan:', JSON.stringify(scan), 'delivered:', JSON.stringify(sent))
          }
        } catch (e) {
          // webhook delivery must never break the other cron work
          console.error('[CRON][webhooks] failed:', e instanceof Error ? e.message : String(e))
        }
      }
      const pruned = await pruneOldData(env.DB)
      const idemPruned = await pruneIdempotencyKeys(env.DB)
      if (idemPruned > 0) console.log('[CRON] idempotency keys expired:', idemPruned)
      console.log('[CRON] pruned:', JSON.stringify(pruned))
    }
    ctx.waitUntil(run().catch((e) => console.error('[CRON] failed:', e instanceof Error ? e.message : String(e))))
  },
}