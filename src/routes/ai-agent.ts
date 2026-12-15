/* ============================================================
   AI agent: chat the model can act through (v4.8)
   ─────────────────────────────────────────────────────────────
   GET  /api/v1/ai/tools                 the live tool catalog
   POST /api/v1/ai/agent                 one request in, actions out

   The loop: the model is given a JSON protocol in its system
   prompt; when it wants an action it replies with a single JSON
   object ({"tool":"...","args":{...}}), the server runs it AS
   THE CALLER, the result goes back as a system message, and the
   model continues. Capped by AI_AGENT_MAX_STEPS (default 4).

   Why a protocol and not native tool_calls: this account's
   Workers AI cannot run the tools task on ANY model (every
   tool-capable id answers 5007 no-such-model-or-task; only the
   UAS Default LoRA runs). The protocol works on any chat model,
   so the feature ships today and upgrades later by flipping
   NATIVE_TOOLS once the account can run a tool-capable model.

   Persistence: with conversation_id the user turn, every tool
   step and the final reply are saved into the conversation (the
   same tables the normal chat uses), so an agent session is
   resumable on any device.

   Kill switches: AI_TOOLS_ENABLED (master) + the per-group ones
   in src/lib/ai-tools.ts.
   ============================================================ */

import { Hono } from 'hono'
import type { Bindings, Variables } from '../types'
import { authOrApiKey } from '../middleware/auth'
import { parseJson } from '../lib/request'
import { DEFAULT_CHAT_MODEL, extractText, extractUsage, isKnownChatModel, runChat, type ChatMessage } from '../lib/ai'
import { checkQuota, ensureAiUsageTable, recordUsage } from '../lib/ai-quota'
import { buildChatContext } from '../lib/ai-memory'
import { enabledTools, executeTool, TOOL_CATALOG, type ToolContext } from '../lib/ai-tools'
import { getConversationRow, insertMessageRow, ensureAuthTablesOnce } from '../lib/db'
import { publishEvent } from '../lib/events'

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>()

app.use('/tools', authOrApiKey)
app.use('/agent', authOrApiKey)

function maxSteps(env: Bindings): number {
  const n = Number((env as any).AI_AGENT_MAX_STEPS ?? '4')
  return Math.min(Math.max(Number.isFinite(n) ? n : 4, 1), 8)
}

/** The protocol the model must follow. Hard rules FIRST (this model parrots
    meta-guidance back when given room), then the tool list, then a short
    presentation guide: real values, one next step, never raw JSON. */
function protocolPrompt(names: string[]): string {
  const list = TOOL_CATALOG.filter((t) => names.includes(t.name))
    .map((t) => `- ${t.name}: ${t.description}${t.write ? ' (WRITE — only when the user clearly asked)' : ''}`).join('\n')
  return [
    'You are the Universal API Server agent.',
    'RULE 1: When the user asks about their own things (keys, apps, conversations, quota) or asks you to do something on the server, answer with ONLY this JSON and nothing else:',
    '{"tool":"<name>","args":{...}}',
    'RULE 2: When the user asks anything else — chit-chat, opinions, explanations — answer in plain words, no JSON.',
    'RULE 3: Never describe a tool. Never write about calling a tool. Either the JSON line alone, or plain words.',
    'Tools:',
    list || '(none enabled — answer everything in plain words)',
    'After a [tool ...] result arrives, give the final answer in plain words: lead with the real values, say what you did in one line, add at most one short next step. No raw JSON. No key material except a key you just created.',
  ].join('\n')
}

/** Pull a tool request out of the model's reply. Tolerates ```json fences and
    the model's markdown-escaping habit (it writes get\_ai\_quota sometimes). */
function parseToolRequest(text: string): { name: string; args: Record<string, unknown> } | null {
  let t = text.trim()
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) t = fence[1].trim()
  const start = t.indexOf('{"tool"')
  if (start === -1) return null
  // walk braces to find the complete first object
  let depth = 0
  for (let i = start; i < t.length; i++) {
    if (t[i] === '{') depth++
    if (t[i] === '}') {
      depth--
      if (depth === 0) {
        const raw = t.slice(start, i + 1)
        for (const candidate of [raw, raw.replace(/\\([\\_*])/g, '$1')]) {
          try {
            const obj = JSON.parse(candidate) as { tool?: string; args?: Record<string, unknown> }
            if (obj?.tool && typeof obj.tool === 'string') {
              return { name: obj.tool.trim(), args: obj.args ?? {} }
            }
          } catch { /* try the unescaped form */ }
        }
        return null
      }
    }
  }
  return null
}

/* -- the catalog the caller can actually use right now -- */
app.get('/tools', (c) => {
  if ((c.env as any).AI_TOOLS_ENABLED === 'false') {
    return c.json({ enabled: false, tools: [] })
  }
  return c.json({
    enabled: true,
    max_steps: maxSteps(c.env),
    tools: enabledTools(c.env as any).map((t) => t.function),
  })
})

/* -- the agent loop -- */
app.post('/agent', async (c) => {
  try {
    return await agentHandler(c)
  } catch (e) {
    console.error('[AGENT FAIL]', e instanceof Error ? e.stack ?? e.message : String(e))
    return c.json({ error: 'Internal Server Error', code: 'agent_failed' }, 500)
  }
})

async function agentHandler(c: any) {
  if ((c.env as any).AI_TOOLS_ENABLED === 'false') {
    return c.json({ error: 'AI tools are disabled on this server', enabled: false }, 503)
  }
  if (!c.env.AI) return c.json({ error: 'Workers AI binding missing on this worker' }, 503)

  const user = c.get('user')
  const key = c.get('apiKey')
  const userId = user?.sub ?? key?.user_id ?? null
  if (!userId) return c.json({ error: 'Sign in or use an account-scoped API key' }, 401)

  const body = await parseJson<{
    messages?: Array<{ role?: string; content?: string }>
    content?: string
    conversation_id?: string
    model?: string
    max_steps?: number
  }>(c)

  await ensureAuthTablesOnce(c.env.DB)
  await ensureAiUsageTable(c.env.DB)

  // identity for quota: identical resolution to /ai/chat
  const keyId = key?.id ?? `jwt:${user?.sub ?? 'anon'}`
  const keyClass: 'owner' | 'standard' = key?.key_class === 'owner' ? 'owner' : 'standard'
  const verdict = await checkQuota(c.env.DB, keyId, keyClass)
  if (!verdict.ok) {
    c.header('Retry-After', String(verdict.retry_after_seconds))
    return c.json({ error: 'Daily AI quota exceeded', used_tokens: verdict.used, budget_tokens: verdict.budget, resets_in_seconds: verdict.retry_after_seconds }, 429)
  }

  // the caller's words: an explicit content string or a messages array
  const incoming: ChatMessage[] = Array.isArray(body?.messages)
    ? body.messages.filter((m) => m && typeof m.content === 'string' && ['system', 'user', 'assistant'].includes(String(m.role))).map((m) => ({ role: m.role as 'user' | 'assistant' | 'system', content: String(m.content) }))
    : []
  const userText = String(body?.content ?? '').trim()
  if (!userText && incoming.length === 0) {
    return c.json({ error: 'content (or messages) required' }, 400)
  }

  // optional persistence into a saved conversation
  let conversationId: string | null = null
  if (body?.conversation_id) {
    const conv = await getConversationRow(c.env.DB, body.conversation_id, userId)
    if (!conv) return c.json({ error: 'Conversation not found (must be one you own)' }, 404)
    conversationId = conv.id
  }

  const { memoryPrompt, history } = await buildChatContext(c.env.DB, userId, conversationId)
  const wire: ChatMessage[] = [
    { role: 'system', content: protocolPrompt(enabledTools(c.env as any).map((t) => t.function.name)) },
    ...(memoryPrompt ? [{ role: 'system' as const, content: memoryPrompt }] : []),
    ...history,
    ...(userText ? [{ role: 'user' as const, content: userText }] : []),
    ...incoming,
  ]
  const lastUserText = [...wire].reverse().find((m) => m.role === 'user')?.content ?? ''

  // persist the user turn first (same rule as the conversations route)
  if (conversationId && lastUserText) {
    await insertMessageRow(c.env.DB, conversationId, userId, 'user', lastUserText)
  }

  const toolCtx: ToolContext = { env: c.env as any, userId, keyId, keyClass }
  const steps: Array<{ tool: string; args: unknown; ok: boolean; summary: string }> = []
  const cap = Math.min(Number(body?.max_steps ?? maxSteps(c.env)) || maxSteps(c.env), maxSteps(c.env))

  let finalText = ''
  const usageTotal = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  const agentModel = body?.model && isKnownChatModel(body.model) ? body.model : DEFAULT_CHAT_MODEL

  for (let step = 0; step < cap; step++) {
    const result = await runChat(c.env.AI, { messages: wire, model: agentModel, max_tokens: 1024, temperature: 0.3 })
    const usage = extractUsage(result)
    usageTotal.prompt_tokens += usage.prompt_tokens
    usageTotal.completion_tokens += usage.completion_tokens
    usageTotal.total_tokens += usage.total_tokens

    const text = (extractText(result) ?? '').trim()
    const request = parseToolRequest(text)
    if (!request) {
      finalText = text
      break
    }
    const outcome = await executeTool(request.name, request.args, toolCtx)
    steps.push({ tool: request.name, args: request.args, ok: outcome.ok, summary: outcome.summary })
    // the model's turn and the tool result both go back on the wire
    wire.push({ role: 'assistant', content: text })
    wire.push({ role: 'system', content: `[tool ${request.name} ${outcome.ok ? 'ok' : 'error'}] ${outcome.content}` })
    if (conversationId) {
      await insertMessageRow(c.env.DB, conversationId, userId, 'system', `[tool] ${request.name} → ${outcome.summary}`)
    }
  }

  // The model sometimes goes quiet right after a tool result (its template
  // treats the [tool ...] turn as the end). Ask once more for the plain
  // answer; if it is still quiet, hand back the last tool result itself so
  // the caller never gets an empty reply after real work happened.
  if (!finalText && steps.length) {
    const ask: ChatMessage[] = [
      ...wire,
      { role: 'system', content: 'The tool results are above. Give the user the final answer now, in plain language, no JSON.' },
    ]
    try {
      const retry = await runChat(c.env.AI, { messages: ask, model: agentModel, max_tokens: 1024, temperature: 0.3 })
      const ru = extractUsage(retry)
      usageTotal.prompt_tokens += ru.prompt_tokens
      usageTotal.completion_tokens += ru.completion_tokens
      usageTotal.total_tokens += ru.total_tokens
      finalText = (extractText(retry) ?? '').trim()
    } catch { /* the fallback below covers it */ }
    if (!finalText) {
      const last = steps[steps.length - 1]
      finalText = `Done: ${last.summary}. (The model stayed quiet after the tool result — that is the raw outcome.)`
    }
  }

  await recordUsage(c.env.DB, keyId, userId, usageTotal)

  if (conversationId) {
    if (finalText) await insertMessageRow(c.env.DB, conversationId, userId, 'assistant', finalText, agentModel, usageTotal)
    await publishEvent(c.env.DB, userId, 'ai.message.created', { conversation_id: conversationId, role: 'assistant', via: 'agent', tool_steps: steps.length })
  } else {
    await publishEvent(c.env.DB, userId, 'ai.request', { model: agentModel, via: 'agent', tool_steps: steps.length, usage: usageTotal })
  }

  return c.json({
    status: 'ok',
    reply: finalText,
    tool_steps: steps,
    steps_used: steps.length,
    conversation_id: conversationId,
    model: agentModel,
    usage: usageTotal,
  }, 200)
}

export default app