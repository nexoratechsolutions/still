#!/usr/bin/env bash
# End-to-end: build examples/e2e.still, boot with wrangler/workerd,
# ping once, then verify the DO alarm fires a silence alert (~2s later).
set -u
cd "$(dirname "$0")/.."
rm -rf e2e-app
node dist/src/cli.js build examples/e2e.still -o e2e-app >/dev/null || { echo "BUILD FAILED"; exit 1; }

PORT=8791
ROOT="$PWD"
pushd e2e-app >/dev/null
npx wrangler dev --local --port $PORT --ip 127.0.0.1 > "$ROOT/e2e-wrangler.log" 2>&1 &
echo $! > "$ROOT/e2e.pid"
popd >/dev/null
cleanup() { kill "$(cat e2e.pid)" 2>/dev/null; pkill -f "wrangler dev --local --port $PORT" 2>/dev/null; }
trap cleanup EXIT

START=$(node -e 'console.log(Date.now())')
for i in $(seq 1 40); do
  if curl -s "http://127.0.0.1:$PORT/" >/dev/null 2>&1; then break; fi
  sleep 1
done
END=$(node -e 'console.log(Date.now())')
echo "boot_ms=$((END-START))"

echo "--- ping (latency x5) ---"
for i in 1 2 3 4 5; do
  curl -s -o /dev/null -w "ping http=%{http_code} time_total=%{time_total}s\n" -X POST "http://127.0.0.1:$PORT/home/kitchen/event/ping"
done

echo "--- state right after ping ---"
curl -s "http://127.0.0.1:$PORT/home/kitchen/state"; echo

echo "--- waiting 4s for the alarm (2s silence timeout) ---"
sleep 4

echo "--- notifications (expect alert + escalate) ---"
NOTIF=$(curl -s "http://127.0.0.1:$PORT/home/kitchen/notifications")
echo "$NOTIF"; echo
echo "$NOTIF" | python3 -c 'import json,sys; n=json.load(sys.stdin)["notifications"]; kinds={x.get("kind") for x in n}; assert "alert" in kinds and "escalate" in kinds, n' || { echo "E2E FAILED: missing alert/escalate"; exit 1; }
echo "E2E OK"
