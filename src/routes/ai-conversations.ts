/* ============================================================
   AI conversations + user memory routes (v3.6)
   ─────────────────────────────────────────────────────────────
   POST   /api/v1/ai/conversations            create a chat
   GET    /api/v1/ai/conversations            list my chats
   GET    /api/v1/ai/conversations/:id        chat detail
   GET    /api/v1/ai/conversations/:id/messages  message history
   PATCH  /api/v1/ai/conversations/:id        rename
   DELETE /api/v1/ai/conversations/:id        delete (+ its messages)
   POST   /api/v1/ai/memory                   add a fact about me
   GET    /api/v1/ai/memory                   list my facts
   DELETE /api/v1/ai/memory/:id               remove a fact

   Identity: JWT or API key (authOrApiKey). The memory runs on
   the caller's user id — a key's owner memory, never a key's.
   Kill switch: AI_MEMORY_ENABLED=false → 503 on all routes.
   ============================================================ */

import { Hono } from 'hono'
import type { Bindings, Variables } from '../types'
import { authOrApiKey } from '../middleware/auth'
import { parseJson } from '../lib/request'
import {
  createConversationRow,
  deleteConversationRow,
  deleteMemoryRow,
  ensureAuthTablesOnce,
  getAppRow,
  getConversationRow,
  insertMemoryRow,
  listConversationRows,
  listMemoryRows,
  listMessageRows,
  renameConversationRow,
} from '../lib/db'
import { publishEvent } from '../lib/events'

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>()

/* Auth scoped per sub-path, NOT module-wide: this module is mounted at
   /api/v1/ai alongside the AI module, whose / and /models routes are
   public. A module-level use('*') would 401 them (same catch-all rule
   as the v3.4 events mount fix). */
app.use('/conversations', authOrApiKey)
app.use('/conversations/*', authOrApiKey)
app.use('/memory', authOrApiKey)
app.use('/memory/*', authOrApiKey)

function disabled(c: any): boolean {
  return c.env.AI_MEMORY_ENABLED === 'false'
}

/** Identity resolution: JWT user, else the API key's owner. */
function callerUserId(c: any): string | null {
  return c.get('user')?.sub ?? c.get('apiKey')?.user_id ?? null
}

/* -- Conversations -- */

app.post('/conversations', async (c) => {
  if (disabled(c)) return c.json({ error: 'AI memory disabled', enabled: false }, 503)
  const userId = callerUserId(c)
  if (!userId) return c.json({ error: 'Sign in or use an account-scoped API key' }, 401)
  await ensureAuthTablesOnce(c.env.DB)

  const body = await parseJson<{ title?: string; app_id?: string | null }>(c)
  const title = (body?.title ?? 'New chat').trim().slice(0, 120) || 'New chat'
  let appId: string | null = null
  if (body?.app_id) {
    const app = await getAppRow(c.env.DB, body.app_id, userId)
    if (!app) return c.json({ error: 'App not found (must be an app you own)' }, 404)
    appId = app.id
  }

  const conv = await createConversationRow(c.env.DB, userId, title, appId)
  await publishEvent(c.env.DB, userId, 'ai.conversation.created', { conversation_id: conv.id, title: conv.title })
  return c.json({ status: 'created', conversation: conv }, 201)
})

app.get('/conversations', async (c) => {
  if (disabled(c)) return c.json({ error: 'AI memory disabled', enabled: false }, 503)
  const userId = callerUserId(c)
  if (!userId) return c.json({ error: 'Sign in or use an account-scoped API key' }, 401)
  const list = await listConversationRows(c.env.DB, userId)
  return c.json({ status: 'ok', conversations: list, count: list.length })
})

app.get('/conversations/:id', async (c) => {
  if (disabled(c)) return c.json({ error: 'AI memory disabled', enabled: false }, 503)
  const userId = callerUserId(c)
  if (!userId) return c.json({ error: 'Sign in or use an account-scoped API key' }, 401)
  const conv = await getConversationRow(c.env.DB, c.req.param('id'), userId)
  if (!conv) return c.json({ error: 'Conversation not found' }, 404)
  return c.json({ status: 'ok', conversation: conv })
})

app.get('/conversations/:id/messages', async (c) => {
  if (disabled(c)) return c.json({ error: 'AI memory disabled', enabled: false }, 503)
  const userId = callerUserId(c)
  if (!userId) return c.json({ error: 'Sign in or use an account-scoped API key' }, 401)
  const conv = await getConversationRow(c.env.DB, c.req.param('id'), userId)
  if (!conv) return c.json({ error: 'Conversation not found' }, 404)
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? '100') || 100, 1), 500)
  const messages = await listMessageRows(c.env.DB, conv.id, userId, limit)
  return c.json({ status: 'ok', conversation_id: conv.id, messages, count: messages.length })
})

app.patch('/conversations/:id', async (c) => {
  if (disabled(c)) return c.json({ error: 'AI memory disabled', enabled: false }, 503)
  const userId = callerUserId(c)
  if (!userId) return c.json({ error: 'Sign in or use an account-scoped API key' }, 401)
  const conv = await getConversationRow(c.env.DB, c.req.param('id'), userId)
  if (!conv) return c.json({ error: 'Conversation not found' }, 404)
  const body = await parseJson<{ title?: string }>(c)
  const title = (body?.title ?? '').trim()
  if (!title || title.length > 120) return c.json({ error: 'title must be 1–120 characters' }, 400)
  await renameConversationRow(c.env.DB, conv.id, userId, title)
  return c.json({ status: 'renamed', id: conv.id, title })
})

app.delete('/conversations/:id', async (c) => {
  if (disabled(c)) return c.json({ error: 'AI memory disabled', enabled: false }, 503)
  const userId = callerUserId(c)
  if (!userId) return c.json({ error: 'Sign in or use an account-scoped API key' }, 401)
  const ok = await deleteConversationRow(c.env.DB, c.req.param('id'), userId)
  if (!ok) return c.json({ error: 'Conversation not found' }, 404)
  await publishEvent(c.env.DB, userId, 'ai.conversation.deleted', { conversation_id: c.req.param('id') })
  return c.json({ status: 'deleted', id: c.req.param('id') })
})

/* -- User memory (facts about the caller) -- */

app.post('/memory', async (c) => {
  if (disabled(c)) return c.json({ error: 'AI memory disabled', enabled: false }, 503)
  const userId = callerUserId(c)
  if (!userId) return c.json({ error: 'Sign in or use an account-scoped API key' }, 401)
  const body = await parseJson<{ content?: string }>(c)
  const row = await insertMemoryRow(c.env.DB, userId, String(body?.content ?? ''), null, false)
  if (!row) {
    return c.json({ error: 'content must be 1–500 characters (and not an exact duplicate)' }, 400)
  }
  await publishEvent(c.env.DB, userId, 'ai.memory.added', { memory_id: row.id, auto: false })
  return c.json({ status: 'created', memory: row }, 201)
})

app.get('/memory', async (c) => {
  if (disabled(c)) return c.json({ error: 'AI memory disabled', enabled: false }, 503)
  const userId = callerUserId(c)
  if (!userId) return c.json({ error: 'Sign in or use an account-scoped API key' }, 401)
  const list = await listMemoryRows(c.env.DB, userId)
  return c.json({ status: 'ok', memories: list, count: list.length })
})

app.delete('/memory/:id', async (c) => {
  if (disabled(c)) return c.json({ error: 'AI memory disabled', enabled: false }, 503)
  const userId = callerUserId(c)
  if (!userId) return c.json({ error: 'Sign in or use an account-scoped API key' }, 401)
  const ok = await deleteMemoryRow(c.env.DB, c.req.param('id'), userId)
  if (!ok) return c.json({ error: 'Memory not found' }, 404)
  return c.json({ status: 'deleted', id: c.req.param('id') })
})

export default app