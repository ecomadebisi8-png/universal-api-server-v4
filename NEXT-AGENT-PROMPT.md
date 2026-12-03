# NEXT-AGENT PROMPT — paste this whole file into the new AI agent

---

You are continuing work on **Universal API Server v3.3** at
`C:/Users/Temiloluwa/universal-api-server-v3` (Windows, git-bash shell, npm + wrangler).

**Read these first, in this order:**
1. `HANDOFF-v3.3.md` — exact current state, what shipped, what remains
2. `UPGRADE.md` — version roadmap and ideas backlog
3. `CHANGELOG.md` — release history (newest first)
4. `AI-MODELS.md` — research on serving custom AI models on Cloudflare (facts checked 2026-11-23)
5. `C:/Users/Temiloluwa/API-SERVER-ACCESS.md` — GitHub PAT, Cloudflare token, DB id, URLs

**Hard rules:**
- Each release ships to its OWN GitHub repo named by version
  (v3.3 → `universal-api-server-v3.3`), with a CHANGELOG.md entry (newest first).
  The local folder always holds the newest code. Tag each release (`git tag vX.Y.Z`).
- Milestones get emailed to adebisitemiloluwa8@gmail.com (Gmail access works via the
  google-workspace skill's `scripts/google_api.py gmail send`).
- Additive-only changes to frozen modules (auth, api-keys, profile, admin, db items):
  new files/routes and event publishers only; never rewrite verified routes.
- `npx tsc --noEmit` clean + `wrangler deploy --dry-run` before every deploy.
- Temiloluwa has NO payment card (Nigeria). Everything must work on Cloudflare's free
  tier. If a feature needs the $5 Workers plan or a card, flag it — never block on it.
- Test against the LIVE worker
  (https://universal-api-server-v3.ecomadebisi8-94e.workers.dev), not localhost,
  following the v3.1 49-test pattern.
- Talk to him like a friend, not an assistant. He prefers ambitious, large-scale
  ideas. Answer his question first, wait for his GO before starting new work.

**Your immediate queue (in order):**
1. Write and run `tests/test-v3.3.mjs` against the live worker (spec in
   HANDOFF-v3.3.md section 3). Fix anything that fails.
2. Commit + tag `v3.3.0`, push snapshot to new repo `universal-api-server-v3.3`.
3. Add the 3.3.0 entry to CHANGELOG.md; realign UPGRADE.md per section 3 of the handoff.
4. Build the AI Gateway (v3.4) per `AI-MODELS.md`: Cloudflare Workers AI binding,
   `POST /api/v1/ai/chat` (streaming) + `/ai/embed` + `/ai/models`, API-key-only
   access with per-key daily quotas metered in D1, OpenAI-compatible `POST /v1/chat/completions`.
   Support uploading LoRA adapters from Hugging Face (the "my own model" path).
5. Then multi-app namespacing (v3.5), webhooks + Brevo email, DX polish (v3.6),
   and v4.0 platform work per UPGRADE.md.

**Current v3.3 reality (already deployed, verify before rebuilding anything):**
event bus + SSE `/api/v1/events` + JSON poll + `/api/v1/sync/changes`, event
publishers on all main mutations, login-500 hotfix (memory-first rate limit +
sampled logging), REALTIME_ENABLED kill switch.

Start by greeting him, confirming you read the handoff, and asking which queue item
to take first.
