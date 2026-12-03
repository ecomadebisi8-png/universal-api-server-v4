# AI-MODELS.md — serving AI (incl. your own models) on Cloudflare, free

_Facts checked 2026-11-23 against Cloudflare docs + pricing pages. Written for the
v3.4 AI Gateway build and for Temiloluwa's question: "can I download a model from
Hugging Face and upload it to Cloudflare so the server uses it?"_

Short answer: **For fine-tuned models, yes — today, free. For arbitrary full model
weights, not yet self-serve — Cloudflare's bring-your-own-model is early access.**

---

## 1. The one path that works today: LoRA adapters

Workers AI supports **LoRA fine-tune adapters** (your trained weights loaded onto a
supported base model). This IS "download from Hugging Face → upload to Cloudflare".

- **Status:** open beta, **free during beta**
- **Bases supported:** `llama-2-7b-chat-hf`, `mistralai/Mistral-7B-Instruct-v0.2`,
  `google/gemma-2b-it`, `google/gemma-7b-it` (must NOT be quantized)
- **Files to upload:** exactly `adapter_config.json` + `adapter_model.safetensors`,
  adapter under 300MB, rank r ≤ 8 (up to 32), `model_type` in
  `{mistral, gemma, llama}`, up to ~100 adapters per account
- **Workflow:** train on Hugging Face (AutoTrain or your own script) → download the
  adapter → `wrangler ai finetune create @cf/meta-llama/llama-2-7b-chat-hf <name>`
  → upload both files via the finetune upload REST endpoint → run with
  `env.AI.run(finetuneName, ...)`
- **Gotcha:** a fine-tune's asset files can't be edited after upload — re-upload as a
  new fine-tune for changes.

## 2. What does NOT work yet: full custom weights

Cloudflare "bring your own model" (containerized via Replicate's Cog) is being rolled
out but is **early access / design-partner stage** — not something Temiloluwa can
self-serve today (and likely wants an enterprise/paid path). Plan for it later; the
catalog + LoRA cover us in the meantime.

## 3. Free-tier numbers (no card)

- **10,000 neurons/day** on BOTH free and paid plans; then $0.011 per 1,000 neurons
- Embedding tasks have a generous free allowance (~3,000/min class)
- Frontier models on the catalog require the paid plan for production use — the free
  10k neurons/day still applies to the open catalog models (Llama, Mistral, GLM,
  Gemma, gpt-oss, bge embeddings…)
- Binding: add `[ai] binding = "AI"` to wrangler.toml — works on free accounts the
  same way as the D1 binding

## 4. Alternatives for "any model, no upload"

| Path | How | Trade-off |
|---|---|---|
| Cloudflare AI Gateway + HuggingFace | Keep the model on HF, proxy through AI Gateway with an HF token as provider key | zero hosting, HF free tier rate limits |
| Own PC + Ollama + free Cloudflare Tunnel | Worker fetches `http://...trycloudflare.com` → home machine | zero cloud cost, PC must stay on |
| Replicate / other hosts | Host weights there, call via AI Gateway | needs card for Replicate |
| Workers + transformers.js (ONNX) | Small models (embeddings ~30MB, tiny classifiers) inside the Worker | free-plan CPU/memory limits; LLMs don't fit |

## 5. v3.4 AI Gateway design (what to build)

- `[ai] binding = "AI"` in wrangler.toml; secrets: none needed for catalog models,
  HF/Gateway keys only if we add providers
- `GET /api/v1/ai/models` — catalog listing + our fine-tunes
- `POST /api/v1/ai/chat` — messages in, streamed tokens out (SSE-compatible response)
- `POST /api/v1/ai/embed` — embeddings (bge-small class)
- `POST /v1/chat/completions` — OpenAI-compatible so any OpenAI SDK works against us
- **API-key-only access:** reuse existing `authOrApiKey` (X-API-Key). Per-key daily
  quota stored in D1 (`ai_usage` table: key_id, day, neurons, requests), enforced in
  middleware, 429 with `Retry-After` when exceeded. Owner keys can be exempt.
- Usage record per request (tokens/neurons in + out) → feeds admin analytics later
- Emit events: `ai.request`, `ai.quota_exceeded` on the v3.3 event bus (already built)

## 6. Useful commands

```bash
wrangler ai finetune create @cf/meta-llama/llama-2-7b-chat-hf my-adapter
wrangler ai finetune upload my-adapter adapter_config.json
wrangler ai finetune upload my-adapter adapter_model.safetensors
wrangler ai finetune list
```
