/* ============================================================
   Default key engine (v3.4)
   ─────────────────────────────────────────────────────────────
   Every account gets ONE owner-class key at signup:
     - permissions ['read','write','admin'] (admin module stays
       owner-email-gated, so this is power, not privilege)
     - the biggest daily AI quota (DAILY_TOKEN_BUDGET.owner)
     - plaintext retrievable at login (AES-encrypted at rest)
   User-created keys are 'standard' class: smaller quota, and the
   default key cannot be revoked — only rotated.
   ============================================================ */

import { generateApiKeyPlain, hashApiKey } from './random'
import { decryptKeyPlain, encryptKeyPlain } from './key-store'
import { createApiKeyRowWithClass, getDefaultKeyRow, deleteApiKeyRow } from './db'

/** Create the account's default key. Returns the PLAINTEXT (shown once at register + on every login). */
export async function createDefaultKeyForUser(db: D1Database, userId: string, jwtSecret: string): Promise<string> {
  const plain = generateApiKeyPlain()
  const keyHash = await hashApiKey(plain)
  const cipher = await encryptKeyPlain(plain, jwtSecret)
  await createApiKeyRowWithClass(db, userId, 'default', keyHash, ['read', 'write', 'admin'], 'owner', cipher)
  return plain
}

/**
 * Plaintext of the default key, for login responses.
 * Rotates the row if decryption fails (e.g. JWT_SECRET changed).
 */
export async function getDefaultKeyPlain(db: D1Database, userId: string, jwtSecret: string): Promise<string> {
  const row = await getDefaultKeyRow(db, userId)
  if (!row?.key_cipher) return await createDefaultKeyForUser(db, userId, jwtSecret)
  const plain = await decryptKeyPlain(row.key_cipher, jwtSecret)
  if (plain) return plain
  // Ciphertext undecryptable (rotated secret): re-issue idempotently
  await deleteApiKeyRow(db, row.id, userId)
  return await createDefaultKeyForUser(db, userId, jwtSecret)
}

/** Rotate: new key, same class. Old plaintext stops working. */
export async function rotateDefaultKey(db: D1Database, userId: string, jwtSecret: string): Promise<string> {
  const row = await getDefaultKeyRow(db, userId)
  if (row) await deleteApiKeyRow(db, row.id, userId)
  return await createDefaultKeyForUser(db, userId, jwtSecret)
}