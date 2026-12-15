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