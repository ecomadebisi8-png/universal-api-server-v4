/* ============================================================
   Apps routes (v3.5) — multi-app namespacing
   ─────────────────────────────────────────────────────────────
   One account, many apps. An app is a namespace that scopes:
     - API keys minted FOR the app (POST /api/v1/apps/:id/keys)
     - items created under the app (POST /api/v1/db/items {app_id})
     - events published with the app_id tag
   Apps are owned by exactly one user. Deleting an app un-scopes
   its keys (they survive as personal keys) — a delete must never
   break a live key silently. JWT-only module (like api-keys).
   ============================================================ */

import { Hono } from 'hono'
import type { Bindings, Variables } from '../types'
import { jwtAuth } from '../middleware/auth'
import { generateApiKeyPlain, hashApiKey } from '../lib/random'
import { parseJson } from '../lib/request'
import {
  createApiKeyRow,
  createAppRow,
  deleteAppRow,
  ensureAuthTablesOnce,
  getAppDetail,
  getAppRow,
  listAppRows,
  logRequest,
} from '../lib/db'
import { publishEvent } from '../lib/events'

const apps = new Hono<{ Bindings: Bindings; Variables: Variables }>()

apps.use('*', jwtAuth)

/* -- List my apps -- */
apps.get('/', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Unauthorized' }, 401)
  await ensureAuthTablesOnce(c.env.DB)
  const list = await listAppRows(c.env.DB, user.sub)
  return c.json({ status: 'ok', apps: list, count: list.length })
})

/* -- Create an app -- */
apps.post('/', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Unauthorized' }, 401)
  await ensureAuthTablesOnce(c.env.DB)

  const body = await parseJson<{ name?: string; description?: string }>(c)
  const name = (body?.name ?? '').trim()
  if (name.length === 0 || name.length > 100) {
    return c.json({ error: 'name must be 1–100 characters' }, 400)
  }
  if (body?.description !== undefined && String(body.description).length > 500) {
    return c.json({ error: 'description must be 500 characters or fewer' }, 400)
  }

  const app = await createAppRow(c.env.DB, user.sub, name, body?.description ?? '')
  await publishEvent(c.env.DB, user.sub, 'app.created', { app_id: app.id, name: app.name, slug: app.slug }, 'user', app.id)
  await logRequest(c.env.DB, '/api/v1/apps', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 201, user.sub)
  return c.json({ status: 'created', app }, 201)
})

/* -- App detail (with key/item counters) -- */
apps.get('/:id', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Unauthorized' }, 401)
  const detail = await getAppDetail(c.env.DB, c.req.param('id'), user.sub)
  if (!detail) return c.json({ error: 'App not found' }, 404)
  return c.json({ status: 'ok', app: detail })
})

/* -- Delete an app (keys un-scope to personal, history kept) -- */
apps.delete('/:id', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Unauthorized' }, 401)
  await ensureAuthTablesOnce(c.env.DB)
  const appId = c.req.param('id')
  const ok = await deleteAppRow(c.env.DB, appId, user.sub)
  if (!ok) return c.json({ error: 'App not found' }, 404)
  await publishEvent(c.env.DB, user.sub, 'app.deleted', { app_id: appId }, 'user', appId)
  await logRequest(c.env.DB, '/api/v1/apps/:id', 'DELETE', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, user.sub)
  return c.json({
    status: 'deleted',
    id: appId,
    note: 'App deleted. Its API keys were un-scoped to personal and still work.',
  })
})

/* -- Mint an app-scoped API key (standard class, like user-created keys) -- */
apps.post('/:id/keys', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Unauthorized' }, 401)
  await ensureAuthTablesOnce(c.env.DB)

  const app = await getAppRow(c.env.DB, c.req.param('id'), user.sub)
  if (!app) return c.json({ error: 'App not found' }, 404)

  const body = await parseJson<{ name?: string; permissions?: string[]; expires_in_days?: number }>(c)
  const { name, permissions, expires_in_days } = body ?? {}

  if (name !== undefined && (typeof name !== 'string' || name.length > 100)) {
    return c.json({ error: 'name must be a string of 100 characters or fewer' }, 400)
  }
  if (permissions !== undefined) {
    if (!Array.isArray(permissions) || permissions.some((p) => typeof p !== 'string' || p.length > 32)) {
      return c.json({ error: 'permissions must be an array of short strings' }, 400)
    }
    if (!permissions.every((p) => ['read', 'write', 'admin'].includes(p))) {
      return c.json({ error: "permissions may only contain 'read', 'write', or 'admin'" }, 400)
    }
  }
  if (expires_in_days !== undefined && (!Number.isInteger(expires_in_days) || expires_in_days < 1 || expires_in_days > 365)) {
    return c.json({ error: 'expires_in_days must be an integer between 1 and 365' }, 400)
  }

  const plainKey = generateApiKeyPlain()
  const keyHash = await hashApiKey(plainKey)
  const perms = permissions ?? ['read']
  const keyName = name ?? `${app.slug}-key`
  const expiresAt = expires_in_days ? new Date(Date.now() + expires_in_days * 24 * 60 * 60 * 1000).toISOString() : null

  await createApiKeyRow(c.env.DB, user.sub, keyName, keyHash, perms, expiresAt, app.id)
  await publishEvent(c.env.DB, user.sub, 'api_key.created', { app_id: app.id, name: keyName, permissions: perms, class: 'standard' }, 'user', app.id)
  await logRequest(c.env.DB, '/api/v1/apps/:id/keys', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 201, user.sub)

  return c.json({
    status: 'created',
    app_id: app.id,
    name: keyName,
    key: plainKey,
    permissions: perms,
    key_class: 'standard',
    expires_at: expiresAt,
    warning: 'Save this key now. It cannot be recovered again.',
  }, 201)
})

export default apps