/* ============================================================
   Database helpers (D1)
   ============================================================ */

export async function ensureAuthTables(db: D1Database) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS users (
      id            TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      role          TEXT NOT NULL DEFAULT 'user',
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS refresh_tokens (
      id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      user_id    TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    )
  `).run()

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS otp_codes (
      id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      email      TEXT NOT NULL COLLATE NOCASE,
      code_hash  TEXT NOT NULL DEFAULT '',
      attempts   INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      used       INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id          TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      user_id     TEXT,
      name        TEXT NOT NULL,
      key_hash    TEXT NOT NULL UNIQUE,
      permissions TEXT NOT NULL DEFAULT '[]',
      last_used   TEXT,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at  TEXT
    )
  `).run()

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS api_logs (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint   TEXT NOT NULL,
      method     TEXT NOT NULL,
      ip         TEXT NOT NULL,
      user_id    TEXT,
      api_key_id TEXT,
      status     INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()

  // Items table (existing)
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()

  // v3 migration: api_keys gains an owning user (safe to re-run - error ignored if present)
  try {
    await db.prepare(`ALTER TABLE api_keys ADD COLUMN user_id TEXT`).run()
  } catch {
    // column already exists on a v3 database
  }

  // v3.2 migration: per-user avatar URL (profile pictures live in B2, not D1)
  try {
    await db.prepare(`ALTER TABLE users ADD COLUMN avatar_url TEXT`).run()
  } catch {
    // column already exists on a v3.2 database
  }

  // v4.8.6 migration: account biodata (name, age, bio, …). Every field is
  // optional; the AI can use them to answer "what is my name" and friends
  // can see them. ALTER throws on an existing column → try/catch each.
  const biodataColumns = [
    `ALTER TABLE users ADD COLUMN display_name TEXT`,
    `ALTER TABLE users ADD COLUMN age INTEGER`,
    `ALTER TABLE users ADD COLUMN bio TEXT`,
    `ALTER TABLE users ADD COLUMN location TEXT`,
    `ALTER TABLE users ADD COLUMN occupation TEXT`,
    `ALTER TABLE users ADD COLUMN phone TEXT`,
    `ALTER TABLE users ADD COLUMN website TEXT`,
    `ALTER TABLE users ADD COLUMN birthday TEXT`,
    `ALTER TABLE users ADD COLUMN pronouns TEXT`,
  ]
  for (const ddl of biodataColumns) {
    try { await db.prepare(ddl).run() } catch { /* column already exists */ }
  }

  // v3.4 migrations: API keys gain a class (owner/standard) + an encrypted
  // plaintext column for the default key only (returned at login).
  try {
    await db.prepare(`ALTER TABLE api_keys ADD COLUMN key_class TEXT NOT NULL DEFAULT 'standard'`).run()
  } catch {
    // column already exists on a v3.4 database
  }
  try {
    await db.prepare(`ALTER TABLE api_keys ADD COLUMN key_cipher TEXT`).run()
  } catch {
    // column already exists on a v3.4 database
  }

  // v3.5 migrations: multi-app namespacing — app-scoped keys, items, events.
  // apps are owned by a user; NULL app_id means "personal / not app-scoped".
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS apps (
      id            TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      owner_user_id TEXT NOT NULL,
      name          TEXT NOT NULL,
      slug          TEXT NOT NULL,
      description   TEXT NOT NULL DEFAULT '',
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()
  await db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_apps_owner_slug ON apps(owner_user_id, slug)`).run()
  try {
    await db.prepare(`ALTER TABLE api_keys ADD COLUMN app_id TEXT`).run()
  } catch {
    // column already exists on a v3.5 database
  }
  try {
    await db.prepare(`ALTER TABLE items ADD COLUMN app_id TEXT`).run()
  } catch {
    // column already exists on a v3.5 database
  }
  try {
    await db.prepare(`ALTER TABLE events ADD COLUMN app_id TEXT`).run()
  } catch {
    // column already exists on a v3.5 database
  }

  // v3.6 migrations: persistent AI conversations + user memory (D1).
  // Conversations are per-user (optionally app-scoped) so a user keeps
  // chatting from any device; memories are distilled facts about the
  // user injected as context so the AI "remembers" everything.
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS ai_conversations (
      id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      user_id    TEXT NOT NULL,
      app_id     TEXT,
      title      TEXT NOT NULL DEFAULT 'New chat',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_ai_conv_user ON ai_conversations(user_id, updated_at)`).run()
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS ai_messages (
      id                TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      conversation_id   TEXT NOT NULL,
      user_id           TEXT NOT NULL,
      role              TEXT NOT NULL,
      content           TEXT NOT NULL,
      model             TEXT,
      prompt_tokens     INTEGER,
      completion_tokens INTEGER,
      created_at        TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_ai_msg_conv ON ai_messages(conversation_id, created_at)`).run()
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS ai_memories (
      id                      TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      user_id                 TEXT NOT NULL,
      content                 TEXT NOT NULL,
      source_conversation_id  TEXT,
      auto                    INTEGER NOT NULL DEFAULT 0,
      created_at              TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_ai_mem_user ON ai_memories(user_id)`).run()

  // v3.7 migrations: webhook outbox (subscriptions + retryable deliveries)
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS webhooks (
      id          TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      user_id     TEXT NOT NULL,
      url         TEXT NOT NULL,
      secret      TEXT NOT NULL,
      events      TEXT NOT NULL DEFAULT '[]',
      active      INTEGER NOT NULL DEFAULT 1,
      description TEXT NOT NULL DEFAULT '',
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_webhooks_user ON webhooks(user_id)`).run()
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id            TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      webhook_id    TEXT NOT NULL,
      event_type    TEXT NOT NULL,
      body          TEXT NOT NULL,
      signature     TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'pending',
      attempts      INTEGER NOT NULL DEFAULT 0,
      response_code INTEGER,
      last_error    TEXT,
      next_retry_at TEXT,
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_wh_del_due ON webhook_deliveries(status, next_retry_at)`).run()
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS sync_state (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()

  // v3.1 migrations: OTP codes move from plaintext to salted hashes + attempt counter
  try {
    await db.prepare(`ALTER TABLE otp_codes ADD COLUMN code_hash TEXT NOT NULL DEFAULT ''`).run()
  } catch {
    // column already exists on a v3.1 database
  }
  try {
    await db.prepare(`ALTER TABLE otp_codes ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`).run()
  } catch {
    // column already exists on a v3.1 database
  }
  // Drop the legacy plaintext column: it is NOT NULL with no default, which
  // breaks inserts once rows only carry code_hash. (Fresh DBs never create it.)
  try {
    await db.prepare(`ALTER TABLE otp_codes DROP COLUMN code`).run()
  } catch {
    // column already dropped (or never existed on a fresh v3.1 database)
  }

  // Rate limit counters (per-IP, per-minute window)
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS rate_limits (
      ip           TEXT NOT NULL,
      window_start INTEGER NOT NULL,
      count        INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (ip, window_start)
    )
  `).run()
  // Per-route hourly buckets (v4.3 register/forgot limits)
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS route_limits (
      route       TEXT NOT NULL,
      ip          TEXT NOT NULL,
      window_start INTEGER NOT NULL,
      count       INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (route, ip, window_start)
    )
  `).run()

  // Indexes
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_otp_codes_email ON otp_codes(email)`).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_otp_codes_expires ON otp_codes(expires_at)`).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash)`).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id)`).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_api_logs_created ON api_logs(created_at)`).run()

  // v3.3 event bus: append-only log streaming to SSE/sync clients
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS events (
      seq        INTEGER PRIMARY KEY AUTOINCREMENT,
      id         TEXT NOT NULL DEFAULT (lower(hex(randomblob(8)))),
      type       TEXT NOT NULL,
      user_id    TEXT,
      actor      TEXT NOT NULL DEFAULT 'user',
      payload    TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_events_user_seq ON events(user_id, seq)`).run()

  /* -- v4.1 migrations: password reset, sessions, token version, admins -- */
  // token_version: bumping it invalidates every access token minted before
  // the bump (password change / force-logout kills sessions instantly).
  try {
    await db.prepare(`ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0`).run()
  } catch {
    // column already exists on a v4.1 database
  }
  // OTP purpose: 'login' (the v3 flow) vs 'reset' (password reset) so a code
  // minted for one flow can never be replayed on the other.
  try {
    await db.prepare(`ALTER TABLE otp_codes ADD COLUMN purpose TEXT NOT NULL DEFAULT 'login'`).run()
  } catch {
    // column already exists on a v4.1 database
  }
  // Session label (who/where): shown in GET /auth/sessions so a user can
  // recognise their own devices.
  try {
    await db.prepare(`ALTER TABLE refresh_tokens ADD COLUMN label TEXT NOT NULL DEFAULT ''`).run()
  } catch {
    // column already exists on a v4.1 database
  }
  // Runtime admins: owner-minted grants stored in the DB, not env vars.
  //   role 'admin'    = full admin powers (everything except minting admins)
  //   role 'readonly' = partial access: read users + stats only, no writes,
  //                    no logs, no key/user mutation
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS admins (
      id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      email      TEXT NOT NULL UNIQUE COLLATE NOCASE,
      role       TEXT NOT NULL DEFAULT 'readonly',
      granted_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_admins_email ON admins(email)`).run()

  /* -- v4.2 migrations: account status + the admin audit trail -- */
  // Account status: active | suspended | banned. Non-active accounts are
  // refused at login; admins move accounts between states (and killing
  // sessions on every transition).
  try {
    await db.prepare(`ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'`).run()
  } catch {
    // column already exists on a v4.2 database
  }
  // Audit trail: every consequential admin action lands here (grants,
  // revocations, role changes, user management). Readable by full admins.
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS admin_audit (
      id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      actor_id   TEXT,
      actor_email TEXT,
      action     TEXT NOT NULL,
      target     TEXT,
      detail     TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit(created_at DESC)`).run()

  /* -- v4.3 migrations: login lockout, refresh-reuse detection, OTP resend cooldown -- */
  // Failed-login counters per email (the lockout IS the table row).
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS login_attempts (
      email      TEXT PRIMARY KEY,
      failures   INTEGER NOT NULL DEFAULT 0,
      locked_until TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()
  // A consumed refresh token stays recorded so replaying it can be detected
  // (and the whole session family nuked, the RTR standard).
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS used_refresh_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL,
      used_at    TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()
  // Per-route hourly buckets for the rare auth paths (register/forgot), so
  // account-creation and mail-sending cannot be farmed from one IP.
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS route_limits (
      route       TEXT NOT NULL,
      ip          TEXT NOT NULL,
      window_start INTEGER NOT NULL,
      count       INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (route, ip, window_start)
    )
  `).run()
}

/** Count one hit on a per-route hourly bucket; returns the new count. */
export async function hitRouteLimit(db: D1Database, route: string, ip: string, windowStart: number): Promise<number> {
  const row = await db.prepare(
    `INSERT INTO route_limits (route, ip, window_start, count) VALUES (?, ?, ?, 1)
     ON CONFLICT(route, ip, window_start) DO UPDATE SET count = count + 1
     RETURNING count`
  ).bind(route, ip, windowStart).first<{ count: number }>()
  return row?.count ?? 1
}

/** Standalone bootstrap for the events table (SSE self-heals on open). */
export async function ensureEventsTable(db: D1Database) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS events (
      seq        INTEGER PRIMARY KEY AUTOINCREMENT,
      id         TEXT NOT NULL DEFAULT (lower(hex(randomblob(8)))),
      type       TEXT NOT NULL,
      user_id    TEXT,
      actor      TEXT NOT NULL DEFAULT 'user',
      payload    TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_events_user_seq ON events(user_id, seq)`).run()
}

let bootstrapPromise: Promise<void> | null = null

/**
 * ensureAuthTables memoized per isolate. Every request previously ran ~13 D1
 * write statements before serving; now it's once per cold start. A failed
 * bootstrap resets the memo so the next request retries.
 */
export function ensureAuthTablesOnce(db: D1Database): Promise<void> {
  if (!bootstrapPromise) {
    bootstrapPromise = ensureAuthTables(db).catch((e) => {
      bootstrapPromise = null
      throw e
    })
  }
  return bootstrapPromise
}

/* -- Row types -- */

export type UserRow = { id: string; email: string; password_hash: string; role: string; token_version: number; status?: string }
export type RefreshTokenRow = { user_id: string; expires_at: string }
export type OtpRow = { id: string; expires_at: string; used: number; attempts: number }
export type ApiKeyRow = {
  id: string
  user_id: string | null
  name: string
  key_hash: string
  permissions: string | string[]
  expires_at: string | null
  /** v3.4: 'owner' (default key) or 'standard' (user-created) */
  key_class?: string | null
  /** v3.5: app scope (NULL = personal key) */
  app_id?: string | null
}

/* -- Users -- */

export async function getUserByEmail(db: D1Database, email: string): Promise<UserRow | null> {
  return await db.prepare(`SELECT id, email, password_hash, role, token_version, status FROM users WHERE email = ?`).bind(email).first<UserRow>()
}

export async function getUserById(db: D1Database, id: string): Promise<UserRow | null> {
  return await db.prepare(`SELECT id, email, password_hash, role, token_version FROM users WHERE id = ?`).bind(id).first<UserRow>()
}

/** Current token version for the JWT freshness check (cheap PK lookup). */
export async function getTokenVersion(db: D1Database, userId: string): Promise<number | null> {
  const row = await db.prepare(`SELECT token_version FROM users WHERE id = ?`).bind(userId).first<{ token_version: number }>()
  return row ? row.token_version : null
}

/** Invalidate every access token minted before this call (password change etc.). */
export async function bumpTokenVersion(db: D1Database, userId: string): Promise<number> {
  await db.prepare(`UPDATE users SET token_version = token_version + 1, updated_at = datetime('now') WHERE id = ?`).bind(userId).run()
  const row = await db.prepare(`SELECT token_version FROM users WHERE id = ?`).bind(userId).first<{ token_version: number }>()
  return row?.token_version ?? 1
}

export type UserProfileInput = {
  display_name?: string | null
  age?: number | null
  bio?: string | null
  location?: string | null
  occupation?: string | null
  phone?: string | null
  website?: string | null
  birthday?: string | null
  pronouns?: string | null
}

export async function createUser(db: D1Database, email: string, passwordHash: string, role = 'user', profile?: UserProfileInput): Promise<string> {
  // v4.8.6: optional biodata captured at signup (every field optional)
  const created = await db.prepare(
    `INSERT INTO users (email, password_hash, role, display_name, age, bio, location, occupation, phone, website, birthday, pronouns)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
  ).bind(
    email, passwordHash, role,
    profile?.display_name ?? null, profile?.age ?? null, profile?.bio ?? null,
    profile?.location ?? null, profile?.occupation ?? null, profile?.phone ?? null,
    profile?.website ?? null, profile?.birthday ?? null, profile?.pronouns ?? null
  ).first<{ id: string }>()
  return (created as { id: string }).id
}

export async function updateUserPassword(db: D1Database, userId: string, passwordHash: string) {
  await db.prepare(`UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?`).bind(passwordHash, userId).run()
}

/** Profile row for the signed-in user (avatar + join date). */
export async function getUserProfile(db: D1Database, userId: string): Promise<{ avatar_url: string | null; created_at: string | null } | null> {
  return await db.prepare(`SELECT avatar_url, created_at FROM users WHERE id = ?`).bind(userId).first<{ avatar_url: string | null; created_at: string | null }>()
}

/** Set or clear (null) the user's avatar URL. */
export async function setUserAvatar(db: D1Database, userId: string, url: string | null) {
  await db.prepare(`UPDATE users SET avatar_url = ?, updated_at = datetime('now') WHERE id = ?`).bind(url, userId).run()
}

/** v4.8.6: read the caller's biodata (nulls for unset fields). */
export async function getUserBiodata(db: D1Database, userId: string) {
  return await db.prepare(
    `SELECT display_name, age, bio, location, occupation, phone, website, birthday, pronouns
     FROM users WHERE id = ?`
  ).bind(userId).first<Record<string, string | number | null>>() ?? null
}

/** v4.8.6: merge the caller's biodata (only the fields present are written). */
export async function updateUserBiodata(db: D1Database, userId: string, patch: UserProfileInput) {
  const sets: string[] = []
  const binds: unknown[] = []
  const text = (v: unknown) => (v === null || v === undefined ? null : String(v).slice(0, 2000))
  const age = (v: unknown) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 && n <= 130 ? Math.floor(n) : null
  }
  const fields: Array<[keyof UserProfileInput, (v: unknown) => unknown]> = [
    ['display_name', (v) => text(v)?.slice(0, 120) ?? null],
    ['age', age],
    ['bio', text],
    ['location', (v) => text(v)?.slice(0, 200) ?? null],
    ['occupation', (v) => text(v)?.slice(0, 200) ?? null],
    ['phone', (v) => text(v)?.slice(0, 40) ?? null],
    ['website', (v) => text(v)?.slice(0, 300) ?? null],
    ['birthday', (v) => text(v)?.slice(0, 20) ?? null],
    ['pronouns', (v) => text(v)?.slice(0, 40) ?? null],
  ]
  for (const [key, coerce] of fields) {
    if (key in patch) {
      sets.push(`${key} = ?`)
      binds.push(coerce(patch[key]))
    }
  }
  if (sets.length === 0) return
  binds.push(userId)
  await db.prepare(`UPDATE users SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`).bind(...binds).run()
}

/* -- Refresh tokens / sessions -- */

export type SessionRow = { id: string; label: string; expires_at: string; created_at: string }

export async function storeRefreshToken(db: D1Database, userId: string, tokenHash: string, expiresAt: string, label = '') {
  await db.prepare(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at, label) VALUES (?, ?, ?, ?)`
  ).bind(userId, tokenHash, expiresAt, label).run()
}

/** This user's live sessions (one row per device/login), newest first. */
export async function listSessionRows(db: D1Database, userId: string): Promise<SessionRow[]> {
  const { results } = await db.prepare(
    `SELECT id, label, expires_at, created_at FROM refresh_tokens
     WHERE user_id = ? AND expires_at > datetime('now') ORDER BY created_at DESC`
  ).bind(userId).all<SessionRow>()
  return results ?? []
}

/** Revoke one session by row id. Returns false when it's not this user's. */
export async function deleteSessionRow(db: D1Database, sessionId: string, userId: string): Promise<boolean> {
  const res = await db.prepare(`DELETE FROM refresh_tokens WHERE id = ? AND user_id = ?`).bind(sessionId, userId).run()
  return (res.meta?.changes ?? 0) > 0
}

/** Does this refresh token hash belong to this session row? (marks "current") */
export async function sessionMatchesHash(db: D1Database, sessionId: string, userId: string, tokenHash: string): Promise<boolean> {
  const row = await db.prepare(
    `SELECT token_hash FROM refresh_tokens WHERE id = ? AND user_id = ?`
  ).bind(sessionId, userId).first<{ token_hash: string }>()
  return row?.token_hash === tokenHash
}

export async function getRefreshToken(db: D1Database, tokenHash: string): Promise<RefreshTokenRow | null> {
  return await db.prepare(`SELECT user_id, expires_at FROM refresh_tokens WHERE token_hash = ?`).bind(tokenHash).first<RefreshTokenRow>()
}

export async function deleteRefreshToken(db: D1Database, tokenHash: string) {
  await db.prepare(`DELETE FROM refresh_tokens WHERE token_hash = ?`).bind(tokenHash).run()
}

export async function deleteAllUserRefreshTokens(db: D1Database, userId: string) {
  await db.prepare(`DELETE FROM refresh_tokens WHERE user_id = ?`).bind(userId).run()
}

/* -- OTP codes (purpose 'login' | 'reset') -- */

export async function storeOTP(db: D1Database, email: string, codeHash: string, expiresAt: string, purpose = 'login') {
  await db.prepare(`UPDATE otp_codes SET used = 1 WHERE email = ? AND used = 0`).bind(email).run()
  await db.prepare(
    `INSERT INTO otp_codes (email, code_hash, expires_at, purpose) VALUES (?, ?, ?, ?)`
  ).bind(email, codeHash, expiresAt, purpose).run()
}

export async function verifyOTP(db: D1Database, email: string, codeHash: string, purpose = 'login'): Promise<OtpRow | null> {
  return await db.prepare(
    `SELECT id, expires_at, used, attempts FROM otp_codes
     WHERE email = ? AND code_hash = ? AND used = 0 AND purpose = ? ORDER BY created_at DESC LIMIT 1`
  ).bind(email, codeHash, purpose).first<OtpRow>()
}

/** Count a failed verify attempt; after OTP_MAX_ATTEMPTS the code is dead. */
export async function bumpOtpAttempts(db: D1Database, email: string) {
  await db.prepare(
    `UPDATE otp_codes SET attempts = attempts + 1
     WHERE email = ? AND used = 0 AND id = (
       SELECT id FROM otp_codes WHERE email = ? AND used = 0 ORDER BY created_at DESC LIMIT 1
     )`
  ).bind(email, email).run()
  await db.prepare(
    `UPDATE otp_codes SET used = 1 WHERE email = ? AND used = 0 AND attempts >= 5`
  ).bind(email).run()
}

export async function markOTPUsed(db: D1Database, otpId: string) {
  await db.prepare(`UPDATE otp_codes SET used = 1 WHERE id = ?`).bind(otpId).run()
}

/* -- API keys -- */

export async function createApiKeyRow(
  db: D1Database,
  userId: string,
  name: string,
  keyHash: string,
  permissions: string[],
  expiresAt?: string | null,
  appId?: string | null
) {
  const res = await db.prepare(
    `INSERT INTO api_keys (user_id, name, key_hash, permissions, expires_at, app_id) VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(userId, name, keyHash, JSON.stringify(permissions), expiresAt ?? null, appId ?? null).run()
  return res.meta?.last_row_id
}

export async function listApiKeyRows(db: D1Database, userId: string) {
  const { results } = await db.prepare(
    `SELECT k.id, k.name, k.permissions, k.last_used, k.created_at, k.expires_at, k.key_class,
            k.app_id, a.name AS app_name, a.slug AS app_slug
     FROM api_keys k LEFT JOIN apps a ON a.id = k.app_id
     WHERE k.user_id = ? ORDER BY k.created_at DESC`
  ).bind(userId).all()
  return results ?? []
}

/** v3.4: insert with class + optional ciphertext (default key only). */
export async function createApiKeyRowWithClass(
  db: D1Database,
  userId: string,
  name: string,
  keyHash: string,
  permissions: string[],
  keyClass: 'owner' | 'standard',
  keyCipher?: string | null
) {
  await db
    .prepare(
      `INSERT INTO api_keys (user_id, name, key_hash, permissions, key_class, key_cipher)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(userId, name, keyHash, JSON.stringify(permissions), keyClass, keyCipher ?? null)
    .run()
}

/** The account's owner-class default key (row only). */
export async function getDefaultKeyRow(db: D1Database, userId: string) {
  return await db
    .prepare(
      `SELECT id, name, key_cipher FROM api_keys WHERE user_id = ? AND key_class = 'owner' ORDER BY created_at DESC LIMIT 1`
    )
    .bind(userId)
    .first<{ id: string; name: string; key_cipher: string | null }>()
}

/** Hard delete by id (rotation / cleanup — not the ownership-scoped user path). */
export async function deleteApiKeyRow(db: D1Database, keyId: string, userId: string) {
  await db.prepare(`DELETE FROM api_keys WHERE id = ? AND user_id = ?`).bind(keyId, userId).run()
}

export async function getApiKeyByHash(db: D1Database, keyHash: string): Promise<ApiKeyRow | null> {
  return await db.prepare(`SELECT id, user_id, name, key_hash, permissions, expires_at, key_class, app_id FROM api_keys WHERE key_hash = ?`).bind(keyHash).first<ApiKeyRow>()
}

export async function updateApiKeyLastUsed(db: D1Database, keyId: string) {
  await db.prepare(`UPDATE api_keys SET last_used = datetime('now') WHERE id = ?`).bind(keyId).run()
}

export async function revokeApiKeyRow(db: D1Database, keyId: string, userId: string) {
  // exact match first; a truncation (the console shows the first 8 chars)
  // still resolves via a unique prefix, so "revoke key 4a99e0d5" works
  const exact = await db.prepare(`DELETE FROM api_keys WHERE id = ? AND user_id = ?`).bind(keyId, userId).run()
  if (exact.meta?.changes) return exact.meta.changes as number
  if (keyId.length >= 6) {
    const hit = await db.prepare(`SELECT id FROM api_keys WHERE user_id = ? AND id LIKE ? LIMIT 2`).bind(userId, `${keyId}%`).all()
    const ids: string[] = (hit.results ?? []).map((r: any) => String(r.id))
    if (ids.length === 1) {
      const byPrefix = await db.prepare(`DELETE FROM api_keys WHERE id = ? AND user_id = ?`).bind(ids[0], userId).run()
      return (byPrefix.meta?.changes as number) ?? 0
    }
  }
  return 0
}

/* -- Apps (v3.5 multi-app namespacing) -- */

export type AppRow = {
  id: string
  owner_user_id: string
  name: string
  slug: string
  description: string
  created_at: string
}

/** URL-safe slug from an app name: "SmartClip Vault" → "smartclip-vault". */
export function slugifyAppName(name: string): string {
  const s = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)
  return s || 'app'
}

/**
 * Create an app for this user. Slug collisions (same owner) get a numeric
 * suffix (-2, -3, …) so the unique index never blocks a legitimate create.
 */
export async function createAppRow(db: D1Database, userId: string, name: string, description = ''): Promise<AppRow> {
  const base = slugifyAppName(name)
  let slug = base
  for (let i = 2; i < 50; i++) {
    const taken = await db.prepare(`SELECT id FROM apps WHERE owner_user_id = ? AND slug = ?`).bind(userId, slug).first()
    if (!taken) break
    slug = `${base}-${i}`
  }
  const row = await db.prepare(
    `INSERT INTO apps (owner_user_id, name, slug, description) VALUES (?, ?, ?, ?) RETURNING id, owner_user_id, name, slug, description, created_at`
  ).bind(userId, name, slug, description).first<AppRow>()
  return row as AppRow
}

export async function listAppRows(db: D1Database, userId: string): Promise<AppRow[]> {
  const { results } = await db.prepare(
    `SELECT id, owner_user_id, name, slug, description, created_at FROM apps WHERE owner_user_id = ? ORDER BY created_at DESC`
  ).bind(userId).all<AppRow>()
  return results ?? []
}

/** App detail + counters (keys/items), ownership-scoped. */
export async function getAppDetail(db: D1Database, appId: string, userId: string) {
  const app = await db.prepare(
    `SELECT id, owner_user_id, name, slug, description, created_at FROM apps WHERE id = ? AND owner_user_id = ?`
  ).bind(appId, userId).first<AppRow>()
  if (!app) return null
  const keys = await db.prepare(
    `SELECT COUNT(*) AS n FROM api_keys WHERE app_id = ? AND user_id = ?`
  ).bind(appId, userId).first<{ n: number }>()
  const items = await db.prepare(
    `SELECT COUNT(*) AS n FROM items WHERE app_id = ?`
  ).bind(appId).first<{ n: number }>()
  return { ...app, key_count: keys?.n ?? 0, item_count: items?.n ?? 0 }
}

/** Ownership-scoped existence check (used by every app route). */
export async function getAppRow(db: D1Database, appId: string, userId: string): Promise<AppRow | null> {
  return await db.prepare(
    `SELECT id, owner_user_id, name, slug, description, created_at FROM apps WHERE id = ? AND owner_user_id = ?`
  ).bind(appId, userId).first<AppRow>()
}

/**
 * Delete an app. Its keys survive (un-scoped to personal) — deleting an app
 * must never break a live key silently. Event history is kept (audit trail).
 */
export async function deleteAppRow(db: D1Database, appId: string, userId: string): Promise<boolean> {
  const app = await getAppRow(db, appId, userId)
  if (!app) return false
  await db.prepare(`UPDATE api_keys SET app_id = NULL WHERE app_id = ? AND user_id = ?`).bind(appId, userId).run()
  await db.prepare(`DELETE FROM apps WHERE id = ? AND owner_user_id = ?`).bind(appId, userId).run()
  return true
}

/* -- Items (v3.5: optional app scope) -- */

export async function createItemRow(db: D1Database, name: string, appId: string | null = null) {
  const result = await db.prepare(`INSERT INTO items (name, app_id) VALUES (?, ?)`).bind(name, appId).run()
  return result.meta?.last_row_id
}

export async function listItemRows(db: D1Database, appId?: string | null) {
  const q = appId
    ? `SELECT * FROM items WHERE app_id = ? ORDER BY id DESC`
    : `SELECT * FROM items ORDER BY id DESC`
  const { results } = appId ? await db.prepare(q).bind(appId).all() : await db.prepare(q).all()
  return results ?? []
}

/**
 * v4.6: cursor-paginated items. Stable cursor = the last item id seen
 * (`before_id`), so pages never shift while clients scroll.
 */
export async function listItemRowsPage(db: D1Database, appId: string | null, beforeId: number, limit: number) {
  if (appId) {
    const { results } = await db.prepare(
      `SELECT * FROM items WHERE app_id = ? AND id < ? ORDER BY id DESC LIMIT ?`
    ).bind(appId, beforeId || Number.MAX_SAFE_INTEGER, limit).all()
    return results ?? []
  }
  const { results } = await db.prepare(
    `SELECT * FROM items WHERE id < ? ORDER BY id DESC LIMIT ?`
  ).bind(beforeId || Number.MAX_SAFE_INTEGER, limit).all()
  return results ?? []
}

/* -- AI conversations & memory (v3.6) -- */

export type ConversationRow = {
  id: string
  user_id: string
  app_id: string | null
  title: string
  created_at: string
  updated_at: string
  message_count?: number
  last_message?: string | null
}

export async function createConversationRow(
  db: D1Database,
  userId: string,
  title = 'New chat',
  appId: string | null = null
): Promise<ConversationRow> {
  const row = await db.prepare(
    `INSERT INTO ai_conversations (user_id, title, app_id) VALUES (?, ?, ?)
     RETURNING id, user_id, app_id, title, created_at, updated_at`
  ).bind(userId, title, appId).first<ConversationRow>()
  return row as ConversationRow
}

/** Conversations for this user (ownership-scoped), newest activity first. */
export async function listConversationRows(db: D1Database, userId: string): Promise<ConversationRow[]> {
  const { results } = await db.prepare(
    `SELECT c.id, c.user_id, c.app_id, c.title, c.created_at, c.updated_at,
            (SELECT COUNT(*) FROM ai_messages m WHERE m.conversation_id = c.id) AS message_count,
            (SELECT m.content FROM ai_messages m WHERE m.conversation_id = c.id
              ORDER BY m.created_at DESC LIMIT 1) AS last_message
     FROM ai_conversations c
     WHERE c.user_id = ?
     ORDER BY c.updated_at DESC`
  ).bind(userId).all<ConversationRow>()
  return results ?? []
}

/** Ownership-scoped conversation fetch. */
export async function getConversationRow(db: D1Database, convId: string, userId: string): Promise<ConversationRow | null> {
  return await db.prepare(
    `SELECT id, user_id, app_id, title, created_at, updated_at FROM ai_conversations WHERE id = ? AND user_id = ?`
  ).bind(convId, userId).first<ConversationRow>()
}

export async function renameConversationRow(db: D1Database, convId: string, userId: string, title: string) {
  await db.prepare(
    `UPDATE ai_conversations SET title = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?`
  ).bind(title, convId, userId).run()
}

/** Delete a conversation and its messages (owner-only). */
export async function deleteConversationRow(db: D1Database, convId: string, userId: string): Promise<boolean> {
  const conv = await getConversationRow(db, convId, userId)
  if (!conv) return false
  await db.prepare(`DELETE FROM ai_messages WHERE conversation_id = ? AND user_id = ?`).bind(convId, userId).run()
  await db.prepare(`DELETE FROM ai_conversations WHERE id = ? AND user_id = ?`).bind(convId, userId).run()
  return true
}

/** Most recent messages in a conversation (returned oldest-first for the model). */
export async function listMessageRows(db: D1Database, convId: string, userId: string, limit = 50): Promise<AiMessageRow[]> {
  const { results } = await db.prepare(
    `SELECT id, conversation_id, user_id, role, content, model, prompt_tokens, completion_tokens, created_at
     FROM ai_messages WHERE conversation_id = ? AND user_id = ?
     ORDER BY created_at DESC LIMIT ?`
  ).bind(convId, userId, limit).all<AiMessageRow>()
  return (results ?? []).reverse() // oldest first
}

export type AiMessageRow = {
  id: string
  conversation_id: string
  user_id: string
  role: string
  content: string
  model: string | null
  prompt_tokens: number | null
  completion_tokens: number | null
  created_at: string
}

/** Persist one turn and return its row (id, role, content, created_at).
    The conversation's updated_at rides along so lists sort by activity. */
export async function insertMessageRow(
  db: D1Database,
  convId: string,
  userId: string,
  role: 'user' | 'assistant' | 'system',
  content: string,
  model?: string | null,
  tokens?: { prompt_tokens?: number; completion_tokens?: number } | null
): Promise<AiMessageRow | null> {
  const row = await db.prepare(
    `INSERT INTO ai_messages (conversation_id, user_id, role, content, model, prompt_tokens, completion_tokens)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id, conversation_id, user_id, role, content, model, created_at`
  ).bind(convId, userId, role, content, model ?? null, tokens?.prompt_tokens ?? null, tokens?.completion_tokens ?? null).first<AiMessageRow>()
  await db.prepare(`UPDATE ai_conversations SET updated_at = datetime('now') WHERE id = ? AND user_id = ?`).bind(convId, userId).run()
  return row ?? null
}

export type MemoryRow = {
  id: string
  user_id: string
  content: string
  source_conversation_id: string | null
  auto: number
  created_at: string
}

export const MAX_MEMORIES_PER_USER = 200

/** Facts about this user, newest first (injected into chat context). */
export async function listMemoryRows(db: D1Database, userId: string, limit = MAX_MEMORIES_PER_USER): Promise<MemoryRow[]> {
  const { results } = await db.prepare(
    `SELECT id, user_id, content, source_conversation_id, auto, created_at
     FROM ai_memories WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`
  ).bind(userId, limit).all<MemoryRow>()
  return results ?? []
}

export async function insertMemoryRow(
  db: D1Database,
  userId: string,
  content: string,
  convId: string | null = null,
  auto = false
): Promise<MemoryRow | null> {
  const text = String(content).trim()
  if (!text || text.length > 500) return null
  // No exact duplicates
  const dup = await db.prepare(`SELECT id FROM ai_memories WHERE user_id = ? AND content = ?`).bind(userId, text).first()
  if (dup) return null
  const row = await db.prepare(
    `INSERT INTO ai_memories (user_id, content, source_conversation_id, auto) VALUES (?, ?, ?, ?)
     RETURNING id, user_id, content, source_conversation_id, auto, created_at`
  ).bind(userId, text, convId, auto ? 1 : 0).first<MemoryRow>()
  // Cap: trim oldest beyond MAX_MEMORIES_PER_USER so the table (and every
  // chat's context) stays bounded.
  await db.prepare(
    `DELETE FROM ai_memories WHERE id IN (
       SELECT id FROM ai_memories WHERE user_id = ? ORDER BY created_at DESC LIMIT -1 OFFSET ?
     )`
  ).bind(userId, MAX_MEMORIES_PER_USER).run()
  return row ?? null
}

export async function deleteMemoryRow(db: D1Database, memId: string, userId: string): Promise<boolean> {
  const res = await db.prepare(`DELETE FROM ai_memories WHERE id = ? AND user_id = ?`).bind(memId, userId).run()
  return (res.meta?.changes ?? 0) > 0
}

/* -- Webhooks (v3.7) -- */

export type WebhookRow = {
  id: string
  user_id: string
  url: string
  secret: string
  events: string
  active: number
  description: string
  created_at: string
}

/** Secrets never fall out of the list endpoint — routes mask them. */
export async function listWebhookRows(db: D1Database, userId: string): Promise<WebhookRow[]> {
  const { results } = await db.prepare(
    `SELECT id, user_id, url, secret, events, active, description, created_at FROM webhooks WHERE user_id = ? ORDER BY created_at DESC`
  ).bind(userId).all<WebhookRow>()
  return results ?? []
}

/** Includes the real secret (registration response + signing only). */
export async function getWebhookRow(db: D1Database, id: string, userId: string): Promise<WebhookRow | null> {
  return await db.prepare(
    `SELECT id, user_id, url, secret, events, active, description, created_at FROM webhooks WHERE id = ? AND user_id = ?`
  ).bind(id, userId).first<WebhookRow>()
}

export async function createWebhookRow(
  db: D1Database, userId: string, url: string, secret: string, events: string[], description = ''
): Promise<WebhookRow> {
  const row = await db.prepare(
    `INSERT INTO webhooks (user_id, url, secret, events, description) VALUES (?, ?, ?, ?, ?)
     RETURNING id, user_id, url, secret, events, active, description, created_at`
  ).bind(userId, url, secret, JSON.stringify(events), description).first<WebhookRow>()
  return row as WebhookRow
}

export async function updateWebhookRow(
  db: D1Database, id: string, userId: string,
  patch: { url?: string; events?: string[]; active?: boolean; description?: string }
) {
  const sets: string[] = []
  const values: unknown[] = []
  if (patch.url !== undefined) { sets.push('url = ?'); values.push(patch.url) }
  if (patch.events !== undefined) { sets.push('events = ?'); values.push(JSON.stringify(patch.events)) }
  if (patch.active !== undefined) { sets.push('active = ?'); values.push(patch.active ? 1 : 0) }
  if (patch.description !== undefined) { sets.push('description = ?'); values.push(patch.description) }
  if (!sets.length) return
  values.push(id, userId)
  await db.prepare(`UPDATE webhooks SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`).bind(...(values as [string])).run()
}

/** Delete a webhook and its pending deliveries (delivered history is kept). */
export async function deleteWebhookRow(db: D1Database, id: string, userId: string): Promise<boolean> {
  const row = await getWebhookRow(db, id, userId)
  if (!row) return false
  await db.prepare(`DELETE FROM webhook_deliveries WHERE webhook_id = ? AND status IN ('pending', 'failed')`).bind(id).run()
  await db.prepare(`DELETE FROM webhooks WHERE id = ? AND user_id = ?`).bind(id, userId).run()
  return true
}

export type WebhookDeliveryRow = {
  id: string
  webhook_id: string
  event_type: string
  body: string
  signature: string
  status: string
  attempts: number
  response_code: number | null
  last_error: string | null
  next_retry_at: string | null
  created_at: string
  updated_at: string
}

export async function listDeliveryRows(db: D1Database, webhookId: string, limit = 50): Promise<WebhookDeliveryRow[]> {
  const { results } = await db.prepare(
    `SELECT id, webhook_id, event_type, body, signature, status, attempts, response_code, last_error, next_retry_at, created_at, updated_at
     FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC LIMIT ?`
  ).bind(webhookId, limit).all<WebhookDeliveryRow>()
  return results ?? []
}

/** All active subscriptions of this user (used by the cron scan). */
export async function webhooksForUser(db: D1Database, userId: string): Promise<WebhookRow[]> {
  const { results } = await db.prepare(
    `SELECT id, user_id, url, secret, events, active, description, created_at
     FROM webhooks WHERE user_id = ? AND active = 1`
  ).bind(userId).all<WebhookRow>()
  return results ?? []
}

/* -- Test inbox (v3.8) — the built-in signed receiver -- */

export type InboxRow = {
  id: string
  webhook_id: string | null
  event_type: string
  body: string
  signature: string | null
  verified: number
  receive_note: string | null
  created_at: string
}

/** Create the inbox table (called once per isolate like the other bootstraps). */
export async function createInboxTable(db: D1Database) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS webhook_inbox (
      id           TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      webhook_id   TEXT,
      event_type   TEXT NOT NULL,
      body         TEXT NOT NULL,
      signature    TEXT,
      verified     INTEGER NOT NULL DEFAULT 0,
      receive_note TEXT,
      created_at   TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_wh_inbox_user ON webhook_inbox(webhook_id, created_at)`).run()
}

/** Ownership-scoped inbox fetch (joins through the webhook owner). */
export async function webhookByIdAny(db: D1Database, id: string): Promise<WebhookRow | null> {
  return await db.prepare(
    `SELECT id, user_id, url, secret, events, active, description, created_at FROM webhooks WHERE id = ?`
  ).bind(id).first<WebhookRow>()
}

export async function insertInboxRow(
  db: D1Database,
  webhookId: string | null,
  eventType: string,
  body: string,
  signature: string | null,
  verified: boolean,
  note: string | null,
) {
  await db.prepare(
    `INSERT INTO webhook_inbox (webhook_id, event_type, body, signature, verified, receive_note)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(webhookId, eventType, body, signature, verified ? 1 : 0, note).run()
}

/** Recent inbox rows for this user's webhooks (ownership-scoped through the join). */
export async function listInboxRows(db: D1Database, userId: string, limit = 30) {
  const { results } = await db.prepare(
    `SELECT i.id, i.webhook_id, i.event_type, i.body, i.signature, i.verified, i.receive_note, i.created_at
     FROM webhook_inbox i
     JOIN webhooks w ON w.id = i.webhook_id
     WHERE w.user_id = ?
     ORDER BY i.created_at DESC LIMIT ?`
  ).bind(userId, limit).all<InboxRow>()
  return results ?? []
}

export async function clearInboxRows(db: D1Database, userId: string): Promise<number> {
  const res = await db.prepare(
    `DELETE FROM webhook_inbox WHERE webhook_id IN (SELECT id FROM webhooks WHERE user_id = ?)`
  ).bind(userId).run()
  return res.meta?.changes ?? 0
}

/** Newest-first page of the raw event log after a seq (cron scan; no audience filter). */
export async function listEventRowsSince(db: D1Database, since: number, limit: number) {
  const { results } = await db.prepare(
    `SELECT seq, id, type, user_id, actor, payload, created_at
     FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?`
  ).bind(since, limit).all<{ seq: number; id: string; type: string; user_id: string | null; actor: string; payload: string; created_at: string }>()
  return results ?? []
}

export async function enqueueDeliveryRow(
  db: D1Database, webhookId: string, type: string, body: string, signature: string, retryAt: string
) {
  await db.prepare(
    `INSERT INTO webhook_deliveries (webhook_id, event_type, body, signature, next_retry_at) VALUES (?, ?, ?, ?, ?)`
  ).bind(webhookId, type, body, signature, retryAt).run()
}

/** Deliveries due for (re)delivery. Dead-lettered rows (attempts >= max) are excluded.
 *  Joins the webhook url/secret — the delivery job POSTs them, routes never see them. */
export async function dueDeliveryRows(db: D1Database, nowIso: string, limit: number) {
  const { results } = await db.prepare(
    `SELECT d.id, d.webhook_id, d.event_type, d.body, d.signature, d.status, d.attempts, d.response_code, d.last_error, d.next_retry_at, d.created_at, d.updated_at, w.url, w.secret
     FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id
     WHERE d.status = 'pending' AND d.next_retry_at <= ? AND d.attempts < ?
     ORDER BY d.created_at ASC LIMIT ?`
  ).bind(nowIso, MAX_DELIVERY_ATTEMPTS, limit).all<(WebhookDeliveryRow & { url: string; secret: string })>()
  return results ?? []
}

export const MAX_DELIVERY_ATTEMPTS = 8

export async function markDeliveryResult(
  db: D1Database,
  id: string,
  ok: boolean,
  opts: { responseCode?: number | null; error?: string | null; attempts: number }
) {
  const backoffSeconds = Math.min(60 * Math.pow(2, opts.attempts), 3600) // 2m, 4m, … cap 1h
  const nextRetry = new Date(Date.now() + backoffSeconds * 1000).toISOString()
  if (ok) {
    await db.prepare(
      `UPDATE webhook_deliveries SET status = 'delivered', response_code = ?, last_error = NULL, attempts = attempts + 1, updated_at = datetime('now') WHERE id = ?`
    ).bind(opts.responseCode ?? null, id).run()
  } else {
    await db.prepare(
      `UPDATE webhook_deliveries
       SET status = CASE WHEN attempts + 1 >= ? THEN 'dead' ELSE 'pending' END,
           attempts = attempts + 1,
           response_code = ?,
           last_error = ?,
           next_retry_at = ?,
           updated_at = datetime('now')
       WHERE id = ?`
    ).bind(MAX_DELIVERY_ATTEMPTS, opts.responseCode ?? null, (opts.error ?? 'unknown error').slice(0, 500), nextRetry, id).run()
  }
}

/* -- sync_state watermark (v3.7 webhook outbox) -- */
export async function getSyncState(db: D1Database, key: string, fallback = ''): Promise<string> {
  const row = await db.prepare(`SELECT value FROM sync_state WHERE key = ?`).bind(key).first<{ value: string }>()
  return row?.value ?? fallback
}

export async function setSyncState(db: D1Database, key: string, value: string) {
  await db.prepare(
    `INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
  ).bind(key, value).run()
}

/* -- Runtime admins (v4.1) — owner-minted grants -- */

export type AdminRow = {
  id: string
  email: string
  role: string
  granted_by: string
  created_at: string
}

/** Every owner-minted admin grant (role 'admin' = full, 'readonly' = partial). */
export async function listAdminRows(db: D1Database): Promise<AdminRow[]> {
  const { results } = await db.prepare(
    `SELECT id, email, role, granted_by, created_at FROM admins ORDER BY created_at DESC`
  ).all<AdminRow>()
  return results ?? []
}

export async function getAdminByEmail(db: D1Database, email: string): Promise<AdminRow | null> {
  return await db.prepare(
    `SELECT id, email, role, granted_by, created_at FROM admins WHERE email = ?`
  ).bind(email).first<AdminRow>()
}

/**
 * Grant (or upgrade) an admin. Upsert by email so re-granting an existing
 * admin changes their role instead of failing on the unique index.
 */
export async function upsertAdminRow(db: D1Database, email: string, role: 'admin' | 'readonly', grantedBy: string): Promise<AdminRow> {
  const row = await db.prepare(
    `INSERT INTO admins (email, role, granted_by) VALUES (?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by
     RETURNING id, email, role, granted_by, created_at`
  ).bind(email, role, grantedBy).first<AdminRow>()
  return row as AdminRow
}

/** Revoke a grant by row id. Returns false when the id is unknown. */
export async function deleteAdminRow(db: D1Database, adminId: string): Promise<boolean> {
  const res = await db.prepare(`DELETE FROM admins WHERE id = ?`).bind(adminId).run()
  return (res.meta?.changes ?? 0) > 0
}

/** Drop every grant for an email (used when an account self-deletes). */
export async function deleteAdminsByEmail(db: D1Database, email: string): Promise<number> {
  const res = await db.prepare(`DELETE FROM admins WHERE email = ?`).bind(email).run()
  return res.meta?.changes ?? 0
}

/* -- Self-serve account deletion (v4.1) -- */

/**
 * Erase a user and everything that references them. Order matters: children
 * first, the user row last. Returns the rows removed per table.
 */
export async function deleteUserCascade(db: D1Database, userId: string, email: string) {
  const counts: Record<string, number> = {}
  const del = async (table: string, sql: string, ...binds: unknown[]) => {
    try {
      const res = await db.prepare(sql).bind(...(binds as [string])).run()
      counts[table] = res.meta?.changes ?? 0
    } catch {
      counts[table] = 0 // a missing table/column must never block deletion
    }
  }
  await del('webhook_deliveries', `DELETE FROM webhook_deliveries WHERE webhook_id IN (SELECT id FROM webhooks WHERE user_id = ?)`, userId)
  await del('webhooks', `DELETE FROM webhooks WHERE user_id = ?`, userId)
  await del('ai_messages', `DELETE FROM ai_messages WHERE user_id = ?`, userId)
  await del('ai_conversations', `DELETE FROM ai_conversations WHERE user_id = ?`, userId)
  await del('ai_memories', `DELETE FROM ai_memories WHERE user_id = ?`, userId)
  await del('events', `DELETE FROM events WHERE user_id = ?`, userId)
  await del('refresh_tokens', `DELETE FROM refresh_tokens WHERE user_id = ?`, userId)
  await del('otp_codes', `DELETE FROM otp_codes WHERE email = ?`, email)
  await del('admins', `DELETE FROM admins WHERE email = ?`, email)
  // Apps un-scope their keys first (a delete must never break a live key),
  // then the keys and the apps themselves go.
  await del('api_keys_unscope', `UPDATE api_keys SET app_id = NULL WHERE user_id = ?`, userId)
  await del('api_keys', `DELETE FROM api_keys WHERE user_id = ?`, userId)
  await del('apps', `DELETE FROM apps WHERE owner_user_id = ?`, userId)
  await del('users', `DELETE FROM users WHERE id = ?`, userId)
  return counts
}

/* -- Account status transitions (v4.2) -- */

/**
 * Move an account between active/suspended/banned. Returns the new status,
 * or null when the account doesn't exist. Callers pair this with a session
 * kill (refresh tokens + pv bump) so a state change takes effect at once.
 */
export async function setUserStatus(
  db: D1Database,
  userId: string,
  status: 'active' | 'suspended' | 'banned'
): Promise<string | null> {
  const row = await db.prepare(`SELECT id FROM users WHERE id = ?`).bind(userId).first<{ id: string }>()
  if (!row) return null
  await db.prepare(`UPDATE users SET status = ?, updated_at = datetime('now') WHERE id = ?`).bind(status, userId).run()
  return status
}

/* -- Admin audit trail (v4.2) -- */

export type AuditRow = {
  id: string
  actor_id: string | null
  actor_email: string | null
  action: string
  target: string | null
  detail: string
  created_at: string
}

/** Append one audit entry (best-effort: never breaks the action it records). */
export async function writeAudit(
  db: D1Database,
  entry: { actorId?: string | null; actorEmail?: string | null; action: string; target?: string | null; detail?: Record<string, unknown> }
): Promise<void> {
  try {
    await db.prepare(
      `INSERT INTO admin_audit (actor_id, actor_email, action, target, detail) VALUES (?, ?, ?, ?, ?)`
    ).bind(
      entry.actorId ?? null,
      entry.actorEmail ?? null,
      entry.action,
      entry.target ?? null,
      JSON.stringify(entry.detail ?? {}),
    ).run()
  } catch {
    // auditing must never take down the action it records
  }
}

/** Newest-first audit entries, capped. */
export async function listAuditRows(db: D1Database, limit = 100): Promise<AuditRow[]> {
  const { results } = await db.prepare(
    `SELECT id, actor_id, actor_email, action, target, detail, created_at
     FROM admin_audit ORDER BY created_at DESC, rowid DESC LIMIT ?`
  ).bind(Math.min(Math.max(limit, 1), 500)).all<AuditRow>()
  return results ?? []
}

/* -- Login lockout (v4.3; env-configurable since v4.3.1) -- */

/** Defaults when the vars are absent: 5 failures locks the email for 15 minutes. */
export const LOGIN_DEFAULT_MAX_ATTEMPTS = 5
export const LOGIN_DEFAULT_LOCK_SECONDS = 900

export interface LockoutPolicy {
  /** ENABLE_LOGIN_RATE_LIMIT — 'false'/'0'/'off'/'no' turns the whole feature off */
  enabled: boolean
  /** MAX_LOGIN_ATTEMPTS — failures before the lock (default 5) */
  maxAttempts: number
  /** LOGIN_LOCKOUT_DURATION_SECONDS — lock length (default 900 = 15 min) */
  lockSeconds: number
}

/** Read the lockout policy from the worker env, with safe fallbacks. */
export function loginLockoutPolicy(env: {
  ENABLE_LOGIN_RATE_LIMIT?: string
  MAX_LOGIN_ATTEMPTS?: string
  LOGIN_LOCKOUT_DURATION_SECONDS?: string
}): LockoutPolicy {
  const off = ['false', '0', 'off', 'no', 'disabled'].includes(
    (env.ENABLE_LOGIN_RATE_LIMIT ?? '').trim().toLowerCase()
  )
  const max = Number(env.MAX_LOGIN_ATTEMPTS)
  const sec = Number(env.LOGIN_LOCKOUT_DURATION_SECONDS)
  return {
    enabled: !off,
    maxAttempts: Number.isFinite(max) && max >= 1 ? Math.floor(max) : LOGIN_DEFAULT_MAX_ATTEMPTS,
    lockSeconds: Number.isFinite(sec) && sec >= 1 ? Math.floor(sec) : LOGIN_DEFAULT_LOCK_SECONDS,
  }
}

/** Parse either an ISO timestamp (…Z) or a SQLite datetime('now') string. */
function parseTs(s: string): number {
  const t = s.replace(' ', 'T')
  return new Date(t.endsWith('Z') ? t : t + 'Z').getTime()
}

/** "14m 59s" (or "45s") — the exact remaining time, as the user asked for. */
export function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds))
  if (s < 60) return `${s}s`
  return `${Math.floor(s / 60)}m ${s % 60}s`
}

/**
 * Seconds left on an ACTIVE lock, computed from the original locked_until
 * timestamp — never extended by later attempts. 0 when not locked.
 */
export async function lockRemainingSeconds(db: D1Database, email: string): Promise<number> {
  const row = await db.prepare(`SELECT locked_until FROM login_attempts WHERE email = ?`).bind(email).first<{ locked_until: string | null }>()
  if (!row?.locked_until) return 0
  const until = parseTs(row.locked_until)
  if (!Number.isFinite(until)) return 0
  return Math.max(0, Math.ceil((until - Date.now()) / 1000))
}

/** Is this email locked out right now? */
export async function isLoginLocked(db: D1Database, email: string): Promise<boolean> {
  return (await lockRemainingSeconds(db, email)) > 0
}

/**
 * Record a failed login; locks the email after `policy.maxAttempts`
 * failures. Two rules this guarantees:
 *
 * - A lock is never extended: locked_until is only written when the lock
 *   STARTS, so failed attempts during a lock (the route rejects those before
 *   we get here, but defense in depth) cannot restart the timer.
 * - An EXPIRED lock gives a fresh set of attempts: the counter resets to 0
 *   before counting this failure, instead of staying stuck at maxAttempts
 *   (which used to re-lock on the very next single wrong password).
 */
export async function recordLoginFailure(
  db: D1Database,
  email: string,
  policy: LockoutPolicy
): Promise<{ failures: number; locked: boolean; lockSeconds: number }> {
  const row = await db.prepare(`SELECT failures, locked_until FROM login_attempts WHERE email = ?`).bind(email).first<{ failures: number; locked_until: string | null }>()
  const prevLockMs = row?.locked_until ? parseTs(row.locked_until) : 0
  const lockExpired = prevLockMs > 0 && prevLockMs <= Date.now()
  const base = row && !lockExpired ? row.failures : 0 // expired lock → fresh set
  const failures = base + 1
  const locked = failures >= policy.maxAttempts
  const lockUntil = locked ? new Date(Date.now() + policy.lockSeconds * 1000).toISOString() : null
  await db.prepare(
    `INSERT INTO login_attempts (email, failures, locked_until, updated_at)
     VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(email) DO UPDATE SET failures = excluded.failures, locked_until = excluded.locked_until, updated_at = datetime('now')`
  ).bind(email, failures, lockUntil).run()
  return { failures, locked, lockSeconds: policy.lockSeconds }
}

/** Clear the counter after a successful login (or a password reset). */
export async function clearLoginFailures(db: D1Database, email: string): Promise<void> {
  await db.prepare(`DELETE FROM login_attempts WHERE email = ?`).bind(email).run()
}

/* -- Refresh-token rotation + reuse detection (v4.3) -- */

/**
 * Rotation is delete-then-record: the consumed token is remembered, and if it
 * (or any already-used token) is ever presented again the whole session family
 * is destroyed: refresh tokens deleted + token version bumped. Returning
 * 'reused' from getRefreshToken is the signal.
 */
export async function recordUsedRefreshToken(db: D1Database, tokenHash: string, userId: string): Promise<void> {
  try {
    await db.prepare(`INSERT OR IGNORE INTO used_refresh_tokens (token_hash, user_id) VALUES (?, ?)`).bind(tokenHash, userId).run()
  } catch {
    // best effort
  }
}

/** Has this exact refresh token already been consumed? */
export async function isRefreshTokenReused(db: D1Database, tokenHash: string): Promise<boolean> {
  const row = await db.prepare(`SELECT token_hash FROM used_refresh_tokens WHERE token_hash = ?`).bind(tokenHash).first<{ token_hash: string }>()
  return !!row
}

/**
 * Who owned a consumed refresh token? At replay time the live row is long
 * deleted, so the victim's id comes from the used-token record itself.
 */
export async function getUsedRefreshTokenOwner(db: D1Database, tokenHash: string): Promise<string | null> {
  const row = await db.prepare(`SELECT user_id FROM used_refresh_tokens WHERE token_hash = ?`).bind(tokenHash).first<{ user_id: string }>()
  return row?.user_id ?? null
}

/* -- Housekeeping (scheduled cleanup) -- */

export async function pruneOldData(db: D1Database, logRetentionDays = 30) {
  const logResult = await db.prepare(
    `DELETE FROM api_logs WHERE created_at < datetime('now', ?)`
  ).bind(`-${logRetentionDays} days`).run()

  const nowMs = Date.now()
  const rateResult = await db.prepare(
    `DELETE FROM rate_limits WHERE window_start < ?`
  ).bind(nowMs - 24 * 60 * 60 * 1000).run()

  const otpResult = await db.prepare(
    `DELETE FROM otp_codes WHERE created_at < datetime('now', '-1 day')`
  ).run()

  // Events are transient (14d retention) - old rows are already-synced state
  const eventResult = await db.prepare(
    `DELETE FROM events WHERE created_at < datetime('now', '-14 days')`
  ).run()

  return {
    api_logs_deleted: logResult.meta?.changes ?? 0,
    rate_limits_deleted: rateResult.meta?.changes ?? 0,
    otp_codes_deleted: otpResult.meta?.changes ?? 0,
    events_deleted: eventResult.meta?.changes ?? 0,
  }
}

/* -- Request log -- */

export async function logRequest(db: D1Database, endpoint: string, method: string, ip: string, status: number, userId?: string, apiKeyId?: string) {
  try {
    await db.prepare(
      `INSERT INTO api_logs (endpoint, method, ip, user_id, api_key_id, status) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(endpoint, method, ip, userId ?? null, apiKeyId ?? null, status).run()
  } catch {
    // Logging should never break the request
  }
}