#!/usr/bin/env bash
# Run the full live test suite against a SHIELD-OFF build, then restore the
# production build. Why: since v4.7 the register/login/forgot endpoints are
# guarded by Cloudflare Turnstile, and a bot-driven test suite cannot solve
# the widget. Rather than weaken production with a bypass, the suite runs
# against a temporary deploy with TURNSTILE_ENABLED=false — the same pattern
# used to verify the v4.6 kill switches. Production ALWAYS ends up restored.
#
# The shield's ON behaviour is verified separately (CF test keys):
#   no token   → 400 turnstile_required
#   bad token  → 403 turnstile_failed
# and the one real browser proof is the console widget on the live site.
set -e
cd "$(dirname "$0")/.."

PROD_VARS=$(grep -E '^[A-Z_]+ = "' wrangler.toml | sed 's/ = /:/; s/"//g' | tr '\n' ' ')

echo "==> deploying a TEMP shield-off build for the suite"
npx wrangler deploy --var TURNSTILE_ENABLED:"false"
trap 'echo "==> restoring the production build"; npx wrangler deploy' EXIT

echo "==> running the suite"
node tests/test-v4.mjs