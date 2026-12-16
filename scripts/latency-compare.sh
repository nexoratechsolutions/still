#!/usr/bin/env bash
# Head-to-head ping latency on real workerd (wrangler dev):
# Still-generated app vs competent hand-written JS Durable Object.
set -u
cd "$(dirname "$0")/.."
PIDS=()

boot() { # $1=appdir $2=port $3=logfile
  local dir="$1" port="$2" log="$3"
  # Fresh state per arm: accumulated .wrangler state slows repeated runs.
  rm -rf "$dir/.wrangler"
  (cd "$dir" && npx wrangler dev --local --port "$port" --ip 127.0.0.1 > "$OLDPWD/$log" 2>&1 & echo $! > "$OLDPWD/.bench.pid")
  PIDS+=("$(cat .bench.pid)")
  for i in $(seq 1 40); do
    curl -s "http://127.0.0.1:$port/" >/dev/null 2>&1 && return 0
    sleep 1
  done
  echo "BOOT FAILED $dir (see $log)"; return 1
}

measure() { # $1=label $2=url
  local label="$1"
  local url="$2"
  local out="/tmp/lat-${label}.txt"
  : > "$out"
  for i in $(seq 1 20); do
    curl -s -o /dev/null -w "%{time_total}\n" -X POST "$url" >> "$out"
  done
  echo "$label median_s=$(sort -n "$out" | sed -n '10p') min_s=$(sort -n "$out" | head -1)"
}

cleanup() {
  for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null; done
  pkill -f "wrangler dev --local --port 879" 2>/dev/null
  sleep 1
}
trap cleanup EXIT

echo "=== Still-generated ==="
boot e2e-app 8791 e2e-wrangler.log
measure still "http://127.0.0.1:8791/home/kitchen/event/ping"
cleanup; PIDS=()

echo "=== Hand-written JS baseline ==="
boot bench-default 8792 bench-wrangler.log
measure default "http://127.0.0.1:8792/event/ping"
cleanup; PIDS=()
trap - EXIT
echo "compare done"
