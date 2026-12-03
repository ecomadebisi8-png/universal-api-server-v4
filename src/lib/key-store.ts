/* ============================================================
   Default-key secret store (v3.4)
   ─────────────────────────────────────────────────────────────
   API keys are normally hash-only (plaintext shown once). The
   DEFAULT key is different: Temiloluwa wants it "loaded on each
   login", so its plaintext must be retrievable. We store it
   encrypted (AES-GCM, key derived from JWT_SECRET via HKDF-SHA256)
   instead of plaintext.

   Without JWT_SECRET the ciphertext is inert; a dump of the
   database alone does not expose the keys.
   ============================================================ */

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

/** Derive a 256-bit AES key from the JWT secret. */
async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'HKDF', false, [
    'deriveKey',
  ])
  return await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode('uas-default-key-store-v1'),
      info: new TextEncoder().encode('api-key-plaintext'),
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

/** Encrypt a plaintext key → "iv.ciphertext" (both base64url-ish, '.'-joined). */
export async function encryptKeyPlain(plain: string, secret: string): Promise<string> {
  const key = await deriveAesKey(secret)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain))
  )
  return `${toBase64(iv)}.${toBase64(cipher)}`
}

/** Decrypt "iv.ciphertext" → plaintext, or null on failure/wrong key. */
export async function decryptKeyPlain(packed: string, secret: string): Promise<string | null> {
  try {
    const [ivB64, cipherB64] = packed.split('.')
    if (!ivB64 || !cipherB64) return null
    const key = await deriveAesKey(secret)
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(ivB64) },
      key,
      fromBase64(cipherB64)
    )
    return new TextDecoder().decode(plain)
  } catch {
    return null
  }
}