#!/usr/bin/env bash
# p50/p95/p99 latency + parallel throughput, Still vs hand-written JS DO.
# Sequential curls include loopback + wrangler-dev proxy (same for both arms).
set -u
cd "$(dirname "$0")/.."
node dist/src/cli.js build examples/e2e.still -o e2e-app >/dev/null

stats() { # $1=file $2=label
  python3 - "$1" "$2" <<'PY'
import sys
xs=sorted(float(x) for x in open(sys.argv[1]) if x.strip())
n=len(xs)
def pct(p): return xs[min(n-1,int(p*n))]
print(f"{sys.argv[2]}: n={n} p50={pct(0.5)*1000:.2f}ms p95={pct(0.95)*1000:.2f}ms p99={pct(0.99)*1000:.2f}ms max={xs[-1]*1000:.2f}ms mean={sum(xs)/n*1000:.2f}ms")
PY
}

run_arm() { # $1=dir $2=port $3=ping-url $4=label
  local dir="$1" port="$2" url="$3" label="$4" root="$PWD"
  pushd "$dir" >/dev/null
  npx wrangler dev --local --port "$port" --ip 127.0.0.1 > "$root/http-bench-$label.log" 2>&1 &
  local pid=$!
  popd >/dev/null
  for i in $(seq 1 40); do curl -s "http://127.0.0.1:$port/" >/dev/null 2>&1 && curl -s "http://127.0.0.1:$port/" >/dev/null 2>&1 && break; sleep 1; done
  echo "$label cold(first ping): $(curl -s -o /dev/null -w '%{time_total}' -X POST "$url")s"
  : > "/tmp/http-$label.txt"
  for i in $(seq 1 200); do curl -s -o /dev/null -w "%{time_total}\n" -X POST "$url" >> "/tmp/http-$label.txt"; done
  stats "/tmp/http-$label.txt" "$label warm200"
  local start end elapsed
  start=$(date +%s%N)
  for r in 1 2 3 4 5; do
    cpids=""
    for i in $(seq 1 20); do curl -s -o /dev/null -X POST "$url" & cpids="$cpids $!"; done
    for cp in $cpids; do wait "$cp"; done
  done
  end=$(date +%s%N)
  elapsed=$(( (end-start)/1000000 ))
  echo "$label parallel: 100 req in ${elapsed}ms = $(python3 -c "print(round(100000/$elapsed,1))") req/s"
  kill "$pid" 2>/dev/null
  pkill -f "wrangler dev --local --port $port" 2>/dev/null
  sleep 2
}

run_arm e2e-app 8798 "http://127.0.0.1:8798/home/kitchen/event/ping" still
run_arm bench-default 8799 "http://127.0.0.1:8799/event/ping" default
echo done
