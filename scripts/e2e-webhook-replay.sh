#!/usr/bin/env bash
# Webhook durability e2e: alerts during receiver outage must replay on next wake.
set -u
cd "$(dirname "$0")/.."
rm -f /tmp/webhook-hits.jsonl /tmp/webhook-down
python3 scripts/webhook-receiver.py & RECV=$!
rm -rf e2e-webhook-app
node dist/src/cli.js build examples/e2e.still -o e2e-webhook-app >/dev/null || { echo BUILD FAILED; exit 1; }
PORT=8829
ROOT="$PWD"
pushd e2e-webhook-app >/dev/null
npx wrangler dev --local --port $PORT --ip 127.0.0.1 --var STILL_WEBHOOK_URL:http://127.0.0.1:8899/hook > "$ROOT/e2e-webhook-wrangler.log" 2>&1 &
echo $! > "$ROOT/e2e-webhook.pid"
popd >/dev/null
cleanup() {
  kill "$RECV" 2>/dev/null
  kill "$(cat e2e-webhook.pid 2>/dev/null)" 2>/dev/null
  pkill -f "wrangler dev --local --port $PORT" 2>/dev/null
  sleep 1
}
trap cleanup EXIT
for i in $(seq 1 40); do grep -q "Ready on" "$ROOT/e2e-webhook-wrangler.log" 2>/dev/null && break; sleep 0.5; done

hits() { curl -s http://127.0.0.1:8899/count; }

echo "--- episode 1: ping, silence 2s -> alert+escalate webhook ---"
curl -s -X POST "http://127.0.0.1:$PORT/home/kitchen/event/ping" >/dev/null
sleep 4
H1=$(hits)
echo "hits after episode1 (expect >=2: alert + escalate, plus optional repeat alert): $H1"
if [ "$H1" -lt 2 ] 2>/dev/null; then echo "WEBHOOK REPLAY FAILED: expected alert+escalate deliveries, got $H1"; exit 1; fi
python3 - <<'PY' || { echo "WEBHOOK REPLAY FAILED: episode1 bodies missing alert/escalate"; exit 1; }
import json
kinds = [json.loads(l)["kind"] for l in open("/tmp/webhook-hits.jsonl") if l.strip()]
assert "alert" in kinds and "escalate" in kinds, kinds
PY

echo "--- receiver down: episode 2 alerts must pend, not vanish ---"
touch /tmp/webhook-down
curl -s -X POST "http://127.0.0.1:$PORT/home/kitchen/event/ping" >/dev/null
sleep 4
H2=$(hits)
echo "hits while down (expect still $H1): $H2"
if [ "$H2" != "$H1" ]; then echo "WEBHOOK REPLAY FAILED: hits changed while receiver down ($H2 vs $H1)"; exit 1; fi

echo "--- receiver back: next ping wake replays pending ---"
rm -f /tmp/webhook-down
curl -s -X POST "http://127.0.0.1:$PORT/home/kitchen/event/ping" >/dev/null
sleep 3
H3=$(hits)
echo "hits after recovery ping (expect >= $((H1 + 2)): replayed pending + its own): $H3"
if [ "$H3" -lt $((H1 + 2)) ] 2>/dev/null; then echo "WEBHOOK REPLAY FAILED: pending alerts were not replayed (hits=$H3, before=$H1)"; exit 1; fi
echo "--- recorded webhook bodies ---"
cat /tmp/webhook-hits.jsonl 2>/dev/null | head -6
echo "WEBHOOK REPLAY OK"
