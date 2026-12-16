/* ============================================================
   AI memory (v3.6) — the server remembers every user
   ─────────────────────────────────────────────────────────────
   Two layers, both in D1:

   1. Conversation history — every message of every chat is
      persisted (ai_messages), so a user keeps chatting on any
      device and the model sees the last N turns as context.

   2. User memory — distilled facts about the user ("lives in
      Lagos", "learning Kotlin", "prefers short answers") stored
      in ai_memories and injected into EVERY chat as a system
      message, new conversation or not. Extracted automatically
      from conversations (every MEMORY_EXTRACT_EVERY user turns)
      or added explicitly via the API.

   Budget note: context stays bounded — last CONTEXT_MESSAGES
   turns, at most MAX_MEMORIES_PER_USER facts (≤1 line each).
   ============================================================ */

import { extractText, runChat } from './ai'
import { insertMemoryRow, listMemoryRows, listMessageRows, type MemoryRow } from './db'

/** How many past turns are replayed to the model. */
export const CONTEXT_MESSAGES = 20
/** Auto-extract durable facts every N user messages in a conversation. */
export const MEMORY_EXTRACT_EVERY = 4

/** Auto-distillation of facts is OFF by default (v4.8.2): memory stores what
    the USER explicitly asked to remember (POST /api/v1/ai/memory). Set
    AI_MEMORY_AUTO_EXTRACT=true to also learn from conversations. */
export function autoExtractEnabled(env: { AI_MEMORY_AUTO_EXTRACT?: string }): boolean {
  return env.AI_MEMORY_AUTO_EXTRACT === 'true'
}
/** Small instruction-following model used for extraction (cheap, JSON-reliable). */
export const EXTRACT_MODEL = '@cf/ibm-granite/granite-4.0-h-micro'

/** Build the system message carrying everything the server knows. */
export function buildMemorySystemPrompt(memories: MemoryRow[]): string | null {
  if (!memories.length) return null
  const facts = memories
    .slice()
    .reverse() // oldest first: reads as "earned facts accumulate"
    .map((m) => `- ${m.content}`)
    .join('\n')
  return [
    'What this server remembers about the user (durable facts, from past conversations;',
    'use them to personalize answers and never contradict them, but do not repeat them back):',
    facts,
  ].join('\n')
}

/**
 * Full context for a chat: memory system prompt + prior turns of this
 * conversation (oldest first). The caller's fresh messages go last.
 */
/** v4.8.6: a system-prompt line describing the caller's saved biodata
    (name, age, bio…), so the model can answer "what is my name / gmail".
    Gated by AI_PROFILE_CONTEXT_ENABLED (default on) and ACCOUNT_BIODATA_ENABLED.
    Returns null when there is nothing to say. */
export async function buildProfileContext(
  db: D1Database,
  userId: string,
  env: { AI_PROFILE_CONTEXT_ENABLED?: string; ACCOUNT_BIODATA_ENABLED?: string } = {}
): Promise<string | null> {
  if (!userId) return null
  if (env.AI_PROFILE_CONTEXT_ENABLED === 'false') return null
  if (env.ACCOUNT_BIODATA_ENABLED === 'false') return null
  let row: any = null
  try {
    row = await db.prepare(
      `SELECT email, display_name, age, bio, location, occupation, pronouns, birthday, website
       FROM users WHERE id = ? LIMIT 1`
    ).bind(userId).first()
  } catch {
    return null // biodata columns not migrated yet
  }
  if (!row) return null
  const facts: string[] = []
  facts.push(`email ${row.email}`)
  if (row.display_name) facts.push(`goes by ${row.display_name}`)
  if (row.age) facts.push(`${row.age} years old`)
  if (row.pronouns) facts.push(`pronouns ${row.pronouns}`)
  if (row.location) facts.push(`based in ${row.location}`)
  if (row.occupation) facts.push(`a ${row.occupation}`)
  if (row.bio) facts.push(`about them: ${String(row.bio).slice(0, 400)}`)
  if (row.birthday) facts.push(`birthday ${row.birthday}`)
  if (row.website) facts.push(`website ${row.website}`)
  return `About the user you are talking to (their own saved profile — use it to personalise, never invent facts beyond it): ${facts.join('; ')}.`
}

export async function buildChatContext(
  db: D1Database,
  userId: string,
  conversationId: string | null
): Promise<{ memoryPrompt: string | null; history: Array<{ role: 'user' | 'assistant' | 'system'; content: string }> }> {
  const [memories, history] = await Promise.all([
    listMemoryRows(db, userId),
    conversationId ? listMessageRows(db, conversationId, userId, CONTEXT_MESSAGES) : Promise.resolve([]),
  ])
  const prior = history
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }))
  return { memoryPrompt: buildMemorySystemPrompt(memories), history: prior }
}

const EXTRACT_SYSTEM = [
  'You extract durable facts about the user from a conversation excerpt.',
  'Reply with ONLY a JSON array of short fact strings (max 10, each under 120',
  'chars), e.g. ["Lives in Lagos, Nigeria","Prefers concise answers"].',
  'Only facts worth remembering across future sessions (identity, preferences,',
  'goals, projects, relationships). No transient chat details. No duplicates.',
  'If there is nothing durable, reply with [].',
].join('\n')

/**
 * Ask a cheap model for durable facts and store any new ones.
 * Runs in the background (ctx.waitUntil); failures are swallowed —
 * memory is a side-channel and must never break the chat.
 */
export async function extractMemories(
  env: { AI?: Ai; DB: D1Database },
  userId: string,
  conversationId: string,
  turns: Array<{ role: 'user' | 'assistant'; content: string }>
): Promise<number> {
  if (!env.AI) return 0
  try {
    const excerpt = turns
      .slice(-6)
      .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 600)}`)
      .join('\n')
    // Granite micro: small, instruction-tuned, cheap — reliable JSON tasks
    // like "extract facts", unlike the chat-tuned LoRA default.
    const result = await runChat(env.AI, {
      messages: [
        { role: 'system', content: EXTRACT_SYSTEM },
        { role: 'user', content: excerpt },
      ],
      model: EXTRACT_MODEL,
      max_tokens: 300,
      temperature: 0,
    })
    const text = extractText(result).trim()
    const match = text.match(/\[[\s\S]*\]/)
    if (!match) return 0
    const parsed = JSON.parse(match[0]) as unknown
    if (!Array.isArray(parsed)) return 0
    let added = 0
    for (const fact of parsed.slice(0, 10)) {
      if (typeof fact !== 'string' || !fact.trim()) continue
      const row = await insertMemoryRow(env.DB, userId, fact, conversationId, true)
      if (row) added++
    }
    return added
  } catch {
    return 0 // memory extraction must never throw into the request path
  }
}