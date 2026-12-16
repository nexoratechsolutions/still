#!/usr/bin/env bash
# Cross-actor aggregate e2e (local workerd): 3 member instances push
# readings; the companion aggregate must converge to exact sum/count/mean/
# max/min, and survive a dev-server restart (persisted companion state).
# Duplicate/stale delta handling is proven at unit level (aggregate core);
# this script proves wiring + convergence + persistence end to end.
set -u
cd "$(dirname "$0")/.."
rm -rf e2e-agg-app
node dist/src/cli.js build examples/aggregate.still -o e2e-agg-app >/dev/null 2>&1 || { echo BUILD FAILED; exit 1; }
npx tsc -p e2e-agg-app/tsconfig.json --noEmit || { echo TYPECHECK FAILED; exit 1; }
echo "generated app typechecks OK"
PORT=8833
ROOT="$PWD"
boot() {
  pushd e2e-agg-app >/dev/null
  npx wrangler dev --local --port $PORT --ip 127.0.0.1 > "$ROOT/e2e-agg-wrangler.log" 2>&1 &
  echo $! > "$ROOT/e2e-agg.pid"
  popd >/dev/null
  for i in $(seq 1 40); do grep -q "Ready on" "$ROOT/e2e-agg-wrangler.log" 2>/dev/null && return 0; sleep 0.5; done
  echo "BOOT FAILED"; return 1
}
down() { kill "$(cat e2e-agg.pid 2>/dev/null)" 2>/dev/null; pkill -f "wrangler dev --local --port $PORT" 2>/dev/null; sleep 2; }
trap down EXIT
boot || exit 1

ping() { curl -s -X POST "http://127.0.0.1:$PORT/climate/$1/event/reading" >/dev/null; }
agg() { curl -s "http://127.0.0.1:$PORT/aggregate/climate/state"; }

ping room1; ping room1; ping room1   # tempC 200 -> 203
ping room2                            # tempC 200 -> 201
ping room3; ping room3                # tempC 200 -> 202
sleep 1
check_agg() { # json label
  echo "$1" | python3 -c '
import json,sys
d=json.load(sys.stdin)
f=d["fields"]["tempC"]
assert (f["sum"],f["count"],f["mean"],f["max"],f["min"]) == (606,3,202,203,201), f
assert f["watermarks"] == {"room1":4,"room2":2,"room3":3}, f["watermarks"]
' || { echo "AGGREGATE E2E FAILED ($2): $1"; exit 1; }
}
AGG1=$(agg)
echo "aggregate after readings: $AGG1"
check_agg "$AGG1" readings

boot2pid=$(cat e2e-agg.pid)
echo "--- restarting dev server (companion state must persist) ---"
down; trap - EXIT
boot || exit 1
sleep 1
AGG2=$(agg)
echo "aggregate after restart: $AGG2"
check_agg "$AGG2" restart

echo "AGGREGATE OK"
trap down EXIT
