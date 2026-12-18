#!/bin/bash
# v4.9.0: focused RAG test — deploy a temp shield-off build, test, restore production.
set -u
cd "$(dirname "$0")/.."
echo "deploying a temp build with the Turnstile shield OFF…"
READY=0
for try in 1 2 3; do
  npx wrangler deploy --var TURNSTILE_ENABLED:"false" >/dev/null 2>&1 || echo "(deploy attempt $try failed — wrangler flakes once on this machine, retrying)"
  for i in 1 2 3 4 5 6; do
    sleep 8
    CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "https://universal-api-server-v4.ecomadebisi8-94e.workers.dev/api/v1/auth/register" \
      -H "Content-Type: application/json" -d '{"email":"boot'$RANDOM$RANDOM'@example.com","password":"TestPass-123"}')
    if [ "$CODE" = "201" ]; then READY=1; break; fi
  done
  [ "$READY" = "1" ] && break
done
if [ "$READY" != "1" ]; then
  echo "ABORT: the temp shield-off build never came up (register never answered 201)."
  echo "The suite would run against the WRONG build — restore production and retry."
  npx wrangler deploy >/dev/null 2>&1
  exit 1
fi
node tests/test-rag.mjs
STATUS=$?
echo ""
echo "restoring the production build (Turnstile back ON)…"
npx wrangler deploy >/dev/null 2>&1
sleep 8
exit $STATUS