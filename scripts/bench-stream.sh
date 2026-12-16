#!/usr/bin/env bash
# Streaming / body-ingest measurement on identical local rigs:
# Still-generated app (adapter collectStreamText, 8MiB cap) vs competent JS
# DO doing request.text() + same storage work. Payloads: 64KiB, 1MiB, 4MiB
# x 15 reps, sequential warm. Reports median per size per implementation.
# This measures body-ingest path cost (copies + DO work), NOT zero-copy
# networking in the abstract — Workers runtime owns transport; both sides
# materialize the body as text because the semantics need it.
set -u
cd "$(dirname "$0")/.."
PIDS=()
boot() {
  local dir="$1" port="$2" log="$3"
  (cd "$dir" && npx wrangler dev --local --port "$port" --ip 127.0.0.1 > "$OLDPWD/$log" 2>&1 & echo $! > "$OLDPWD/.stream.pid")
  PIDS+=("$(cat .stream.pid)")
  for i in $(seq 1 40); do grep -q "Ready on" "$log" 2>/dev/null && return 0; sleep 0.5; done
  echo "BOOT FAILED $dir"; exit 1
}
cleanup() { for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done; pkill -f "wrangler dev --local --port 886" 2>/dev/null; sleep 1; }
trap cleanup EXIT

boot e2e-app 8861 stream-still.log
boot bench-stream-js 8862 stream-js.log
# warm-up (isolate + DO spawn excluded from medians)
curl -s -X POST http://127.0.0.1:8861/home/kitchen/event/ping -d warm >/dev/null
curl -s -X POST http://127.0.0.1:8862/event/ping -d warm >/dev/null

python3 - <<'PY'
import json, time, urllib.request

def bench(label, url, size, reps=15):
    body = b"x" * size
    ts = []
    for _ in range(reps):
        req = urllib.request.Request(url, data=body, method="POST", headers={"User-Agent": "curl/8.5.0"})
        t0 = time.perf_counter()
        with urllib.request.urlopen(req, timeout=60) as r:
            r.read()
        ts.append((time.perf_counter() - t0) * 1000)
    ts.sort()
    return {"label": label, "bytes": size, "medianMs": round(ts[len(ts)//2], 2), "p95Ms": round(ts[int(0.95*len(ts))], 2), "minMs": round(ts[0], 2)}

out = {"rig": "local workerd loopback, sequential warm POSTs", "note": "Still adapter reads stream via collectStreamText (8MiB cap); JS baseline request.text() + put + setAlarm. Both materialize body as text (semantics require it); transport itself is runtime-owned.", "results": []}
for size in (64 * 1024, 1024 * 1024, 4 * 1024 * 1024):
    out["results"].append(bench("still", "http://127.0.0.1:8861/home/kitchen/event/ping", size))
    out["results"].append(bench("js-do-text", "http://127.0.0.1:8862/event/ping", size))
print(json.dumps(out, indent=2))
PY
