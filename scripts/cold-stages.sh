#!/usr/bin/env bash
# Staged cold profile: root (worker isolate) -> first ping (DO wake+event)
# -> /state trace (ctorToInit / initToSync / firstEvent from inside the DO).
# Usage: cold-stages.sh <appdir> <port> <label>
set -u
cd "$(dirname "$0")/.."
DIR="$1"; PORT="$2"; LABEL="$3"
ROOT="$PWD"
OUT="/tmp/cold-stages-$LABEL.jsonl"; : > "$OUT"
for r in 1 2 3 4 5; do
  pushd "$DIR" >/dev/null
  npx wrangler dev --local --port "$PORT" --ip 127.0.0.1 --var STILL_COLD_TRACE:1 > "$ROOT/cold-stages-$LABEL.log" 2>&1 &
  SRVPID=$!
  popd >/dev/null
  for i in $(seq 1 60); do grep -q "Ready on" "$ROOT/cold-stages-$LABEL.log" 2>/dev/null && break; sleep 0.5; done
  TROOT=$(curl -s -o /dev/null -w "%{time_total}" "http://127.0.0.1:$PORT/")
  TPING=$(curl -s -o /dev/null -w "%{time_total}" -X POST "http://127.0.0.1:$PORT/home/kitchen/event/ping")
  TRACE=$(curl -s "http://127.0.0.1:$PORT/home/kitchen/state")
  echo "{\"boot\":$r,\"root\":$TROOT,\"ping\":$TPING,\"state\":$TRACE}" >> "$OUT"
  kill "$SRVPID" 2>/dev/null; pkill -f "wrangler dev --local --port $PORT" 2>/dev/null; sleep 2
done
python3 - "$OUT" "$LABEL" <<'PY'
import json, sys
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
def med(xs):
    xs = sorted(xs); return xs[len(xs)//2] * 1000
roots = [r["root"] for r in rows]
pings = [r["ping"] for r in rows]
stages = {}
for r in rows:
    tr = (r.get("state") or {}).get("trace") or {}
    for k, v in tr.items():
        stages.setdefault(k, []).append(v)
print(f"{sys.argv[2]}: root median {med(roots):.1f}ms | first-ping median {med(pings):.1f}ms")
for k in sorted(stages):
    vs = sorted(stages[k])
    print(f"  {k}: median {vs[len(vs)//2]:.3f}ms samples {[round(x,2) for x in vs]}")
PY
