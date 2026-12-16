#!/usr/bin/env bash
# Area quorum e2e: 3 Home instances ping once, then silence.
# Expect exactly one area-outage notification from HomeAreaWatch.
set -u
cd "$(dirname "$0")/.."
rm -rf e2e-area-app
node dist/src/cli.js build examples/e2e.still -o e2e-area-app >/dev/null || { echo BUILD FAILED; exit 1; }
PORT=8794
ROOT="$PWD"
pushd e2e-area-app >/dev/null
npx wrangler dev --local --port $PORT --ip 127.0.0.1 > "$ROOT/e2e-area-wrangler.log" 2>&1 &
echo $! > "$ROOT/e2e-area.pid"
popd >/dev/null
cleanup() { kill "$(cat e2e-area.pid 2>/dev/null)" 2>/dev/null; pkill -f "wrangler dev --local --port $PORT" 2>/dev/null; sleep 1; }
trap cleanup EXIT
for i in $(seq 1 40); do curl -s "http://127.0.0.1:$PORT/" >/dev/null 2>&1 && break; sleep 1; done

for inst in kitchen shop flat; do
  curl -s -o /dev/null -w "ping $inst http=%{http_code}\n" -X POST "http://127.0.0.1:$PORT/home/$inst/event/ping"
done
echo "--- area state right after pings ---"
curl -s "http://127.0.0.1:$PORT/area/home/state"; echo
echo "--- waiting 4s for quorum silence (2s timeout) ---"
sleep 4
echo "--- area notifications (expect one area-outage) ---"
NOTIF=$(curl -s "http://127.0.0.1:$PORT/area/home/notifications")
echo "$NOTIF"; echo
echo "$NOTIF" | python3 -c 'import json,sys; n=json.load(sys.stdin)["notifications"]; assert len(n)==1 and n[0].get("kind")=="area-outage", n' || { echo "AREA E2E FAILED: expected exactly one area-outage notification"; exit 1; }
echo "--- area state after ---"
curl -s "http://127.0.0.1:$PORT/area/home/state"; echo
echo "AREA E2E OK"
