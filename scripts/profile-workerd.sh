#!/usr/bin/env bash
# Cold + sustained-concurrency profile for one app dir.
# Usage: profile-workerd.sh <appdir> <port> <url-template> <label>
# Cold: 5 boots; staged first-root (worker isolate) then first-ping (DO wake).
set -u
cd "$(dirname "$0")/.."
DIR="$1"; PORT="$2"; URLT="$3"; LABEL="$4"
ROOT="$PWD"
COLD="/tmp/profile-cold-$LABEL.txt"; : > "$COLD"

boot() {
  pushd "$DIR" >/dev/null
  npx wrangler dev --local --port "$PORT" --ip 127.0.0.1 > "$ROOT/profile-$LABEL.log" 2>&1 &
  SRVPID=$!
  popd >/dev/null
  for i in $(seq 1 60); do grep -q "Ready on" "$ROOT/profile-$LABEL.log" 2>/dev/null && break; sleep 0.5; done
}
kill_srv() { kill "$SRVPID" 2>/dev/null; pkill -f "wrangler dev --local --port $PORT" 2>/dev/null; sleep 2; }

echo "== $LABEL cold boots (root-first, ping-first seconds) =="
for r in 1 2 3 4 5; do
  boot
  TROOT=$(curl -s -o /dev/null -w "%{time_total}" "http://127.0.0.1:$PORT/")
  URL0=$(echo "$URLT" | sed 's/{i}/0/g')
  TPING=$(curl -s -o /dev/null -w "%{time_total}" -X POST "$URL0")
  echo "$TROOT $TPING" >> "$COLD"
  echo "boot $r root=$TROOT ping=$TPING"
  kill_srv
done
python3 - "$COLD" "$LABEL" <<'PY'
import sys
rows=[[float(x) for x in l.split()] for l in open(sys.argv[1]) if l.strip()]
roots=sorted(r[0] for r in rows); pings=sorted(r[1] for r in rows)
print(f"{sys.argv[2]} cold median root={roots[len(roots)//2]*1000:.1f}ms ping(after root)={pings[len(pings)//2]*1000:.1f}ms samples root={[round(x*1000,1) for x in roots]} ping={[round(x*1000,1) for x in pings]}")
PY

echo "== $LABEL sustained concurrency =="
boot
URL0=$(echo "$URLT" | sed 's/{i}/0/g')
curl -s -X POST "$URL0" >/dev/null
python3 scripts/conc-bench.py "$PORT" "$URLT" "$LABEL"
kill_srv
