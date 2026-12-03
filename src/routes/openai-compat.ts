/* ============================================================
   OpenAI-compatible endpoint (v3.4) — POST /v1/chat/completions
   ─────────────────────────────────────────────────────────────
   Any OpenAI SDK works against the server by pointing
   base_url at us. Same auth + quota engine as /api/v1/ai:
   JWT or API key (X-API-Key), per-key daily token budgets.
   ============================================================ */

import { Hono } from 'hono'
import type { Bindings, Variables } from '../types'
import { authOrApiKey } from '../middleware/auth'
import { parseJson } from '../lib/request'
import {
  DEFAULT_CHAT_MODEL,
  DEFAULT_FINETUNE,
  extractText,
  extractUsage,
  isKnownChatModel,
  runChat,
  type ChatMessage,
} from '../lib/ai'
import { checkQuota, ensureAiUsageTable, recordUsage } from '../lib/ai-quota'
import { publishEvent } from '../lib/events'

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>()

app.use('*', authOrApiKey)

function caller(c: any): { userId: string | null; keyId: string; keyClass: 'owner' | 'standard' } {
  const user = c.get('user')
  const key = c.get('apiKey')
  return {
    userId: user?.sub ?? key?.user_id ?? null,
    keyId: key?.id ?? `jwt:${user?.sub ?? 'anon'}`,
    keyClass: key?.key_class === 'owner' ? 'owner' : 'standard',
  }
}

app.post('/chat/completions', async (c) => {
  if (!c.env.AI) return c.json({ error: 'AI not configured' }, 503)

  const who = caller(c)
  await ensureAiUsageTable(c.env.DB)

  const verdict = await checkQuota(c.env.DB, who.keyId, who.keyClass)
  if (!verdict.ok) {
    await publishEvent(c.env.DB, who.userId, 'ai.quota_exceeded', {
      key_id: who.keyId, used: verdict.used, budget: verdict.budget,
    })
    c.header('Retry-After', String(verdict.retry_after_seconds))
    return c.json({
      error: { message: 'Daily AI quota exceeded', type: 'rate_limit_exceeded' },
    }, 429)
  }

  const body = await parseJson<{
    model?: string
    messages?: ChatMessage[]
    max_tokens?: number
    temperature?: number
  }>(c)

  const messages = (Array.isArray(body?.messages) ? body.messages : []).filter(
    (m: any) => m && typeof m.content === 'string' && ['system', 'user', 'assistant'].includes(m.role)
  )
  if (messages.length === 0) {
    return c.json({ error: { message: 'messages required', type: 'invalid_request_error' } }, 400)
  }

  // OpenAI clients send their own model names; anything outside our
  // catalog maps to the default fine-tuned model.
  const requested = body?.model
  const model = requested && isKnownChatModel(requested) ? requested : DEFAULT_CHAT_MODEL
  if (requested && !isKnownChatModel(requested)) {
    c.header('X-UAS-Model-Mapped', `${requested} -> ${DEFAULT_CHAT_MODEL}`)
  }

  const opts = { messages, model, max_tokens: body?.max_tokens, temperature: body?.temperature }

  try {
    const result = await runChat(c.env.AI, { ...opts, stream: false })
    const usage = extractUsage(result)
    await recordUsage(c.env.DB, who.keyId, who.userId, usage)
    await publishEvent(c.env.DB, who.userId, 'ai.request', { model, kind: 'openai_compat', usage })

    return c.json({
      id: `uas-${Date.now().toString(36)}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        { index: 0, message: { role: 'assistant', content: extractText(result) }, finish_reason: 'stop' },
      ],
      usage: {
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        total_tokens: usage.total_tokens,
      },
      uas_finetune: DEFAULT_FINETUNE,
    })
  } catch (e) {
    return c.json(
      { error: { message: e instanceof Error ? e.message : String(e), type: 'upstream_error' } },
      502
    )
  }
})

export default app