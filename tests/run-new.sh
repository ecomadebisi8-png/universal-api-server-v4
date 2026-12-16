#!/usr/bin/env bash
# Focused run: temp build with the shield off → tests/test-new.mjs → production restored.
set -u
cd "$(dirname "$0")/.."
echo "==> deploying the temp build (Turnstile off)"
npx wrangler deploy --var TURNSTILE_ENABLED:"false" >/dev/null 2>&1
for i in 1 2 3 4 5; do
  sleep 8
  CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "https://universal-api-server-v4.ecomadebisi8-94e.workers.dev/api/v1/auth/register" -H "Content-Type: application/json" -d '{"email":"runnew@example.com","password":"TestPass-123"}')
  if [ "$CODE" = "201" ]; then break; fi
done
node tests/test-new.mjs
STATUS=$?
echo "==> restoring the production build"
npx wrangler deploy >/dev/null 2>&1
exit $STATUS
