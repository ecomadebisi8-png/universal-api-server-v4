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

echo "==> deploying a TEMP build for the suite: Turnstile off (bots can't solve it),\n     email delivery off (fake @example.com addresses would bounce and hurt the\n     Brevo sender reputation) + the dev OTP echo back on (the suite reads the\n     codes from responses). Production ALWAYS ends up restored."
npx wrangler deploy --var TURNSTILE_ENABLED:"false" --var EMAIL_DELIVERY_ENABLED:"false" --var DEV_OTP_ECHO:"true"
trap 'echo "==> restoring the production build"; npx wrangler deploy' EXIT

echo "==> running the suite"
node tests/test-v4.mjs