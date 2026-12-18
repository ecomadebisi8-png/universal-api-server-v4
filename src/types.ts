/* ============================================================
   Shared types
   ============================================================ */

export type JWTPayload = {
  sub: string
  email: string
  role?: string
  /** v4.1: token version — a password change / force-logout bumps it and
   *  every older access token fails the freshness check instantly */
  pv?: number
  iat?: number
  exp?: number
  typ?: string
  [key: string]: unknown
}

/** v4.9.2: the RAG vector index — a structural type so the optional
 *  binding compiles without @cloudflare/workers-types' Vectorize global.
 *  The index holds the same 1024-dim bge-m3 vectors as D1's base64 rows. */
type VectorizeIndex = {
  insert: (vectors: { id: string; values: number[]; metadata?: Record<string, string | number | boolean> }[]) => Promise<unknown>
  query: (vector: number[], options?: { topK?: number; filter?: Record<string, string | number | boolean>; returnMetadata?: boolean; returnValues?: boolean }) => Promise<{ matches?: { id: string; score: number }[] }>
  deleteByIds: (ids: string[]) => Promise<unknown>
}

export type Bindings = {
  DB: D1Database
  JWT_SECRET: string
  ENVIRONMENT: string
  CORS_ORIGINS?: string
  /** Explicit opt-in for leaking dev OTP codes in API responses (never set in production) */
  DEV_OTP_ECHO?: string
  /** Comma-separated owner emails allowed into /api/v1/admin */
  ADMIN_EMAILS?: string
  /** Timezone for pretty timestamps (health endpoint etc.) */
  DISPLAY_TIMEZONE?: string
  /** v3.3 kill switch for the real-time module ('false' disables /events + /sync) */
  REALTIME_ENABLED?: string
  /** Backblaze B2 (S3-compatible) credentials — all are worker secrets */
  B2_KEY_ID?: string
  B2_APP_KEY?: string
  B2_BUCKET?: string
  /** S3 endpoint host, e.g. s3.us-west-004.backblazeb2.com */
  B2_ENDPOINT?: string
  /** Bucket region, e.g. us-west-004 */
  B2_REGION?: string
  /** v3.4 Workers AI binding */
  AI?: Ai
  /** v4.4: one Durable Object per realtime room */
  ROOMS?: DurableObjectNamespace
  /** v3.6 kill switch for persistent conversations + user memory ('false' disables) */
  AI_MEMORY_ENABLED?: string
  /** v3.7 kill switch for webhook subscriptions ('false' disables) */
  WEBHOOKS_ENABLED?: string
  /** v4.2 maintenance switch: 'true' closes the public API (admins + health stay open) */
  MAINTENANCE_MODE?: string
  /** v4.3 per-route hourly limit overrides (register / forgot) */
  REGISTER_LIMIT_HOURLY?: string
  FORGOT_LIMIT_HOURLY?: string
  /** v4.3.1 login lockout policy: 'false' disables; max failures; lock seconds */
  ENABLE_LOGIN_RATE_LIMIT?: string
  MAX_LOGIN_ATTEMPTS?: string
  LOGIN_LOCKOUT_DURATION_SECONDS?: string
  /** v4.3.2 breached-password check (HIBP k-anonymity); 'false' disables */
  HIBP_CHECK_ENABLED?: string
  /** v4.4 realtime rooms module; 'false' disables */
  ROOMS_ENABLED?: string
  /** v4.5 invite-link UI base (prod UI) + its dev twin + the UI path */
  ROOMS_UI_BASE?: string
  ROOMS_UI_BASE_DEV?: string
  ROOMS_UI_PATH?: string
  /** v4.6 kill switches for the professional-API pack (default on) */
  RATE_LIMIT_HEADERS?: string
  CURSOR_PAGINATION?: string
  IDEMPOTENCY_KEYS?: string
  /** v4.8: mirror room activity onto the event bus (default on) */
  ROOMS_EVENTS_ENABLED?: string
  /** v4.7 Turnstile (off unless the secret is set) */
  TURNSTILE_ENABLED?: string
  TURNSTILE_SECRET_KEY?: string
  /** v4.7 Brevo email delivery (off unless 'true' + key + sender) */
  EMAIL_DELIVERY_ENABLED?: string
  BREVO_API_KEY?: string
  BREVO_SENDER_EMAIL?: string
  BREVO_SENDER_NAME?: string
  /** v4.8 AI tool-calling switches */
  AI_TOOLS_ENABLED?: string
  /** v4.8.1: let a normal /ai/chat run the agent core ({agent:true}) */
  AI_CHAT_TOOLS_ENABLED?: string
  /** v4.8.1: admins never hit an AI quota wall */
  AI_QUOTA_ADMIN_UNLIMITED?: string
  /** v4.8.2: let conversations auto-distill memory facts (off by default) */
  AI_MEMORY_AUTO_EXTRACT?: string
  /** v4.8.2: optional external provider (OpenRouter-compatible) for a smarter model */
  EXTERNAL_AI_ENABLED?: string
  EXTERNAL_AI_BASE_URL?: string
  EXTERNAL_AI_API_KEY?: string
  EXTERNAL_AI_MODEL?: string
  AI_AGENT_MAX_STEPS?: string
  /** v4.9.0: the embedding model the RAG pipeline uses */
  DEFAULT_EMBED_MODEL?: string
  /** v4.9.2: the RAG vector index (bge-m3, 1024 dims) + its mode var */
  VECTORIZE?: VectorizeIndex
  /** 'off' (D1 only) | 'shadow' (both, D1 answers + a comparison) | 'on' (Vectorize) */
  RAG_VECTORIZE?: string
  /** v4.8.7: false = raw composed answers again (no conversational tail) */
  AI_AGENT_SPEAK?: string
  AI_TOOL_KEYS_ENABLED?: string
  /** who_am_i — the caller's own identity + admin level */
  AI_TOOL_IDENTITY_ENABLED?: string
  /** v4.9.0: RAG over the caller's documents */
  AI_DOCS_ENABLED?: string
  AI_TOOL_DOCS_ENABLED?: string
  /** v4.8.6: the account biodata feature (name/age/bio/…). false = off. */
  ACCOUNT_BIODATA_ENABLED?: string
  /** v4.8.6: let the AI see the caller's biodata in chats. false = off. */
  AI_PROFILE_CONTEXT_ENABLED?: string
  /** the hidden admin-only tool group (never visible to normal users) */
  AI_TOOL_ADMIN_ENABLED?: string
  AI_TOOL_DATA_ENABLED?: string
  AI_TOOL_CONVERSATIONS_ENABLED?: string
  AI_TOOL_QUOTA_ENABLED?: string
}

export type Variables = {
  user?: JWTPayload
  /** v4.1 admin access level resolved per request (owner | admin | readonly) */
  admin?: JWTPayload
  adminLevel?: 'owner' | 'admin' | 'readonly'
  apiKey?: {
    id: string
    name: string
    permissions: string[]
    user_id?: string | null
    /** v3.4: 'owner' (default key, biggest AI budget) or 'standard' */
    key_class?: 'owner' | 'standard'
    /** v3.5: app scope (NULL = personal key) */
    app_id?: string | null
  }
}