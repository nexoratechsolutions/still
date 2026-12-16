#!/usr/bin/env bash
# Auth + body-cap e2e: STILL_ACTOR_TOKEN gate and 8MiB Content-Length cap.
# Asserts every status code and exits non-zero on any mismatch.
set -u
cd "$(dirname "$0")/.."
[ -d e2e-app ] || node dist/src/cli.js build examples/e2e.still -o e2e-app >/dev/null || { echo BUILD FAILED; exit 1; }
PORT=8795
ROOT="$PWD"
pushd e2e-app >/dev/null
npx wrangler dev --local --port $PORT --ip 127.0.0.1 --var STILL_ACTOR_TOKEN:testsecret123 > "$ROOT/e2e-auth-wrangler.log" 2>&1 &
echo $! > "$ROOT/e2e-auth.pid"
popd >/dev/null
cleanup() { kill "$(cat e2e-auth.pid 2>/dev/null)" 2>/dev/null; pkill -f "wrangler dev --local --port $PORT" 2>/dev/null; sleep 1; }
trap cleanup EXIT
ready=0
for i in $(seq 1 40); do
  if curl -s "http://127.0.0.1:$PORT/" >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  echo "AUTH E2E FAILED: server not ready"
  tail -5 e2e-auth-wrangler.log 2>/dev/null
  exit 1
fi

code() { curl -s -o /dev/null -w "%{http_code}" "$@"; }
check() { # label expected actual
  if [ "$3" != "$2" ]; then
    echo "AUTH E2E FAILED: $1 expected $2 got $3"
    exit 1
  fi
  echo "$1 -> $3 (expect $2)"
}
check "no token"     401 "$(code -X POST http://127.0.0.1:$PORT/home/kitchen/event/ping)"
check "wrong token"  401 "$(code -X POST -H 'x-still-token: wrong' http://127.0.0.1:$PORT/home/kitchen/event/ping)"
check "header token" 200 "$(code -X POST -H 'x-still-token: testsecret123' http://127.0.0.1:$PORT/home/kitchen/event/ping)"
check "bearer token" 200 "$(code -X POST -H 'Authorization: Bearer testsecret123' http://127.0.0.1:$PORT/home/kitchen/event/ping)"
head -c 9000000 /dev/zero > /tmp/still-big.bin
check "9MiB body"    413 "$(code -X POST -H 'x-still-token: testsecret123' --data-binary @/tmp/still-big.bin http://127.0.0.1:$PORT/home/kitchen/event/ping)"
echo "AUTH + BODY CAP OK"
