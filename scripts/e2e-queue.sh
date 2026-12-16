#!/usr/bin/env bash
# Queue consumer e2e: producer route (test-only injection into the generated
# copy) -> local queue -> generated queue() handler -> actor DO state.
set -u
cd "$(dirname "$0")/.."
rm -rf e2e-queue-app
node dist/src/cli.js build examples/queue.still -o e2e-queue-app >/dev/null || { echo BUILD FAILED; exit 1; }
python3 - <<'PY'
import pathlib
p = pathlib.Path("e2e-queue-app/src/index.ts")
s = p.read_text()
# Stable anchor: the health route is always generated. The old
# /area/<actor>/... comment anchor only exists for programs that declare an
# area, so this injection silently no-opped and the test asserted nothing.
anchor = '    if (parts[0] === "__health") return Response.json({ ok: true, still: 1 });'
inject = """    if (parts[0] === "__enqueue" && parts[1] && request.method === "POST") {
      const b = (env as unknown as Record<string, { send(m: unknown): Promise<void> }>)[decodeURIComponent(parts[1]).toUpperCase()];
      const body = await request.json().catch(() => null);
      await b!.send(body);
      return new Response("enqueued");
    }
"""
assert anchor in s
p.write_text(s.replace(anchor, inject + anchor, 1))
print("injected test producer route")
PY
[[ $? -eq 0 ]] || { echo "INJECTION FAILED"; exit 1; }
npx tsc -p e2e-queue-app/tsconfig.json --noEmit || { echo TYPECHECK FAILED; exit 1; }
echo "generated app typechecks OK"
PORT=8808
ROOT="$PWD"
pushd e2e-queue-app >/dev/null
npx wrangler dev --local --port $PORT --ip 127.0.0.1 > "$ROOT/e2e-queue-wrangler.log" 2>&1 &
echo $! > "$ROOT/e2e-queue.pid"
popd >/dev/null
cleanup() { kill "$(cat e2e-queue.pid 2>/dev/null)" 2>/dev/null; pkill -f "wrangler dev --local --port $PORT" 2>/dev/null; sleep 1; }
trap cleanup EXIT
for i in $(seq 1 40); do grep -q "Ready on" "$ROOT/e2e-queue-wrangler.log" 2>/dev/null && break; sleep 0.5; done

for n in 1 2 3; do
  curl -s -X POST -H 'content-type: application/json' -d "{\"instance\":\"inbox\",\"body\":{\"n\":$n}}" "http://127.0.0.1:$PORT/__enqueue/JOBS"; echo " (msg $n)"
done
# Local queue delivery is asynchronous: poll instead of guessing a sleep, so
# the test reports red only when the batch never lands.
echo "state (expect jobs=3):"
STATE=""
for i in $(seq 1 30); do
  STATE=$(curl -s "http://127.0.0.1:$PORT/worker/inbox/state")
  case "$STATE" in *'"jobs":3'*) break;; esac
  sleep 1
done
echo "$STATE"
case "$STATE" in *'"jobs":3'*) echo "QUEUE CONSUMER OK: jobs=3";; *) echo "QUEUE CONSUMER FAILED: $STATE"; exit 1;; esac
