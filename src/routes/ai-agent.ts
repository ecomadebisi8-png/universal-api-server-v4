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
import type { D1Database } from '@cloudflare/workers-types'
import type { Bindings, Variables } from '../types'
import { authOrApiKey } from '../middleware/auth'
import { parseJson } from '../lib/request'
import { DEFAULT_CHAT_MODEL, extractText, extractUsage, isKnownChatModel, runChat, type ChatMessage } from '../lib/ai'
import { checkQuota, ensureAiUsageTable, recordUsage } from '../lib/ai-quota'
import { buildChatContext, buildProfileContext } from '../lib/ai-memory'
import { enabledTools, executeTool, TOOL_CATALOG, routeIntents, routeAdminIntents, parseToolRequests, looksMeta, composeAnswer, composeAdminAnswer, adminLevelOf, isAdminLevel, type ToolContext } from '../lib/ai-tools'
import { externalEnabled, externalChat, externalModel, chatWithFallback } from '../lib/ai-external'
import { adminToolDefs, executeAdminTool } from '../lib/ai-tools-admin'
import { getConversationRow, insertMessageRow, ensureAuthTablesOnce, getUserById } from '../lib/db'
import { publishEvent } from '../lib/events'

/** v4.8.1: admins (owner-class admins and the ADMIN_EMAILS owners) never
    hit an AI quota wall. The user's email comes from the JWT when present,
    else a lookup by user id; the admins table grants count too. */
async function quotaExempt(db: D1Database, userId: string, jwtEmail?: string, adminEmails?: string): Promise<boolean> {
  const owners = String(adminEmails ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)
  if (jwtEmail && owners.includes(jwtEmail.toLowerCase())) return true
  let email = jwtEmail ?? ''
  if (!email && userId) {
    const u = await getUserById(db, userId)
    email = (u?.email ?? '').toLowerCase()
  }
  if (email && owners.includes(email)) return true
  if (!email || !userId) return false
  try {
    const row = await db.prepare(`SELECT 1 FROM admins WHERE email = ? AND (revoked_at IS NULL OR revoked_at = '') LIMIT 1`).bind(email).first()
    return !!row
  } catch {
    // table not bootstrapped yet (or a transient D1 error): NOT exempt —
    // the caller simply falls through to the normal quota check.
    return false
  }
}

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>()

app.use('/tools', authOrApiKey)
app.use('/agent', authOrApiKey)

function maxSteps(env: Bindings): number {
  const n = Number((env as any).AI_AGENT_MAX_STEPS ?? '4')
  return Math.min(Math.max(Number.isFinite(n) ? n : 4, 1), 8)
}

/** The protocol the model must follow. DO NOT "improve" the wording: this
    LoRA is extremely prompt-sensitive. Two rewrites (a decision guide, a
    numbered-rules version) both made it DESCRIBE tools instead of calling
    them; this original strict wording is the one proven to work live. */
function protocolPrompt(entries: Array<{ name: string; description: string }>): string {
  // takes the READY entries (user tools +, for admins, the admin group) —
  // filtering a name list against TOOL_CATALOG silently dropped the admin
  // tools, which live in ai-tools-admin, from the prompt (v4.8.7 fix).
  const list = entries.map((t) => `- ${t.name}: ${t.description}`).join('\n')
  return [
    'You can act on the user\'s own resources on this server.',
    'When you need data or an action, reply with EXACTLY one JSON object and nothing else:',
    '{"tool":"<name>","args":{...}}',
    'The available tools are:',
    list || '(none enabled)',
    'Rules: never invent a tool name. Never include prose in a tool reply. You may call SEVERAL tools in one reply by writing one JSON object per line (or a JSON array of them) — they all run in that order, in the same answer. After a tool result comes back as a [tool …] message, either call another tool the same way or give the final answer in plain language. Never reveal key material beyond the one key you just created.',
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
app.get('/tools', async (c) => {
  if ((c.env as any).AI_TOOLS_ENABLED === 'false') {
    return c.json({ enabled: false, tools: [] })
  }
  // the catalog is built PER CALLER: admin tools exist only for admins, so a
    // normal user asking for the tool list never learns they are there
    const toolUser = c.get('user')
    const toolKey = c.get('apiKey')
    const whoId = toolUser?.sub ?? toolKey?.user_id ?? null
    let level: 'owner' | 'admin' | 'readonly' | 'none' = 'none'
    if (whoId) level = await adminLevelOf(c.env.DB, c.env as any, whoId, (toolUser as any)?.email)
  return c.json({
    enabled: true,
    max_steps: maxSteps(c.env),
    admin: level,
    tools: [...enabledTools(c.env as any, level), ...(isAdminLevel(level) ? adminToolDefs(level) : [])].map((t) => t.function),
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

/** The agent core, also reachable from /ai/chat with { agent: true } so a
    normal chat can use tools (gated by AI_CHAT_TOOLS_ENABLED). */
export async function agentHandler(c: any) {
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
  // v4.8.1: admins are exempt from AI quotas (AI_QUOTA_ADMIN_UNLIMITED=false to disable)
  const adminUnlimited = (c.env as any).AI_QUOTA_ADMIN_UNLIMITED !== 'false'
  const exempt = adminUnlimited ? await quotaExempt(c.env.DB, userId, user?.email, (c.env as any).ADMIN_EMAILS) : false
  if (!exempt) {
    const verdict = await checkQuota(c.env.DB, keyId, keyClass)
    if (!verdict.ok) {
      c.header('Retry-After', String(verdict.retry_after_seconds))
      return c.json({ error: 'Daily AI quota exceeded', used_tokens: verdict.used, budget_tokens: verdict.budget, resets_in_seconds: verdict.retry_after_seconds }, 429)
    }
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
  const profilePrompt = await buildProfileContext(c.env.DB, userId, c.env)
  // the caller's admin level, decided once: it filters the catalog they see
  const callerAdminLevel = await adminLevelOf(c.env.DB, c.env as any, userId ?? '', (user as any)?.email)
  // The protocol instruction goes LAST among the system messages, closest to
  // the user's turn — this LoRA follows the instruction nearest the question
  // (verified live: first position lets the memory prompt derail it).
  const wire: ChatMessage[] = [
    ...(profilePrompt ? [{ role: 'system' as const, content: profilePrompt }] : []),
    ...(memoryPrompt ? [{ role: 'system' as const, content: memoryPrompt }] : []),
    ...history,
    { role: 'system', content: protocolPrompt([...enabledTools(c.env as any, callerAdminLevel), ...(isAdminLevel(callerAdminLevel) ? adminToolDefs(callerAdminLevel) : [])].map((t) => ({ name: t.function.name, description: t.function.description }))) },
    ...(userText ? [{ role: 'user' as const, content: userText }] : []),
    ...incoming,
  ]
  const lastUserText = [...wire].reverse().find((m) => m.role === 'user')?.content ?? ''

  // persist the user turn first (same rule as the conversations route)
  if (conversationId && lastUserText) {
    await insertMessageRow(c.env.DB, conversationId, userId, 'user', lastUserText)
  }

  const toolCtx: ToolContext = { env: c.env as any, userId, keyId, keyClass, email: user?.email as any }
  const steps: Array<{ tool: string; args: unknown; ok: boolean; summary: string; content?: string }> = []
  const cap = Math.min(Number(body?.max_steps ?? maxSteps(c.env)) || maxSteps(c.env), maxSteps(c.env))

  let finalText = ''
  const usageTotal = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  // v4.8.2: a smarter model lives one env var away (any OpenAI-compatible provider);
      // v4.8.4: if it fails the agent falls back to the LoRA automatically
      const useExternal = externalEnabled(c.env as any)
      let agentFallback = false
    const localAgentModel = body?.model && isKnownChatModel(body.model) ? body.model : DEFAULT_CHAT_MODEL
    const agentModel = useExternal
      ? externalModel(c.env as any)
      : localAgentModel
    /** One model turn: the external provider when configured, else the LoRA. */
    async function think(messages: any[], maxTokens = 1024) {
      if (useExternal) {
        const out = await chatWithFallback(
          c.env as any, messages, { max_tokens: maxTokens, temperature: 0.3 },
          (msgs, o) => runChat(c.env.AI!, { messages: msgs, model: DEFAULT_CHAT_MODEL, max_tokens: o.max_tokens ?? 1024, temperature: o.temperature ?? 0.3 })
        )
        agentFallback = agentFallback || out.fallback
        return out.result
      }
      return runChat(c.env.AI!, { messages, model: agentModel, max_tokens: maxTokens, temperature: 0.3 })
    }

  /** Run a tool and record it. */
  async function runTool(name: string, args: Record<string, unknown>) {
    let outcome: { ok: boolean; content: string; summary: string; follow_up?: { name: string; args: Record<string, unknown> } }
    if (name.startsWith('admin_')) {
      // defence in depth: a non-admin's catalog never contains these names, and
      // the level is re-checked here anyway
      if (!isAdminLevel(callerAdminLevel)) {
        outcome = { ok: false, content: `The tool ${name} does not exist for your account.`, summary: 'unknown tool' }
      } else {
        outcome = await executeAdminTool(name, args, { env: c.env, adminUserId: String(userId ?? ''), level: callerAdminLevel })
      }
    } else {
      outcome = await executeTool(name, args, toolCtx)
    }
    steps.push({ tool: name, args, ok: outcome.ok, summary: outcome.summary, content: outcome.content })
    if (conversationId) {
      await insertMessageRow(c.env.DB, conversationId, userId, 'system', `[tool] ${name} → ${outcome.summary}`)
    }
    return outcome
  }

  // Step 1: the deterministic router — obvious phrasings never touch the model.
      // MULTI-INTENT (v4.8.5): every clear intent in one message runs, in order,
      // each with its own self-healing follow-up, all in the same answer.
      const routedCalls = routeIntents(lastUserText || String(body?.content ?? ''))
  // v4.8.7: admin phrasings ("server stats", "ban that user") map directly for
  // admins — a normal user's message never reaches these rules, so admin
  // actions cannot be triggered by non-admins even by typing them.
  if (isAdminLevel(callerAdminLevel)) {
    for (const call of routeAdminIntents(lastUserText || String(body?.content ?? ''))) {
      if (!routedCalls.some((c) => c.name === call.name)) routedCalls.push(call)
    }
  }
      for (const call of routedCalls) {
        if (steps.some((s) => s.tool === call.name)) continue
        const outcome = await runTool(call.name, call.args)
        // the tool's turn AND its result go on the wire, exactly like the
        // model-loop path — the conversational tail below needs them to talk about
        wire.push({ role: 'assistant', content: `{"tool":"${call.name}","args":${JSON.stringify(call.args)}}` })
        wire.push({ role: 'system', content: `[tool ${call.name} ${outcome.ok ? 'ok' : 'error'}] ${outcome.content}` })
        if (outcome.follow_up && !(c.env as any).AI_TOOLS_DISABLE_FOLLOWUPS) {
          const follow = await runTool(outcome.follow_up.name, outcome.follow_up.args)
          wire.push({ role: 'system', content: `[tool ${outcome.follow_up.name} ${follow.ok ? 'ok' : 'error'}] ${follow.content}` })
        }
      }

  // Step 2: the model loop for everything the router didn't settle
    let metaRetries = 0
  for (let step = steps.length > 0 ? 1 : 0; step < cap; step++) {
    // when the deterministic router already did the job, the model only
        // needs to phrase the answer — never to repeat the same read tool
        const alreadyRan = (name: string) => steps.some((s) => s.tool === name)
        if (routedCalls.length > 0 && steps.length > 0) {
          break
        }
    const result = await think(wire)
    const usage = extractUsage(result)
    usageTotal.prompt_tokens += usage.prompt_tokens
    usageTotal.completion_tokens += usage.completion_tokens
    usageTotal.total_tokens += usage.total_tokens

    const text = (extractText(result) ?? '').trim()
        const requests = parseToolRequests(text)
        if (requests.length) {
          // v4.8.5: EVERY tool the reply asks for runs, plus any self-healing
          // follow-up a tool declares (wrong key id → list the real keys) — all
          // inside this one turn, all in the same final answer.
          const fresh = requests.filter((r: { name: string; args: Record<string, unknown> }) => !(alreadyRan(r.name) && !r.args?.name))
          if (fresh.length === 0) break
          for (const request of fresh) {
            const outcome = await runTool(request.name, request.args)
            wire.push({ role: 'assistant', content: text })
            wire.push({ role: 'system', content: `[tool ${request.name} ${outcome.ok ? 'ok' : 'error'}] ${outcome.content}` })
            // self-healing chain: the tool names the next one itself
            if (outcome.follow_up && step < cap - 1) {
              const follow = await runTool(outcome.follow_up.name, outcome.follow_up.args)
              wire.push({ role: 'system', content: `[tool ${outcome.follow_up.name} ${follow.ok ? 'ok' : 'error'}] ${follow.content}` })
              step += 1
            }
          }
          continue
        }
    // The model described tools instead of using them: sharpen once, then give
    // up on it — the deterministic router/composer covers the real work anyway.
    if (looksMeta(text) && metaRetries < 1 && steps.length === 0) {
      metaRetries += 1
      wire.push({ role: 'system', content: 'Do not explain tools. If you need one, output ONLY its JSON line. If you already have the answer, give the answer in plain words.' })
      continue
    }
    finalText = text
    break
  }

  // The final answer is built from the REAL tool data first: a small model's
  // paraphrase ("the tool has returned a JSON object…") hides the actual
  // numbers and even the key it just created. Only when no tool ran (pure
  // chat) does the model's own answer stand, and only when it isn't meta-talk.
  // v4.8.7 — THE CONVERSATIONAL TAIL. Tools ran, so their REAL results are on
  // the wire above. The model now TALKS: it explains what it found in plain
  // words (quoting the real values, never inventing new ones), says what it
  // did for the caller, and suggests one obvious next step. The deterministic
  // composer stays as the guaranteed fallback so a quiet/meta model can never
  // swallow real data again. AI_AGENT_SPEAK=false turns this off.
  if (steps.length > 0 && (c.env as any).AI_AGENT_SPEAK !== 'false') {
    try {
      const spoken = await think([
        ...wire,
        {
          role: 'system',
          content: 'You are the agent, now answer the user in plain words. Use ONLY the real tool results above: quote the actual numbers, names, keys and ids you were given — never invent values. Say what you did for them, and if there is an obvious next thing they could ask for (for example revoking a key you just listed, or creating another one), suggest it in one short line at the end. No JSON, no talk about tools, no repeating your whole reasoning.',
        },
      ], 1536)
      const spokenText = (extractText(spoken) ?? '').trim()
      const spokenUsage = extractUsage(spoken)
      usageTotal.prompt_tokens += spokenUsage.prompt_tokens
      usageTotal.completion_tokens += spokenUsage.completion_tokens
      usageTotal.total_tokens += spokenUsage.total_tokens
      // accept it only when it is real speech: not empty, not meta-talk, not JSON
      if (spokenText && !looksMeta(spokenText) && !parseToolRequests(spokenText).length && spokenText.length > 12) {
        finalText = spokenText
      } else {
        console.warn('[AGENT SPEAK] rejected the spoken answer:', JSON.stringify(spokenText.slice(0, 200)))
      }
    } catch { /* the composer below guarantees a real answer */ }
  }

  // the composer is the FALLBACK only: when the model already spoke (the
  // conversational tail), its words win — the composer must never overwrite
  // them with a raw dump.
  const composed = finalText
    ? null
    : (composeAnswer(steps)
       ?? (steps.some((s) => s.tool.startsWith('admin_') && s.ok) ? composeAdminAnswer(steps) : null))
    if (composed) {
      finalText = composed
    } else if (!finalText && steps.length) {
      // every step failed and the model said nothing: say what broke, plainly
      const failed = steps.filter((s) => !s.ok)
      finalText = failed.length
        ? `That did not work — ${failed.map((f) => `${f.tool} failed: ${f.summary}`).join('; ')}. Try a different value ("list my api keys" shows the ids you can revoke).`
        : `The model gave no answer. (${steps.length} tool step(s) ran.)`
    } else if (looksMeta(finalText)) {
    // meta-talk with no successful tool behind it: ask once for a real answer
    try {
      const retry = await think([...wire, { role: 'system', content: 'Answer the user directly in plain words. No JSON, no talk about tools.' }])
      const ru = extractUsage(retry)
      usageTotal.prompt_tokens += ru.prompt_tokens
      usageTotal.completion_tokens += ru.completion_tokens
      usageTotal.total_tokens += ru.total_tokens
      const retryText = (extractText(retry) ?? '').trim()
      if (retryText && !looksMeta(retryText)) finalText = retryText
    } catch { /* keep the original */ }
    if (looksMeta(finalText)) finalText = ''
  }

  await recordUsage(c.env.DB, keyId, userId, usageTotal)

  if (conversationId) {
    if (finalText) await insertMessageRow(c.env.DB, conversationId, userId, 'assistant', finalText, agentModel, usageTotal)
    await publishEvent(c.env.DB, userId, 'ai.message.created', { conversation_id: conversationId, role: 'assistant', via: 'agent', tool_steps: steps.length })
  } else {
    await publishEvent(c.env.DB, userId, 'ai.request', { model: agentModel, via: 'agent', tool_steps: steps.length, usage: usageTotal })
  }

  // v4.8.7 — TRUTH GUARDRAIL, applied AFTER everything else set the answer
  // it. A model mid-truncation ("I've created a new API key for you:") or a
  // paraphrase that hides a value must never cost the user the real data:
  // every failed step states its real status, and a created key is ALWAYS
  // shown — it is returned exactly once and cannot be recovered.
  {
    const append: string[] = []
    for (const s of steps) {
      if (!s.ok) {
        const why = typeof s.content === 'string' ? s.content.slice(0, 160) : String(s.content ?? '')
        append.push(`⚠ ${s.tool} failed: ${s.summary}${why && !why.includes(s.summary) ? ` — ${why}` : ''}`)
      } else if (s.tool === 'create_api_key') {
        try {
          const made = JSON.parse(String(s.content ?? '{}'))
          if (made?.key) append.push(`Key: ${made.key}${made.id ? `\nIts id (for revoking later): ${String(made.id).slice(0, 8)}` : ''}\nSave it now — it is shown once and cannot be recovered.`)
        } catch { /* the answer already carries it */ }
      }
    }
    if (append.length && finalText) {
      const missing = append.filter((line) => !finalText.includes(line.split('\n')[0]))
      if (missing.length) finalText = `${finalText}\n\n${missing.join('\n')}`
    }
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