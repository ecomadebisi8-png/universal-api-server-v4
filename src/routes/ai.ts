/* ============================================================
   AI routes (v3.4) — chat / embeddings / models / quota
   ─────────────────────────────────────────────────────────────
   POST /api/v1/ai/chat        messages in, streamed tokens out
   POST /api/v1/ai/embed       embeddings
   GET  /api/v1/ai/models      catalog (+ our LoRA fine-tune)
   GET  /api/v1/ai/quota       per-key daily usage + remaining
   POST /v1/chat/completions   OpenAI-compatible wrapper

   All endpoints: JWT or API key (authOrApiKey). The default
   "owner" key carries the biggest daily budget; user-created
   "standard" keys a smaller one (see src/lib/ai-quota.ts).
   AI usage emits events on the v3.3 event bus.
   ============================================================ */

import { Hono } from 'hono'
import type { Bindings, Variables } from '../types'
import { authOrApiKey } from '../middleware/auth'
import { parseJson } from '../lib/request'
import {
  AI_MODELS,
  DEFAULT_CHAT_MODEL,
  DEFAULT_EMBED_MODEL,
  DEFAULT_FINETUNE,
  extractText,
  extractUsage,
  runChat,
  runEmbed,
  type ChatMessage,
} from '../lib/ai'
import { checkQuota, ensureAiUsageTable, getDailyUsage, recordUsage } from '../lib/ai-quota'
import { agentHandler } from './ai-agent'
import { externalEnabled, externalChat, externalModel, externalChatModels, chatWithFallback } from '../lib/ai-external'
import { buildChatContext, buildProfileContext, extractMemories, MEMORY_EXTRACT_EVERY, autoExtractEnabled } from '../lib/ai-memory'
import { getConversationRow, insertMessageRow, listMessageRows } from '../lib/db'
import { publishEvent } from '../lib/events'

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>()

/* / and /models are public (catalog leaks nothing — better DX: OpenAI SDKs
   list models before authenticating). Chat/embed/quota need identity. */
app.use('/chat', authOrApiKey)
app.use('/embed', authOrApiKey)
app.use('/quota', authOrApiKey)

/** Who is calling: (userId, apiKeyId, keyClass, source). */
function caller(c: any): { userId: string | null; keyId: string; keyClass: 'owner' | 'standard'; via: 'jwt' | 'api_key' } {
  const user = c.get('user')
  const key = c.get('apiKey')
  return {
    userId: user?.sub ?? key?.user_id ?? null,
    keyId: key?.id ?? `jwt:${user?.sub ?? 'anon'}`,
    keyClass: key?.key_class === 'owner' ? 'owner' : 'standard',
    via: key ? 'api_key' : 'jwt',
  }
}

function aiMissing(c: any) {
  return c.json({ error: 'AI not configured', message: 'The Workers AI binding is missing from this deployment.' }, 503)
}

/* -- Module map -- */
app.get('/', (c) =>
  c.json({
    module: 'ai',
    version: 'v3.6',
    status: 'ok',
    finetune: DEFAULT_FINETUNE,
    default_chat_model: DEFAULT_CHAT_MODEL,
    default_embed_model: DEFAULT_EMBED_MODEL,
    endpoints: [
      'POST /api/v1/ai/chat   { messages, model?, max_tokens?, temperature?, stream?, finetune?, conversation_id? }',
      'POST /api/v1/ai/embed  { texts: string[], model? }',
      'GET  /api/v1/ai/models',
      'GET  /api/v1/ai/quota',
      'POST /v1/chat/completions  (OpenAI-compatible)',
      'GET  /api/v1/ai/conversations   (v3.6 persistent chats)',
      'GET  /api/v1/ai/memory         (v3.6 facts about you)',
    ],
    memory: 'conversation history + distilled user memory persist in D1 and sync across devices',
    quota: 'per-key daily token budget; 429 + Retry-After when exceeded',
  })
)

/* -- Catalog -- */
app.get('/models', (c) => {
  // the external provider's models join the catalog when it is on, so the
  // console can pick any of them (only EXTERNAL_AI_MODEL serves by default)
  const extras = externalEnabled(c.env)
    ? externalChatModels(c.env).map((m) => ({
        id: m.id, name: m.name, kind: 'chat', provider: 'external',
        context: 131072, note: m.note,
        active: c.env.EXTERNAL_AI_MODEL === m.id,
      }))
    : []
  return c.json({
    status: 'ok',
    models: [...extras, ...AI_MODELS],
    finetune: { name: DEFAULT_FINETUNE, base: DEFAULT_CHAT_MODEL },
    default_chat_model: externalEnabled(c.env) ? externalModel(c.env) : DEFAULT_CHAT_MODEL,
    note: 'provider=external entries run on the configured smart provider; otherwise the first entry is the server\'s own trained LoRA adapter.',
  })
})

/* -- Quota status for the calling key -- */
app.get('/quota', async (c) => {
  const who = caller(c)
  await ensureAiUsageTable(c.env.DB)
  const today = await getDailyUsage(c.env.DB, who.keyId)
  return c.json({
    status: 'ok',
    key_id: who.keyId,
    key_class: who.keyClass,
    today: { used_tokens: today.used, requests: today.requests },
  })
})

/* -- Chat -- */
app.post('/chat', async (c) => {
  if (!c.env.AI) return aiMissing(c)
  // v4.8.1: agent mode. A normal chat that may use tools: {agent:true}
  // delegates to the agent core (which persists into conversation_id when
  // one is sent). Gated by AI_CHAT_TOOLS_ENABLED — off = plain chat only.
  const peek = await c.req.json().catch(() => null)
  if (peek?.agent === true && c.env.AI_CHAT_TOOLS_ENABLED !== 'false') {
    return agentHandler(c)
  }
  const who = caller(c)
  await ensureAiUsageTable(c.env.DB)

  const verdict = await checkQuota(c.env.DB, who.keyId, who.keyClass)
  if (!verdict.ok) {
    await publishEvent(c.env.DB, who.userId, 'ai.quota_exceeded', {
      key_id: who.keyId, used: verdict.used, budget: verdict.budget,
    })
    c.header('Retry-After', String(verdict.retry_after_seconds))
    return c.json({
      error: 'Daily AI quota exceeded',
      used_tokens: verdict.used,
      budget_tokens: verdict.budget,
      resets_in_seconds: verdict.retry_after_seconds,
      key_class: who.keyClass,
    }, 429)
  }

  const body = await parseJson<{
    messages?: ChatMessage[]
    model?: string
    max_tokens?: number
    temperature?: number
    stream?: boolean
    finetune?: string
    conversation_id?: string
  }>(c)

  const messages = (Array.isArray(body?.messages) ? body.messages : []).filter(
    (m: any) => m && typeof m.content === 'string' && ['system', 'user', 'assistant'].includes(m.role)
  )
  if (messages.length === 0) {
    return c.json({ error: 'messages (role/content) required' }, 400)
  }

  // v3.6: optional persistent conversation. Identity is required to persist
  // (history is per-user); without conversation_id the call stays stateless,
  // exactly like v3.4/v3.5.
  const memoryEnabled = c.env.AI_MEMORY_ENABLED !== 'false'
  let conversationId: string | null = null
  if (body?.conversation_id) {
    if (!memoryEnabled) return c.json({ error: 'AI memory disabled', enabled: false }, 503)
    if (!who.userId) return c.json({ error: 'Persisting a conversation requires a signed-in user' }, 401)
    const conv = await getConversationRow(c.env.DB, body.conversation_id, who.userId)
    if (!conv) return c.json({ error: 'Conversation not found (must be one you own)' }, 404)
    conversationId = conv.id
  }

  // The last user message is the turn we persist when a chat is ongoing.
  const lastUserMessage = [...messages].reverse().find((m) => m.role === 'user')

  // Context: everything the server remembers (user facts) + prior turns.
  const { memoryPrompt, history } = await buildChatContext(c.env.DB, who.userId ?? '', conversationId)
  const profilePrompt = await buildProfileContext(c.env.DB, who.userId ?? '', c.env)
  const contextMessages: ChatMessage[] = [
    ...(profilePrompt ? [{ role: 'system' as const, content: profilePrompt }] : []),
    ...(memoryPrompt ? [{ role: 'system' as const, content: memoryPrompt }] : []),
    ...history,
    ...messages,
  ]

  const opts = {
    messages: contextMessages,
    model: body?.model,
    max_tokens: body?.max_tokens,
    temperature: body?.temperature,
    finetune: body?.finetune,
  }

  try {
    if (body?.stream) {
      const stream = await runChat(c.env.AI, { ...opts, stream: true })
      // Stream path: usage is metered best-effort AFTER the stream is consumed.
      // Cloudflare embeds usage in the final SSE frame; we meter a floor
      // estimate up front so quota can't be trivially bypassed by streaming.
      const estIn = contextMessages.reduce((n, m) => n + Math.ceil(m.content.length / 4), 0)
      await recordUsage(c.env.DB, who.keyId, who.userId, {
        prompt_tokens: estIn,
        completion_tokens: Math.min((opts.max_tokens ?? 512), verdict.remaining),
      })
      await publishEvent(c.env.DB, who.userId, 'ai.request', { model: opts.model ?? DEFAULT_CHAT_MODEL, stream: true, conversation_id: conversationId })

      let out = stream as ReadableStream
      if (conversationId && who.userId) {
        // Wrap the stream: pass bytes through untouched while decoding the
        // SSE frames to accumulate the reply for persistence.
        const { memoryPrompt: _mp, history: _h, ...persistArgv } = { memoryPrompt, history }
        void _mp; void _h; void persistArgv
        const convId = conversationId
        const userId = who.userId
        const env = c.env
        let accumulator = ''
        const decoder = new TextDecoder()
        const decode = (chunk: Uint8Array) => decoder.decode(chunk, { stream: true })
        const transform = new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            controller.enqueue(chunk)
            try {
              accumulator += decode(chunk)
            } catch {
              // decoding is best-effort; persistence is best-effort
            }
          },
          async flush() {
            const reply = accumulator.trim()
            accumulator = ''
            try {
              if (lastUserMessage) await insertMessageRow(env.DB, convId, userId, 'user', lastUserMessage.content)
              if (reply) {
                await insertMessageRow(env.DB, convId, userId, 'assistant', reply, opts.model ?? null)
                await publishEvent(env.DB, userId, 'ai.message.created', { conversation_id: convId, role: 'assistant' })
              }
              // Every Nth turn, distill durable facts about the user.
              const turns = await listMessageRows(env.DB, convId, userId, 1000)
              const userTurns = turns.filter((m) => m.role === 'user').length
              if (userTurns > 0 && userTurns % MEMORY_EXTRACT_EVERY === 0 && autoExtractEnabled(c.env)) {
                const recent = turns.slice(-8).map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }))
                const added = await extractMemories(env, userId, convId, recent)
                if (added > 0) {
                  await publishEvent(env.DB, userId, 'ai.memory.added', { conversation_id: convId, auto: true, count: added })
                }
              }
            } catch {
              // persistence failure must never surface to a streamed reply
            }
          },
        })
        out = (stream as ReadableStream).pipeThrough(transform)
      }
      return new Response(out, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no',
        },
      })
    }

    // v4.8.2: when an external provider is configured, non-streamed chat runs on
        // that (smarter) model; the LoRA keeps streaming until a stream-capable
        // provider path is added.
        let result: unknown
            let usedModel = opts.model ?? DEFAULT_CHAT_MODEL
            let smartFallback = false
            if (externalEnabled(c.env)) {
              // the smart provider serves the answer; if it fails we fall back to the
              // LoRA that always runs (EXTERNAL_AI_FALLBACK=false opts out)
              const out = await chatWithFallback(
                c.env,
                contextMessages,
                { max_tokens: opts.max_tokens, temperature: opts.temperature },
                (msgs, o) => runChat(c.env.AI!, { messages: msgs, model: DEFAULT_CHAT_MODEL, max_tokens: o.max_tokens ?? 1024, temperature: o.temperature ?? 0.6 })
              )
              result = out.result
              smartFallback = out.fallback
              usedModel = out.fallback ? DEFAULT_CHAT_MODEL : externalModel(c.env)
            } else {
              result = await runChat(c.env.AI!, { ...opts, stream: false })
            }
            const usage = extractUsage(result)
        await recordUsage(c.env.DB, who.keyId, who.userId, usage)
        const reply = extractText(result)
        await publishEvent(c.env.DB, who.userId, 'ai.request', {
          model: usedModel, stream: false, usage, conversation_id: conversationId,
        })

    if (conversationId && who.userId) {
      if (lastUserMessage) await insertMessageRow(c.env.DB, conversationId, who.userId, 'user', lastUserMessage.content)
      if (reply) await insertMessageRow(c.env.DB, conversationId, who.userId, 'assistant', reply, opts.model ?? DEFAULT_CHAT_MODEL, usage)
      await publishEvent(c.env.DB, who.userId, 'ai.message.created', { conversation_id: conversationId, role: 'assistant' })
      // Every Nth turn, distill durable facts about the user (background).
      const turns = await listMessageRows(c.env.DB, conversationId, who.userId, 1000)
      const userTurns = turns.filter((m) => m.role === 'user').length
      if (userTurns > 0 && userTurns % MEMORY_EXTRACT_EVERY === 0 && autoExtractEnabled(c.env)) {
        const recent = turns.slice(-8).map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }))
        const added = await extractMemories(c.env, who.userId, conversationId, recent)
        if (added > 0) {
          await publishEvent(c.env.DB, who.userId, 'ai.memory.added', { conversation_id: conversationId, auto: true, count: added })
        }
      }
    }

    return c.json({
          status: 'ok',
          // report the model that ACTUALLY answered (external provider when on)
          model: usedModel,
          finetune: externalEnabled(c.env) ? null : DEFAULT_FINETUNE,
          // 'local' = the smart provider failed and the LoRA answered instead
          ...(smartFallback ? { fallback: 'local' } : {}),
          response: reply,
          usage,
          conversation_id: conversationId,
        })
  } catch (e) {
    return c.json(
      { error: 'AI run failed', message: e instanceof Error ? e.message : String(e) },
      502
    )
  }
})

/* -- Embeddings -- */
app.post('/embed', async (c) => {
  if (!c.env.AI) return aiMissing(c)
  const who = caller(c)
  await ensureAiUsageTable(c.env.DB)

  const verdict = await checkQuota(c.env.DB, who.keyId, who.keyClass)
  if (!verdict.ok) {
    c.header('Retry-After', String(verdict.retry_after_seconds))
    return c.json({
      error: 'Daily AI quota exceeded',
      used_tokens: verdict.used,
      budget_tokens: verdict.budget,
      resets_in_seconds: verdict.retry_after_seconds,
    }, 429)
  }

  const body = await parseJson<{ texts?: string[]; model?: string }>(c)
  const texts = (body?.texts ?? []).filter((t) => typeof t === 'string' && t.length > 0)
  if (texts.length === 0 || texts.length > 100) {
    return c.json({ error: 'texts: 1-100 non-empty strings required' }, 400)
  }

  try {
    const result = await runEmbed(c.env.AI, texts, body?.model)
    const estIn = texts.reduce((n, t) => n + Math.ceil(t.length / 4), 0)
    await recordUsage(c.env.DB, who.keyId, who.userId, { prompt_tokens: estIn, completion_tokens: 0 })
    await publishEvent(c.env.DB, who.userId, 'ai.request', {
      model: body?.model ?? DEFAULT_EMBED_MODEL, kind: 'embed', count: texts.length,
    })
    return c.json({ status: 'ok', model: body?.model ?? DEFAULT_EMBED_MODEL, count: texts.length, result })
  } catch (e) {
    return c.json({ error: 'Embed run failed', message: e instanceof Error ? e.message : String(e) }, 502)
  }
})

export default app