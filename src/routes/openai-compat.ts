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
    stream?: boolean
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

  /* -- v4.4: OpenAI-style streaming (stream: true) --
     Workers AI hands back its own SSE stream; we re-frame every token
     into OpenAI chunk shape so any OpenAI SDK (or plain curl) reads it
     natively. Usage can't be counted mid-flight, so we estimate from
     the streamed characters (chars/4) when the stream closes — the
     non-streaming path stays the exact-count one. */
  if (body?.stream === true) {
    try {
      const aiStream = await runChat(c.env.AI, { ...opts, stream: true })
      const id = `uas-${Date.now().toString(36)}`
      const created = Math.floor(Date.now() / 1000)
      const encoder = new TextEncoder()
      const chunk = (delta: Record<string, unknown>, finish: string | null) =>
        encoder.encode(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)

      let chars = 0
      const out = new ReadableStream({
        async start(controller) {
          try {
            controller.enqueue(chunk({ role: 'assistant' }, null))
            const reader = (aiStream as ReadableStream).getReader()
            const decoder = new TextDecoder()
            let buf = ''
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              buf += decoder.decode(value, { stream: true })
              const lines = buf.split('\n')
              buf = lines.pop() ?? ''
              for (const line of lines) {
                const trimmed = line.trim()
                if (!trimmed.startsWith('data:')) continue
                const payload = trimmed.slice(5).trim()
                if (!payload || payload === '[DONE]') continue
                try {
                  const piece = JSON.parse(payload) as { response?: string }
                  const text = piece.response ?? ''
                  if (!text) continue
                  chars += text.length
                  controller.enqueue(chunk({ content: text }, null))
                } catch {
                  // partial JSON between chunks: ignore, the next line completes it
                }
              }
            }
            controller.enqueue(chunk({}, 'stop'))
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            controller.close()
          } catch (e) {
            controller.error(e)
          } finally {
            const est = Math.ceil(chars / 4)
            await recordUsage(c.env.DB, who.keyId, who.userId, { prompt_tokens: 0, completion_tokens: est })
            await publishEvent(c.env.DB, who.userId, 'ai.request', { model, kind: 'openai_compat_stream', usage: { total_tokens: est } })
          }
        },
      })

      c.header('Content-Type', 'text/event-stream')
      c.header('Cache-Control', 'no-store')
      c.header('Connection', 'keep-alive')
      return c.body(out)
    } catch (e) {
      return c.json(
        { error: { message: e instanceof Error ? e.message : String(e), type: 'upstream_error' } },
        502
      )
    }
  }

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