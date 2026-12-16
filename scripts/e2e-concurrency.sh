#!/usr/bin/env bash
# Concurrent pings on one DO instance: all 20 must return 200 and the state
# must reflect a real lastSeen value. Exits non-zero on any failure.
set -u
cd "$(dirname "$0")/.."
[ -d e2e-app ] || node dist/src/cli.js build examples/e2e.still -o e2e-app >/dev/null || { echo BUILD FAILED; exit 1; }
PORT=8796
ROOT="$PWD"
pushd e2e-app >/dev/null
npx wrangler dev --local --port $PORT --ip 127.0.0.1 > "$ROOT/e2e-conc-wrangler.log" 2>&1 &
echo $! > "$ROOT/e2e-conc.pid"
popd >/dev/null
cleanup() { kill "$(cat e2e-conc.pid 2>/dev/null)" 2>/dev/null; pkill -f "wrangler dev --local --port $PORT" 2>/dev/null; sleep 1; }
trap cleanup EXIT
ready=0
for i in $(seq 1 40); do
  if curl -s "http://127.0.0.1:$PORT/" >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  echo "CONCURRENCY E2E FAILED: server not ready"
  tail -5 e2e-conc-wrangler.log 2>/dev/null
  exit 1
fi

rm -f /tmp/conc-codes.txt
pids=""
for i in $(seq 1 20); do
  (curl -s -o /dev/null -w "%{http_code}\n" -X POST "http://127.0.0.1:$PORT/home/kitchen/event/ping" >> /tmp/conc-codes.txt) &
  pids="$pids $!"
done
for p in $pids; do wait "$p"; done
echo "parallel ping codes:"; sort /tmp/conc-codes.txt | uniq -c
n=$(wc -l < /tmp/conc-codes.txt)
bad=$(grep -vc '^200$' /tmp/conc-codes.txt || true)
rm -f /tmp/conc-codes.txt
if [ "$n" -ne 20 ] || [ "$bad" -ne 0 ]; then
  echo "CONCURRENCY E2E FAILED: responses=$n non-200=$bad"
  exit 1
fi
STATE=$(curl -s "http://127.0.0.1:$PORT/home/kitchen/state")
echo "state after burst: $STATE"
LAST=$(printf '%s' "$STATE" | python3 -c 'import json,sys; print(json.load(sys.stdin)["state"]["lastSeen"])' 2>/dev/null || echo 0)
if [ "$LAST" -le 0 ] 2>/dev/null; then
  echo "CONCURRENCY E2E FAILED: lastSeen=$LAST"
  exit 1
fi
echo "notifications (expect none yet):"
curl -s "http://127.0.0.1:$PORT/home/kitchen/notifications"; echo
echo "CONCURRENCY OK: 20x200 lastSeen=$LAST"
