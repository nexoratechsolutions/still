#!/usr/bin/env bash
# Specialized-backend e2e (local workerd): sentinel-Home-only shape built
# with --specialize: ping -> silence alarm fires at deadline -> notification
# journaled; bundle size printed for the record.
set -u
cd "$(dirname "$0")/.."
rm -rf e2e-spec-app
cat > /tmp/spec-home.still <<'EOF'
actor Home {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1s else alert after 2s escalate [owner];
}
EOF
node dist/src/cli.js build /tmp/spec-home.still -o e2e-spec-app --specialize --app-name still-spec-home >/dev/null 2>&1 || { echo BUILD FAILED; exit 1; }
npx tsc -p e2e-spec-app/tsconfig.json --noEmit || { echo TYPECHECK FAILED; exit 1; }
echo "generated specialized app typechecks OK"
echo "bundle: $(cd e2e-spec-app && npx wrangler deploy --dry-run 2>/dev/null | grep "Total Upload")"
PORT=8867
ROOT="$PWD"
pushd e2e-spec-app >/dev/null
npx wrangler dev --local --port $PORT --ip 127.0.0.1 > "$ROOT/e2e-spec-wrangler.log" 2>&1 &
echo $! > "$ROOT/e2e-spec.pid"
popd >/dev/null
cleanup() { kill "$(cat e2e-spec.pid 2>/dev/null)" 2>/dev/null; pkill -f "wrangler dev --local --port $PORT" 2>/dev/null; sleep 1; }
trap cleanup EXIT
for i in $(seq 1 40); do grep -q "Ready on" "$ROOT/e2e-spec-wrangler.log" 2>/dev/null && break; sleep 0.5; done

echo "--- ping (feeds watch) ---"
curl -s -X POST http://127.0.0.1:$PORT/home/kitchen/event/ping; echo
sleep 4
echo "--- notifications after silence (expect alert+escalate) ---"
NOTIF=$(curl -s http://127.0.0.1:$PORT/home/kitchen/notifications)
echo "$NOTIF" | head -c 500; echo
echo "$NOTIF" | python3 -c 'import json,sys; n=json.load(sys.stdin)["notifications"]; kinds={x.get("kind") for x in n}; assert "alert" in kinds and "escalate" in kinds, n' || { echo "SPECIALIZE E2E FAILED: missing alert/escalate"; exit 1; }
echo "--- state ---"
curl -s http://127.0.0.1:$PORT/home/kitchen/state; echo
echo "SPECIALIZE E2E OK"
