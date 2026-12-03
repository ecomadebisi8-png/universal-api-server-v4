# HANDOFF — Universal API Server v3.4

Written 2026-11-30 (Africa/Lagos). Status: **v3.4.0 shipped live, 21/21 tests passing.**
Remaining work is the release ritual (git/GitHub/Pages/email) — no code work open.

## 1. Where we are (verified, not claimed)

- **Live:** https://universal-api-server-v3.ecomadebisi8-94e.workers.dev reports
  `version: 3.4.0`, `db: connected`, `env.AI` binding present.
  Current deploy version id: `d73bd4cd-2863-426d-a97b-99a38da9988f` (deployed by
  Temiloluwa via `npx wrangler deploy` in PowerShell).
- **Tests:** `tests/test-v3.4.mjs` → **21/21 passing against production**
  (full output: `tests/v3.4-results.txt`).
- **Local project:** `C:/Users/Temiloluwa/universal-api-server-v3`, branch `v3`.
  All v3.4 files are on disk, `npx tsc --noEmit` clean, `wrangler deploy --dry-run` clean.
- Local git state at handoff: modified `package.json`, `src/index.ts`, `src/lib/db.ts`,
  `src/middleware/auth.ts`, `src/routes/api-keys.ts`, `src/routes/auth.ts`, `src/types.ts`,
  `src/version.ts`, `test-ui/assets/app.js`, `wrangler.toml`; new: `src/lib/ai.ts`,
  `src/lib/ai-quota.ts`, `src/lib/default-key.ts`, `src/lib/key-store.ts`,
  `src/routes/ai.ts`, `src/routes/openai-compat.ts`, `src/routes/api-keys-default.ts`,
  `test-ui/ai.html`, `tests/test-v3.4.mjs`, `tests/v3.4-results.txt`,
  `deploy-v34.sh`, `release-v34.sh`. Last commit: `1679331 v3.3: real-time event bus`.

## 2. What v3.4 shipped

- **AI gateway** (`src/lib/ai.ts`, `src/routes/ai.ts`):
  - `POST /api/v1/ai/chat` — `{ messages, model?, max_tokens?, temperature?, stream?, finetune? }`; `stream:true` pipes Workers AI SSE through.
  - `POST /api/v1/ai/embed` — 1–100 texts, bge-m3 default.
  - `GET /api/v1/ai/models` — **public** catalog (5 models, `uas-default` LoRA first).
  - `GET /api/v1/ai/quota` — per-key daily usage.
  - Emits `ai.request` / `ai.quota_exceeded` on the v3.3 event bus.
- **OpenAI-compatible** (`src/routes/openai-compat.ts`): `POST /v1/chat/completions` —
  standard OpenAI request/response shape; unknown model names map to the default model
  (response header `X-UAS-Model-Mapped` records the mapping).
- **Default API keys** (`src/lib/default-key.ts`, `src/lib/key-store.ts`):
  - Minted at signup; returned by register/login/verify-otp as `default_api_key`.
  - Owner class, permissions `read/write/admin`, largest AI budget.
  - Plaintext is AES-GCM encrypted at rest (HKDF-SHA256 from `JWT_SECRET`), decrypted
    per request. Rotates cleanly if the ciphertext can't be decrypted.
  - `GET /api/v1/auth/api-keys/default` (info) + `POST .../default/rotate` (re-issue).
  - Owner-class rows refuse `DELETE` with 403 — rotate only.
- **Quotas** (`src/lib/ai-quota.ts`): D1 `ai_usage` table, per-key daily token budgets
  (owner > standard), 429 + `Retry-After` when exceeded; streaming metered with a floor
  estimate so it can't be bypassed.
- **Test UI:** `test-ui/ai.html` playground (chat plain+streaming, embed, quota card,
  load/rotate default key) + nav entry in `assets/app.js`.

## 3. Root cause worth remembering (cost an hour)

`src/routes/events.ts` mounts at `/api/v1` with `app.use('*', authOrApiKey)`.
Mounting it **before** `/api/v1/ai` made the events auth 401 every unauthenticated
request to `/api/v1/*` — including the public model catalog. Fix: mount specific
prefixes (`/api/v1/ai`, `/v1`, `/api/v1/auth/api-keys`) **before** catch-all-prefix
apps. There is a comment in `src/index.ts` at the mount block.

Also: **D1 read-after-write lags ~1s** — a freshly created/rotated API key needs a
short poll before it authenticates. The suite retries; keep this in mind for tests.

## 4. What remains (release ritual, in order)

1. `git add -A && git commit` — message ready in `release-v34.sh`.
2. `git tag -f v3.4.0` (also in `release-v34.sh`).
3. Create repo `universal-api-server-v3.4` (private) — `gh repo create universal-api-server-v3.4 --private --source=. --remote=v34`, then push branch `v3` and tag `v3.4.0`.
4. Sync the test UI to the **v3.1 repo Pages** (canonical URL convention): copy
   `test-ui/ai.html` + `test-ui/assets/app.js` (+ `style.css` if touched) into a clone of
   `ecomadebisi8-png/universal-api-server-v3.1`, commit, push →
   https://ecomadebisi8-png.github.io/universal-api-server-v3.1/test-ui/ai.html
5. Email the milestone to **adebisitemiloluwa8@gmail.com** (google-workspace skill:
   `scripts/google_api.py gmail send`). Note: Google token was revoked/expired earlier —
   re-auth via the skill's setup flow if sending fails.
6. Optional: write `HANDOFF-v3.5.md` when v3.5 starts; realign `UPGRADE.md` (3.4 done).

A ready-made script for steps 1–4 exists: `C:/Users/Temiloluwa/universal-api-server-v3/release-v34.sh`.
It was never executed (the deploying agent's terminal was stuck in a loop); review it
before running — it force-pushes to the v3.4 remote, which is intended (snapshot repo).

## 5. Where we're going (roadmap)

Per `UPGRADE.md` and prior agreements:

- **v3.5** — multi-app namespacing (the "universal" push: apps/tenants under one server).
- **v3.6** — webhooks + Brevo transactional email, DX polish.
- **v4.0** — platform work (per UPGRADE.md).
- **Custom model:** `AI-MODELS.md` holds the researched Cloudflare-Workers-AI +
  Hugging Face LoRA path (AutoTrain on Colab → upload adapter → reference by name).
  v3.4 code already sends `lora: "uas-default"` and accepts a `finetune` param, but
  **the actual adapter upload was NOT done in v3.4** — verify whether `uas-default`
  exists as a fine-tune on the account; if not, chat currently runs the base
  mistral-7b model. Uploading it is the next "my own model" step the user asked for.

## 6. Hard rules (carry forward)

- Every release → its **own GitHub repo by version** (`universal-api-server-v3.4`),
  tag `vX.Y.Z`, CHANGELOG entry **newest first**.
- Milestones get emailed to adebisitemiloluwa8@gmail.com.
- Additive-only changes to frozen modules (auth, api-keys, profile, admin, db items):
  new files/routes/event publishers only; never rewrite verified routes.
- `npx tsc --noEmit` + `wrangler deploy --dry-run` before every deploy.
- **Temiloluwa has NO payment card (Nigeria)** — free tier only. Flag anything that
  needs the $5 Workers plan or a card; never block on it.
- Test against the **live** worker, not localhost.
- Talk to him like a friend, not an assistant. Answer his question first, wait for GO
  before starting new work. He prefers ambitious, large-scale ideas.
- **Anti-loop rules now live in `C:/Users/Temiloluwa/AppData/Local/hermes/SOUL.md`**
  ("Tool Discipline" section): never repeat an identical tool call, unchanged output
  means stop not re-run, three-strike cap, emitted command must match stated intent,
  escalate through new command surfaces. They exist because Hermes's built-in
  `tool_loop_guardrails` only catches byte-identical results — live API output that
  varies slightly slips through. **Follow them.**

## 7. Credentials / access notes

- Cloudflare API token in `C:/Users/Temiloluwa/API-SERVER-ACCESS.md` (GitHub PAT there
  is redacted — use `gh` CLI, which was authenticated for the v3.3 pushes, or ask
  Temiloluwa).
- D1: `universal-api-db-v3` (id `493d267b-4661-40ee-9d3f-cf2e9083a5a3`). The legacy
  `universal-api-db` (`7485bcbd-…`) is dead for v3.2+.
- Worker: `universal-api-server-v3`, AI binding + D1 + scheduled cron (0 4 * * *).
- Known accounts on the live DB: `adebisitemiloluwa8@gmail.com` (his own),
  `ecomadebisi8@gmail.com` (owner/admin module).