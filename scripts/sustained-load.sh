#!/usr/bin/env bash
# Sustained-load profile: 60s per mode, throughput windows + workerd RSS samples.
# Usage: sustained-load.sh <appdir> <port> <url-template> <label>
set -u
cd "$(dirname "$0")/.."
DIR="$1"; PORT="$2"; URLT="$3"; LABEL="$4"
ROOT="$PWD"
pushd "$DIR" >/dev/null
npx wrangler dev --local --port "$PORT" --ip 127.0.0.1 > "$ROOT/sustained-$LABEL.log" 2>&1 &
SRVPID=$!
popd >/dev/null
cleanup() { kill "$SRVPID" 2>/dev/null; pkill -f "wrangler dev --local --port $PORT" 2>/dev/null; sleep 2; }
trap cleanup EXIT
for i in $(seq 1 60); do grep -q "Ready on" "$ROOT/sustained-$LABEL.log" 2>/dev/null && break; sleep 0.5; done

rss_sample() {
  local p
  p=$(pgrep -n workerd 2>/dev/null || true)
  if [ -n "$p" ]; then grep VmRSS /proc/$p/status 2>/dev/null | awk '{print $2"KB"}'; else echo "n/a"; fi
}

echo "== $LABEL rss at start: $(rss_sample) =="
curl -s -X POST "$(echo "$URLT" | sed 's/{i}/0/g')" >/dev/null
python3 scripts/sustained-load.py "$PORT" "$URLT" 60 25 "$LABEL-same-instance"
echo "== $LABEL rss after same-instance: $(rss_sample) =="
# Distributed: Still honors {i} instances; default JS ignores path segment (same DO) — label says so in output.
python3 scripts/sustained-load.py "$PORT" "$URLT" 60 25 "$LABEL-distributed-template"
echo "== $LABEL rss at end: $(rss_sample) =="
