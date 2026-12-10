/* ============================================================
   OpenAPI 3.1 spec — the single source for GET /openapi.json,
   GET /docs (Swagger UI), and future JS/Python SDK generation.
   Keep every path in sync with src/routes/* on each release.
   TEMPLATE-MARKERS: deleted as each module patch lands.
   ============================================================ */

/* eslint-disable @typescript-eslint/no-explicit-any */
export const openApiSpec: Record<string, any> = {
  openapi: '3.1.0',
  info: {
    title: 'Universal API Server',
    version: '4.7.0',
    description:
      'One backend for everything: accounts, JWT sessions, API keys, a D1 item store, ' +
      'cloud AI (chat/embeddings) with an OpenAI-compatible endpoint, persistent AI ' +
      'conversations and user memory, a real-time event bus (SSE + cursor sync), and ' +
      'a signed webhook outbox. Free-tier Cloudflare Workers.',
  },
  servers: [
    { url: 'https://universal-api-server-v4.ecomadebisi8-94e.workers.dev', description: 'Production (live)' },
    { url: 'http://localhost:8787', description: 'Local wrangler dev' },
  ],
  tags: [
    { name: 'health' },
    { name: 'auth' },
    { name: 'api-keys' },
    { name: 'apps' },
    { name: 'database' },
    { name: 'ai' },
    { name: 'events' },
    { name: 'webhooks' },
    { name: 'profile' },
    { name: 'admin' },
  ],
  paths: {
    /* health */
    '/': {
      get: { operationId: 'getHealth', tags: ['health'], summary: 'Service heartbeat', security: [],
        responses: { 200: { description: 'version, uptime, env, D1 status' } } },
    },
    /* auth */
    '/api/v1/auth/register': {
      post: { operationId: 'register', tags: ['auth'], summary: 'Register — returns access token + default API key',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Register' } } } },
        responses: { 200: { $ref: '#/components/responses/Auth' }, 400: { $ref: '#/components/responses/Error' }, 409: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/auth/login': {
      post: { operationId: 'login', tags: ['auth'], summary: 'Login — default key returned here too',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Register' } } } },
        responses: { 200: { $ref: '#/components/responses/Auth' }, 401: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/auth/refresh': {
      post: { operationId: 'refreshToken', tags: ['auth'], summary: 'New token pair from a refresh token', security: [],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['refresh_token'], properties: { refresh_token: { type: 'string' } } } } } },
        responses: { 200: { $ref: '#/components/responses/Auth' }, 401: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/auth/me': {
      get: { operationId: 'getMe', tags: ['auth'], summary: 'The authenticated user', responses: { 200: { description: 'user' }, 401: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/auth/send-otp': {
      post: { operationId: 'sendOtp', tags: ['auth'], summary: 'Email an OTP code (10 min TTL)', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['email'], properties: { email: { type: 'string' } } } } } }, responses: { 200: { description: 'otp_sent' }, 400: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/auth/verify-otp': {
      post: { operationId: 'verifyOtp', tags: ['auth'], summary: 'Verify an OTP code', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['email', 'code'], properties: { email: { type: 'string' }, code: { type: 'string' } } } } } }, responses: { 200: { description: 'verified' }, 400: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/auth/change-password': {
      post: { operationId: 'createApiV1AuthChange-password', tags: ['auth'], summary: 'Change password — kills every session (refresh AND access tokens)', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['current_password', 'new_password'], properties: { current_password: { type: 'string' }, new_password: { type: 'string', minLength: 8 } } } } } }, responses: { 200: { description: 'ok' }, 401: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/auth/forgot': {
      post: { operationId: 'forgotPassword', tags: ['auth'], summary: 'Start a password reset (always the same answer — no user enumeration)', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['email'], properties: { email: { type: 'string', format: 'email' } } } } } }, responses: { 200: { description: 'reset_code_sent' }, 400: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/auth/reset': {
      post: { operationId: 'resetPassword', tags: ['auth'], summary: 'Finish a password reset with the emailed code — kills every session', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['email', 'code', 'new_password'], properties: { email: { type: 'string', format: 'email' }, code: { type: 'string', pattern: '^\\d{6}$' }, new_password: { type: 'string', minLength: 8 } } } } } }, responses: { 200: { description: 'password_reset' }, 401: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/auth/sessions': {
      get: { operationId: 'listSessions', tags: ['auth'], summary: 'Your live devices (query refresh_token to flag the current one)', responses: { 200: { description: 'sessions' }, 401: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/auth/sessions/{id}': {
      delete: { operationId: 'revokeSession', tags: ['auth'], summary: 'Sign out one device', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'session_revoked' }, 404: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/auth/account': {
      delete: { operationId: 'deleteAccount', tags: ['auth'], summary: 'Self-serve account deletion (password confirm; cascade erases everything)', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['password'], properties: { password: { type: 'string' } } } } } }, responses: { 200: { description: 'account_deleted' }, 401: { $ref: '#/components/responses/Error' }, 409: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/auth/logout': {
      post: { operationId: 'createApiV1AuthLogout', tags: ['auth'], summary: 'Forget this session', responses: { 200: { description: 'ok' } } },
    },
    '/api/v1/auth/logout-all': {
      post: { operationId: 'createApiV1AuthLogout-all', tags: ['auth'], summary: 'Revoke every refresh token AND every access token (pv bump)', responses: { 200: { description: 'ok' } } },
    },
    /* api keys */
    '/api/v1/auth/api-keys': {
      get: { operationId: 'listApiKeys', tags: ['api-keys'], summary: 'List your API keys (masked)', responses: { 200: { description: 'keys' } } },
      post: { operationId: 'createApiKey', tags: ['api-keys'], summary: 'Create an API key (optionally app-scoped) — shown ONCE',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string' }, app_id: { type: ['string', 'null'] } } } } } },
        responses: { 200: { description: '{ key }' } } },
    },
    '/api/v1/auth/api-keys/default': {
      get: { operationId: 'getDefaultApiKey', tags: ['api-keys'], summary: 'Metadata for your owner-class default key', responses: { 200: { description: 'key' } } },
    },
    '/api/v1/auth/api-keys/default/rotate': {
      post: { operationId: 'rotateDefaultApiKey', tags: ['api-keys'], summary: 'Rotate the default key — new secret returned once', responses: { 200: { description: '{ key }' } } },
    },
    '/api/v1/auth/api-keys/{id}': {
      delete: { operationId: 'deleteApiV1AuthApi-keysId', tags: ['api-keys'], summary: 'Revoke a key', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'ok' } } },
    },
    /* apps */
    '/api/v1/apps': {
      get: { operationId: 'getApiV1Apps', tags: ['apps'], summary: 'List your apps', responses: { 200: { description: 'apps' } } },
      post: { operationId: 'createApiV1Apps', tags: ['apps'], summary: 'Create an app namespace', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['name', 'slug'], properties: { name: { type: 'string' }, slug: { type: 'string' } } } } } }, responses: { 200: { description: '{ app }' }, 409: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/apps/{id}': {
      get: { operationId: 'getApiV1AppsId', tags: ['apps'], summary: 'App detail', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'app' }, 404: { $ref: '#/components/responses/Error' } } },
      delete: { operationId: 'deleteApiV1AppsId', tags: ['apps'], summary: 'Delete app (keys survive, un-scoped)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'ok' } } },
    },
    '/api/v1/apps/{id}/keys': {
      post: { operationId: 'createApiV1AppsIdKeys', tags: ['apps'], summary: 'Mint an app-scoped key — shown ONCE', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string' } } } } } }, responses: { 200: { description: '{ key }' } } },
    },
    /* database */
    '/api/v1/db/items': {
      get: { operationId: 'getApiV1DbItems', tags: ['database'], summary: 'List your items (app-scoped for app keys)', responses: { 200: { description: 'items' } } },
      post: { operationId: 'createApiV1DbItems', tags: ['database'], summary: 'Create an item — any JSON shape', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } }, additionalProperties: true } } } }, responses: { 200: { description: '{ item }' }, 403: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/db/items/{id}': {
      get: { operationId: 'getApiV1DbItemsId', tags: ['database'], summary: 'Fetch one item', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'item' }, 404: { $ref: '#/components/responses/Error' } } },
      delete: { operationId: 'deleteApiV1DbItemsId', tags: ['database'], summary: 'Soft-delete an item', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'ok' } } },
    },
    /* ai */
    '/api/v1/ai/chat': {
      post: { operationId: 'createApiV1AiChat', tags: ['ai'], summary: 'Chat — SSE stream (stream:false → one JSON reply)',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['messages'], properties: {
          messages: { type: 'array', minItems: 1, items: { type: 'object', required: ['role', 'content'], properties: { role: { type: 'string', enum: ['system', 'user', 'assistant'] }, content: { type: 'string' } } } },
          model: { type: 'string', default: '@cf/meta/llama-3.1-8b-instruct' },
          max_tokens: { type: 'integer' },
          temperature: { type: 'number' },
          stream: { type: 'boolean', default: true },
          finetune: { type: ['string', 'null'] },
          conversation_id: { type: ['string', 'null'] } } } } } },
        responses: { 200: { description: 'SSE event-stream by default; with stream:false one JSON body {status, model, finetune, response, usage, conversation_id}' }, 400: { $ref: '#/components/responses/Error' }, 429: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/ai/embed': {
      post: { operationId: 'createApiV1AiEmbed', tags: ['ai'], summary: 'Embedding vectors (BGE, 768-dim)', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['texts'], properties: { texts: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', minLength: 1 } }, model: { type: 'string' } } } } } }, responses: { 200: { description: 'embeddings' }, 400: { $ref: '#/components/responses/Error' }, 429: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/ai/models': {
      get: { operationId: 'getApiV1AiModels', tags: ['ai'], summary: 'Model catalog + daily quotas (public)', security: [], responses: { 200: { description: 'models' } } },
    },
    '/api/v1/ai/quota': {
      get: { operationId: 'getApiV1AiQuota', tags: ['ai'], summary: 'Your per-key AI usage', responses: { 200: { description: 'usage' } } },
    },
    '/api/v1/ai/conversations': {
      get: { operationId: 'getApiV1AiConversations', tags: ['ai'], summary: 'Your chat threads', responses: { 200: { description: 'conversations' } } },
      post: { operationId: 'createApiV1AiConversations', tags: ['ai'], summary: 'Start a persistent chat thread', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { title: { type: 'string' } } } } } }, responses: { 200: { description: '{ conversation }' } } },
    },
    '/api/v1/ai/conversations/{id}': {
      get: { operationId: 'getApiV1AiConversationsId', tags: ['ai'], summary: 'Thread + messages', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'messages' }, 404: { $ref: '#/components/responses/Error' } } },
      patch: { operationId: 'updateApiV1AiConversationsId', tags: ['ai'], summary: 'Rename / archive a thread', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { title: { type: 'string' }, archived: { type: 'boolean' } } } } } }, responses: { 200: { description: 'ok' } } },
      delete: { operationId: 'deleteApiV1AiConversationsId', tags: ['ai'], summary: 'Delete a thread', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'ok' } } },
    },
    '/api/v1/ai/conversations/{id}/messages': {
      get: { operationId: 'getApiV1AiConversationsIdMessages', tags: ['ai'], summary: 'Full message history of a thread', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'messages' } } },
    },
    '/api/v1/ai/memory': {
      get: { operationId: 'getApiV1AiMemory', tags: ['ai'], summary: 'Facts remembered about you', responses: { 200: { description: 'memories' } } },
      post: { operationId: 'createApiV1AiMemory', tags: ['ai'], summary: 'Remember a fact', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['content'], properties: { content: { type: 'string' } } } } } }, responses: { 200: { description: '{ memory }' }, 429: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/ai/memory/{id}': {
      delete: { operationId: 'deleteApiV1AiMemoryId', tags: ['ai'], summary: 'Forget a fact', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'ok' } } },
    },
    '/v1/chat/completions': {
      post: { operationId: 'createV1ChatCompletions', tags: ['ai'], summary: 'OpenAI-compatible chat (works with the OpenAI SDK)',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['model', 'messages'], properties: { model: { type: 'string' }, messages: { type: 'array', items: { type: 'object', properties: { role: { type: 'string' }, content: { type: 'string' } }, required: ['role', 'content'] } }, stream: { type: 'boolean', default: false } } } } } },
        responses: { 200: { description: 'OpenAI-shaped completion (SSE when stream:true)' }, 429: { $ref: '#/components/responses/Error' } } },
    },
    '/v1/models': {
      get: { operationId: 'getV1Models', tags: ['ai'], summary: 'OpenAI-compatible model list', security: [], responses: { 200: { description: 'models' } } },
    },
    /* events / real-time bus */
    '/api/v1/{app}/events': {
      get: { operationId: 'getApiV1AppEvents', tags: ['events'], summary: 'SSE stream of live events for one app', parameters: [{ name: 'app', in: 'path', required: true, description: 'App slug or "public"', schema: { type: 'string' } }], responses: { 200: { description: 'text/event-stream' } } },
    },
    '/api/v1/events/history': {
      get: { operationId: 'getApiV1EventsHistory', tags: ['events'], summary: 'Recent events (JWT or key)', responses: { 200: { description: 'events' } } },
    },
    '/api/v1/sync/changes': {
      get: { operationId: 'getApiV1SyncChanges', tags: ['events'], summary: 'Cursor sync — what changed since a cursor', parameters: [{ name: 'since', in: 'query', schema: { type: 'string' } }], responses: { 200: { description: 'changes + next cursor' } } },
    },
    /* webhooks */
    '/api/v1/webhooks': {
      get: { operationId: 'getApiV1Webhooks', tags: ['webhooks'], summary: 'List your subscriptions (secrets masked)', responses: { 200: { description: 'webhooks' } } },
      post: { operationId: 'createApiV1Webhooks', tags: ['webhooks'], summary: 'Subscribe an https URL — secret shown ONCE',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['url', 'events'], properties: { url: { type: 'string', description: 'https only' }, events: { type: 'array', items: { type: 'string' } }, description: { type: 'string' } } } } } },
        responses: { 200: { description: '{ webhook, secret }' }, 400: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/webhooks/events': {
      get: { operationId: 'getApiV1WebhooksEvents', tags: ['webhooks'], summary: 'Subscribable event catalog (public info)', security: [], responses: { 200: { description: 'event_types' } } },
    },
    '/api/v1/webhooks/{id}': {
      get: { operationId: 'getApiV1WebhooksId', tags: ['webhooks'], summary: 'Detail + recent deliveries', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'webhook' }, 404: { $ref: '#/components/responses/Error' } } },
      patch: { operationId: 'updateApiV1WebhooksId', tags: ['webhooks'], summary: 'Update url/events or pause/resume', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { url: { type: 'string' }, events: { type: 'array', items: { type: 'string' } }, active: { type: 'boolean' }, description: { type: 'string' } } } } } }, responses: { 200: { description: 'ok' } } },
      delete: { operationId: 'deleteApiV1WebhooksId', tags: ['webhooks'], summary: 'Delete (pending cancelled, delivered history kept)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'ok' } } },
    },
    '/api/v1/webhooks/{id}/deliveries': {
      get: { operationId: 'getApiV1WebhooksIdDeliveries', tags: ['webhooks'], summary: 'The outbox: status, attempts, http code, error, next retry', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'deliveries' } } },
    },
    '/api/v1/webhooks/{id}/test': {
      post: { operationId: 'createApiV1WebhooksIdTest', tags: ['webhooks'], summary: 'Synchronous signed test POST → returns the HTTP result', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: '{ http_status }' } } },
    },
    /* profile + avatars (B2) */
    '/api/v1/profile': {
      get: { operationId: 'getApiV1Profile', tags: ['profile'], summary: 'Your profile', responses: { 200: { description: 'profile' } } },
      patch: { operationId: 'updateApiV1Profile', tags: ['profile'], summary: 'Update profile fields', requestBody: { content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } }, responses: { 200: { description: 'profile' } } },
    },
    '/api/v1/profile/avatar/upload': {
      post: { operationId: 'createApiV1ProfileAvatarUpload', tags: ['profile'], summary: 'Avatar upload (through the Worker; B2 bucket CORS is GET-only)', requestBody: { content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }, responses: { 200: { description: 'ok' } } },
    },
    '/api/v1/profile/avatar/display-url': {
      get: { operationId: 'getApiV1ProfileAvatarDisplay-url', tags: ['profile'], summary: 'Short-lived signed read URL for your avatar', responses: { 200: { description: '{ display_url, expires_in }' } } },
    },
    '/api/v1/profile/avatar/upload-url': {
      get: { operationId: 'getApiV1ProfileAvatarUpload-url', tags: ['profile'], summary: 'Direct-to-B2 upload URL (one-shot)', responses: { 200: { description: '{ upload_url }' } } },
    },
    '/api/v1/profile/avatar': {
      get: { operationId: 'getApiV1ProfileAvatar', tags: ['profile'], summary: 'Fetch your avatar image bytes', responses: { 200: { description: 'image' } } },
    },
    /* admin (owner | admin | readonly — resolved per request) */
    '/api/v1/admin/me': {
      get: { operationId: 'getApiV1AdminMe', tags: ['admin'], summary: 'The calling admin + their level', responses: { 200: { description: '{ admin }' } } },
    },
    '/api/v1/admin/stats': {
      get: { operationId: 'getApiV1AdminStats', tags: ['admin'], summary: 'Server-wide stats', responses: { 200: { description: 'stats' }, 403: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/admin/users': {
      get: { operationId: 'getApiV1AdminUsers', tags: ['admin'], summary: 'User list', responses: { 200: { description: 'users' } } },
    },
    '/api/v1/admin/users/{id}/role': {
      post: { operationId: 'createApiV1AdminUsersIdRole', tags: ['admin'], summary: 'Change a user role', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['role'], properties: { role: { type: 'string', enum: ['user', 'admin'] } } } } } }, responses: { 200: { description: 'ok' } } },
    },
    '/api/v1/admin/users/{id}': {
      get: { operationId: 'getApiV1AdminUsersId', tags: ['admin'], summary: 'User detail', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'user' } } },
      delete: { operationId: 'deleteUserByAdmin', tags: ['admin'], summary: 'Delete a user and cascade everything (owners refused, self refused) — full admins', responses: { 200: { description: 'user_deleted' }, 400: { $ref: '#/components/responses/Error' }, 403: { $ref: '#/components/responses/Error' }, 404: { $ref: '#/components/responses/Error' }, 409: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/admin/logs': {
      get: { operationId: 'getApiV1AdminLogs', tags: ['admin'], summary: 'Request logs (full admins only — readonly gets 403 admin_readonly)', responses: { 200: { description: 'logs' }, 403: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/admin/admins': {
      get: { operationId: 'listAdmins', tags: ['admin'], summary: 'Owner-minted admin grants (any level reads)', responses: { 200: { description: '{ owners, admins }' } } },
      post: { operationId: 'grantAdmin', tags: ['admin'], summary: 'Mint an admin grant — OWNER ONLY', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['email', 'role'], properties: { email: { type: 'string', format: 'email' }, role: { type: 'string', enum: ['admin', 'readonly'] } } } } } }, responses: { 201: { description: 'granted' }, 403: { $ref: '#/components/responses/Error' }, 404: { $ref: '#/components/responses/Error' }, 409: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/admin/admins/{id}': {
      delete: { operationId: 'revokeAdmin', tags: ['admin'], summary: 'Revoke an admin grant — OWNER ONLY', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'revoked' }, 403: { $ref: '#/components/responses/Error' }, 404: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/admin/users/{id}/suspend': {
      post: { operationId: 'suspendUser', tags: ['admin'], summary: 'Suspend an account (login blocked, sessions killed) — full admins; owners refused', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'suspended' }, 403: { $ref: '#/components/responses/Error' }, 404: { $ref: '#/components/responses/Error' }, 409: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/admin/users/{id}/ban': {
      post: { operationId: 'banUser', tags: ['admin'], summary: 'Ban an account (login blocked, sessions killed) — full admins; owners refused', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'banned' }, 403: { $ref: '#/components/responses/Error' }, 404: { $ref: '#/components/responses/Error' }, 409: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/admin/users/{id}/reactivate': {
      post: { operationId: 'reactivateUser', tags: ['admin'], summary: 'Restore a suspended/banned account to active — full admins', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'active' }, 403: { $ref: '#/components/responses/Error' }, 404: { $ref: '#/components/responses/Error' }, 409: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/admin/users/{id}/force-logout': {
      post: { operationId: 'forceLogoutUser', tags: ['admin'], summary: 'Sign out every device for a user (refresh + access tokens) — full admins', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'force_logged_out' }, 403: { $ref: '#/components/responses/Error' }, 404: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/admin/audit': {
      get: { operationId: 'listAdminAudit', tags: ['admin'], summary: 'Admin audit trail (full admins only)', responses: { 200: { description: 'audit' }, 403: { $ref: '#/components/responses/Error' } } },
    },
    '/api/v1/admin/export': {
      get: { operationId: 'exportAdminData', tags: ['admin'], summary: 'Export users | items | logs | audit as JSON or CSV (full admins only)', responses: { 200: { description: 'rows or csv' }, 400: { $ref: '#/components/responses/Error' }, 403: { $ref: '#/components/responses/Error' } } },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', description: 'JWT access token or API key' },
      apiKeyAuth: { type: 'apiKey', in: 'header', name: 'X-API-Key', description: 'App-scoped API key' },
    },
    responses: {
      Auth: { description: 'Auth result', content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthResult' } } } },
      Error: { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
    schemas: {
      Error: { type: 'object', properties: { error: { type: 'string' } } },
      Register: { type: 'object', required: ['email', 'password'], properties: { email: { type: 'string', format: 'email' }, password: { type: 'string', minLength: 8 } } },
      AuthResult: {
        type: 'object',
        properties: {
          access_token: { type: 'string' },
          refresh_token: { type: 'string' },
          token_type: { type: 'string' },
          expires_in: { type: 'number' },
          user: { type: 'object', additionalProperties: true },
          default_key: { type: 'object', additionalProperties: true, description: 'Present after register/login for this session' },
        },
      },
    },
  },
}