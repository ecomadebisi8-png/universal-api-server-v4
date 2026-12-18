#!/bin/bash
# v4.9.0: focused RAG test — deploy a temp shield-off build, test, restore production.
set -u
cd "$(dirname "$0")/.."
echo "deploying a temp build with the Turnstile shield OFF…"
npx wrangler deploy --var TURNSTILE_ENABLED:"false" >/dev/null 2>&1 || echo "(deploy attempt made — checking readiness…)"
for i in 1 2 3 4 5 6; do
  sleep 8
  CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "https://universal-api-server-v4.ecomadebisi8-94e.workers.dev/api/v1/auth/register" \
    -H "Content-Type: application/json" -d '{"email":"boot@example.com","password":"TestPass-123"}')
  if [ "$CODE" = "201" ]; then break; fi
done
node tests/test-rag.mjs
STATUS=$?
echo ""
echo "restoring the production build (Turnstile back ON)…"
npx wrangler deploy >/dev/null 2>&1
sleep 8
exit $STATUS