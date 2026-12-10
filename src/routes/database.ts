/* ============================================================
   Database (D1 items) routes
   ============================================================ */

import { Hono } from 'hono'
import type { Bindings, Variables } from '../types'
import { ensureAuthTablesOnce, getAppRow, createItemRow, listItemRows, listItemRowsPage } from '../lib/db'
import { publishEvent } from '../lib/events'
import { parseJson } from '../lib/request'
import { authOrApiKey } from '../middleware/auth'

const database = new Hono<{ Bindings: Bindings; Variables: Variables }>()

// Items are a shared resource: reading and writing requires a JWT or API key.
database.use('*', authOrApiKey)

database.get('/_init', async (c) => {
  await ensureAuthTablesOnce(c.env.DB)
  return c.json({ status: 'tables_ready' })
})

/**
 * v3.5: items are app-scoped. An app-scoped API key only ever sees/creates
 * items in its own app; JWT callers can filter by ?app_id= (ownership-checked
 * on write) or leave it unset for the shared/personal list.
 */
database.get('/items', async (c) => {
  const key = c.get('apiKey')
  const requested = c.req.query('app_id') ?? null
  // A scoped key cannot escape its app — the filter is forced.
  const appId = key?.app_id ?? requested
  // v4.6: opt-in cursor pagination (?cursor=<id>&limit=N). Without any
    // param the route returns the full list exactly as before — no client
    // breaks on upgrade. Kill switch: CURSOR_PAGINATION=false restores the
    // pre-v4.6 behaviour (params ignored, always the full list).
    const paginationOn = c.env.CURSOR_PAGINATION !== 'false'
    const cursorParam = c.req.query('cursor') ?? c.req.query('before_id')
    const limitParam = c.req.query('limit')
    if (paginationOn && (cursorParam || limitParam)) {
    const beforeId = Math.max(0, Number(cursorParam ?? '0') || 0)
    const limit = Math.min(Math.max(Number(limitParam ?? '50') || 50, 1), 100)
    const items = await listItemRowsPage(c.env.DB, appId, beforeId, limit)
    const nextCursor = items.length === limit ? (items[items.length - 1] as { id: number }).id : null
    return c.json({
      items,
      count: items.length,
      app_id: appId ?? null,
      next_cursor: nextCursor,
      pagination: 'cursor',
    })
  }
  const items = await listItemRows(c.env.DB, appId)
  return c.json({ items, count: items.length, app_id: appId ?? null })
})

database.post('/items', async (c) => {
  const body = await parseJson<{ name?: string; app_id?: string }>(c)
  const name = body?.name ?? 'untitled'
  if (typeof name !== 'string' || name.trim().length === 0) {
    return c.json({ error: 'name must be a non-empty string' }, 400)
  }
  if (name.length > 200) {
    return c.json({ error: 'name must be 200 characters or fewer' }, 400)
  }

  const key = c.get('apiKey')
  const user = c.get('user')
  let appId: string | null = null

  if (key?.app_id) {
    // Scoped key: the item belongs to the key's app, no exceptions.
    if (body?.app_id && body.app_id !== key.app_id) {
      return c.json({ error: 'This API key is scoped to a different app' }, 403)
    }
    appId = key.app_id
  } else if (body?.app_id) {
    // JWT caller naming an app: must own it.
    const app = await getAppRow(c.env.DB, body.app_id, user?.sub ?? '')
    if (!app) {
      return c.json({ error: 'App not found (must be an app you own)' }, 404)
    }
    appId = app.id
  }

  const itemId = await createItemRow(c.env.DB, name, appId)
  const actorId = user?.sub ?? key?.user_id ?? null
  await publishEvent(c.env.DB, actorId, 'item.created', { id: itemId, name, app_id: appId }, key ? 'api_key' : 'user', appId)
  return c.json({
    id: itemId,
    name,
    app_id: appId,
    created: true,
  }, 201)
})

database.get('/items/:id', async (c) => {
  const id = c.req.param('id')
  const item = await c.env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(id).first()
  if (!item) {
    return c.json({ error: 'Item not found' }, 404)
  }
  return c.json({ item })
})

database.delete('/items/:id', async (c) => {
  const id = c.req.param('id')
  const result = await c.env.DB.prepare('DELETE FROM items WHERE id = ?').bind(id).run()
  if (!result.meta?.changes) {
    return c.json({ error: 'Item not found', id }, 404)
  }
  const actorId = c.get('user')?.sub ?? c.get('apiKey')?.user_id ?? null
  await publishEvent(c.env.DB, actorId, 'item.deleted', { id })
  return c.json({ deleted: true, id })
})

export default database