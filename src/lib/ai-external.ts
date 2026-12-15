/* ============================================================
   Optional external AI provider (v4.8.2)
   ─────────────────────────────────────────────────────────────
   This account's Workers AI can only run the small Mistral LoRA
   (every other model id answers 5007 no-such-model-or-task). When
   you want a genuinely smarter model, point the server at any
   OpenAI-compatible provider (OpenRouter, Groq, OpenAI itself,
   a vLLM box — anything serving /chat/completions):

     EXTERNAL_AI_ENABLED  = "true"
     EXTERNAL_AI_BASE_URL = "https://openrouter.ai/api/v1"
     EXTERNAL_AI_API_KEY  = secret (wrangler secret put)
     EXTERNAL_AI_MODEL    = "e.g. meta-llama/llama-3.3-70b-instruct"

   When enabled, non-streamed chat + the agent run on that model
   instead of the LoRA, and the quota still applies (billing is
   yours at the provider). Streaming stays on the LoRA for now.

   Off by default: with the vars unset nothing changes at all.
   ============================================================ */

import type { ChatMessage } from './ai'

export interface ExternalEnv {
  EXTERNAL_AI_ENABLED?: string
  EXTERNAL_AI_BASE_URL?: string
  EXTERNAL_AI_API_KEY?: string
  EXTERNAL_AI_MODEL?: string
}

export function externalEnabled(env: ExternalEnv): boolean {
  return env.EXTERNAL_AI_ENABLED === 'true'
    && !!env.EXTERNAL_AI_BASE_URL
    && !!env.EXTERNAL_AI_API_KEY
    && !!env.EXTERNAL_AI_MODEL
}

/** The model id reported to clients when the external provider answers. */
export function externalModel(env: ExternalEnv): string {
  return env.EXTERNAL_AI_MODEL ?? 'external'
}

/** One non-streamed chat completion. Returns the OpenAI-shaped result. */
export async function externalChat(
  env: ExternalEnv,
  messages: ChatMessage[],
  opts: { max_tokens?: number; temperature?: number } = {}
): Promise<unknown> {
  const base = (env.EXTERNAL_AI_BASE_URL as string).replace(/\/+$/, '')
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.EXTERNAL_AI_API_KEY}`,
    },
    body: JSON.stringify({
      model: env.EXTERNAL_AI_MODEL,
      messages,
      max_tokens: Math.min(Math.max(opts.max_tokens ?? 512, 1), 8192),
      temperature: Math.min(Math.max(opts.temperature ?? 0.6, 0), 1),
      stream: false,
    }),
    signal: AbortSignal.timeout(60_000),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`external provider ${res.status}: ${body.slice(0, 200)}`)
  }
  return await res.json()
}

/** Chat with automatic fallback to the local model (v4.8.4).
    The smart provider is a guest: if it is down, rate-limited or
    returns garbage, the caller silently falls back to the LoRA that
    always runs — an answer beats an error. EXTERNAL_AI_FALLBACK=false
    opts out. The returned shape says which brain answered. */
export async function chatWithFallback(
  env: ExternalEnv & { AI?: unknown; EXTERNAL_AI_FALLBACK?: string },
  messages: ChatMessage[],
  opts: { max_tokens?: number; temperature?: number; model?: string } = {},
  localRun?: (messages: ChatMessage[], opts: { max_tokens?: number; temperature?: number }) => Promise<unknown>
): Promise<{ result: unknown; fallback: boolean; error?: string }> {
  if (!externalEnabled(env)) {
    const result = await (localRun
      ? localRun(messages, opts)
      : Promise.reject(new Error('no local runner supplied')))
    return { result, fallback: false }
  }
  try {
    const result = await externalChat(env, messages, opts)
    return { result, fallback: false }
  } catch (e) {
    if (env.EXTERNAL_AI_FALLBACK === 'false' || !localRun) throw e
    console.warn('[EXTERNAL AI] falling back to the local model:', e instanceof Error ? e.message : String(e))
    try {
      const result = await localRun(messages, opts)
      return { result, fallback: true, error: e instanceof Error ? e.message : String(e) }
    } catch (localError) {
      throw e // the local failure is the more honest one
    }
  }
}

/** Models the configured external provider is known to serve (static list —
    cheap, no extra round-trip per /models call; refreshed when we change
    provider). Each entry is filtered to what OUR key actually has. */
export function externalChatModels(env: ExternalEnv): Array<{ id: string; name: string; note: string }> {
  const base = String(env.EXTERNAL_AI_BASE_URL ?? '')
  if (base.includes('groq.com')) {
    return [
      { id: 'openai/gpt-oss-120b', name: 'GPT-OSS 120B (Groq)', note: 'the strongest on your key — 117B MoE, great reasoning' },
      { id: 'openai/gpt-oss-20b', name: 'GPT-OSS 20B (Groq)', note: 'small and very fast' },
      { id: 'qwen/qwen3.8-27b', name: 'Qwen 3.8 27B (Groq)', note: 'strong multivalent chat + code' },
      { id: 'allam-2-7b', name: 'Allam 2 7B (Groq)', note: 'Arabic-first chat' },
    ]
  }
  return []
}