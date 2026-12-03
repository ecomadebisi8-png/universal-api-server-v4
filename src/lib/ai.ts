/* ============================================================
   Workers AI lib (v3.4) — catalog + chat + embeddings
   ─────────────────────────────────────────────────────────────
   All models chosen for the FREE tier (10k neurons/day, no card).
   The default chat model is our own uploaded LoRA fine-tune
   ("uas-default", adapter on mistral-7b-instruct-v0.2), so every
   account talks to Temiloluwa's trained model by default.

   Streaming: AI.run(..., { stream: true }) returns an SSE-ish
   ReadableStream — we pass it straight through to the client.
   ============================================================ */

/** A LoRA adapter trained on a supported base (ours: "uas-default"). */
export const DEFAULT_FINETUNE = 'uas-default'
export const FINETUNE_BASE = '@cf/mistral/mistral-7b-instruct-v0.2-lora'

export type AiModelInfo = {
  id: string
  name: string
  kind: 'chat' | 'embed' | 'image'
  context?: number
  note?: string
  price_per_m_tokens?: [number, number] // [input, output] USD
}

/** Curated catalog — everything here is usable on the free plan. */
export const AI_MODELS: AiModelInfo[] = [
  {
    id: FINETUNE_BASE,
    name: 'UAS Default (fine-tuned)',
    kind: 'chat',
    context: 32768,
    note: `LoRA adapter "${DEFAULT_FINETUNE}" — the server's own trained model`,
    price_per_m_tokens: [0.11, 0.19],
  },
  {
    id: '@cf/meta-llama/llama-3.1-8b-instruct-fp8',
    name: 'Llama 3.1 8B (fast)',
    kind: 'chat',
    context: 128000,
    note: 'general-purpose fallback chat model',
    price_per_m_tokens: [0.13, 0.24],
  },
  {
    id: '@cf/ibm-granite/granite-4.0-h-micro',
    name: 'Granite 4.0 Micro (cheap)',
    kind: 'chat',
    context: 131072,
    note: 'cheapest full chat — great for high-volume keys',
    price_per_m_tokens: [0.017, 0.11],
  },
  {
    id: '@cf/baai/bge-m3',
    name: 'BGE-M3 (embeddings)',
    kind: 'embed',
    note: 'multilingual embeddings, 1024 dims',
    price_per_m_tokens: [0.012, 0],
  },
  {
    id: '@cf/google/embeddinggemma-2',
    name: 'EmbeddingGemma 2',
    kind: 'embed',
    note: 'multimodal text/image embeddings, 768 dims',
    price_per_m_tokens: [0.0017, 0],
  },
]

export const DEFAULT_CHAT_MODEL = FINETUNE_BASE
export const DEFAULT_EMBED_MODEL = '@cf/baai/bge-m3'

export function findModel(id: string): AiModelInfo | undefined {
  return AI_MODELS.find((m) => m.id === id)
}

/** Model id validation — reject anything outside the catalog (no arbitrary ids). */
export function isKnownChatModel(id: string): boolean {
  const m = findModel(id)
  return !!m && m.kind === 'chat'
}
export function isKnownEmbedModel(id: string): boolean {
  const m = findModel(id)
  return !!m && m.kind === 'embed'
}

/* -- Chat message types (OpenAI-compatible in, Workers AI out) -- */
export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string }

export type ChatOptions = {
  messages: ChatMessage[]
  model?: string
  max_tokens?: number
  temperature?: number
  stream?: boolean
  /** Use the uploaded LoRA adapter instead of the base model. */
  finetune?: string
}

/**
 * Run a chat completion. With stream:true returns the raw SSE
 * ReadableStream (caller pipes it to the client); otherwise the
 * parsed JSON result.
 */
export async function runChat(ai: Ai, opts: ChatOptions & { stream: true }): Promise<ReadableStream>
export async function runChat(ai: Ai, opts: ChatOptions & { stream?: false }): Promise<unknown>
export async function runChat(ai: Ai, opts: ChatOptions): Promise<ReadableStream | unknown> {
  const model = opts.model && isKnownChatModel(opts.model) ? opts.model : DEFAULT_CHAT_MODEL
  const payload: Record<string, unknown> = {
    messages: opts.messages,
    max_tokens: Math.min(Math.max(opts.max_tokens ?? 512, 1), 4096),
    temperature: Math.min(Math.max(opts.temperature ?? 0.6, 0), 1),
    stream: !!opts.stream,
  }
  // raw:true lets the LoRA's own chat template format the prompt
  if (opts.finetune) payload.lora = opts.finetune
  if (model === FINETUNE_BASE) {
    payload.raw = true
    payload.lora = opts.finetune || DEFAULT_FINETUNE
  }
  return await ai.run(model as never, payload as never)
}

/** Normalize usage counting regardless of model quirks. */
export function extractUsage(result: unknown): { prompt_tokens: number; completion_tokens: number; total_tokens: number } {
  const u = (result as { usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } })?.usage
  const prompt = Number(u?.prompt_tokens ?? 0) || 0
  const completion = Number(u?.completion_tokens ?? 0) || 0
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

/** Best-effort text extraction for non-streaming chat responses.
 *  Handles all shapes seen on the Workers AI catalog: {response},
 *  {result:{response}} and OpenAI-style {choices:[{message:{content}}]}
 *  (some catalog models, e.g. granite, reply in the OpenAI shape). */
export function extractText(result: unknown): string {
  const r = result as {
    response?: unknown
    result?: { response?: unknown }
    choices?: Array<{ message?: { content?: unknown } }>
  }
  if (typeof r?.response === 'string') return r.response
  if (typeof r?.result?.response === 'string') return r.result.response
  const choice = r?.choices?.[0]?.message?.content
  if (typeof choice === 'string') return choice
  return ''
}

/** Embed a batch of texts. Returns the raw Workers AI result (data arrays). */
export async function runEmbed(ai: Ai, texts: string[], model?: string) {
  const m = model && isKnownEmbedModel(model) ? model : DEFAULT_EMBED_MODEL
  return await ai.run(m as never, { text: texts } as never)
}