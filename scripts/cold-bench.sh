#!/usr/bin/env bash
# Cold first-ping measurement: boot wrangler dev, wait for "Ready on" in the
# log (no HTTP warm-up), then time the first actor ping (worker isolate +
# DO spawn + constructor). Median of N boots. Usage: cold-bench.sh <appdir> <port> <url> <label> [runs]
set -u
cd "$(dirname "$0")/.."
DIR="${1:?appdir}"; PORT="${2:?port}"; URL="${3:?url}"; LABEL="${4:?label}"; RUNS="${5:-5}"
OUT="/tmp/cold-$LABEL.txt"; : > "$OUT"
for r in $(seq 1 "$RUNS"); do
  pushd "$DIR" >/dev/null
  npx wrangler dev --local --port "$PORT" --ip 127.0.0.1 > "/tmp/cold-$LABEL.log" 2>&1 &
  SRVPID=$!
  popd >/dev/null
  for i in $(seq 1 60); do grep -q "Ready on" "/tmp/cold-$LABEL.log" 2>/dev/null && break; sleep 0.5; done
  T=$(curl -s -o /dev/null -w "%{time_total}" -X POST "$URL")
  echo "$T" >> "$OUT"
  kill "$SRVPID" 2>/dev/null; pkill -f "wrangler dev --local --port $PORT" 2>/dev/null; sleep 2
done
python3 - "$OUT" "$LABEL" <<'PY'
import sys
xs=sorted(float(x) for x in open(sys.argv[1]) if x.strip())
print(f"{sys.argv[2]} cold first-ping ms: {[round(x*1000,1) for x in xs]} median={xs[len(xs)//2]*1000:.1f}ms")
PY
