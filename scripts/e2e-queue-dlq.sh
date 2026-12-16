#!/usr/bin/env bash
# DLQ failure-path e2e: Worker handler always throws (injected hook) ->
# per-message retry() -> retries exhausted -> JOBS_DLQ -> DlqWatcher counts.
set -u
cd "$(dirname "$0")/.."
rm -rf e2e-dlq-app
node dist/src/cli.js build examples/queue-dlq.still -o e2e-dlq-app >/dev/null || { echo BUILD FAILED; exit 1; }
python3 - <<'PY'
import pathlib
# 1) Make Worker's run hook throw.
p = pathlib.Path("e2e-dlq-app/src/actors.ts")
s = p.read_text()
anchor = "  static readonly __stillConfig: ActorConfig = Worker_CONFIG;\n}"
method = """  static readonly __stillConfig: ActorConfig = Worker_CONFIG;
  protected override customAction(_name: string, _payload: string): void {
    throw new Error("boom: simulated handler failure");
  }
}"""
assert anchor in s, "Worker class anchor not found"
p.write_text(s.replace(anchor, method, 1))
# 2) Inject test-only producer route into the generated worker copy.
p = pathlib.Path("e2e-dlq-app/src/index.ts")
s = p.read_text()
# Stable anchor: the health route is always generated (the old area-comment
# anchor only exists for programs that declare an area, which made this
# injection a silent no-op and the test assert nothing).
anchor = '    if (parts[0] === "__health") return Response.json({ ok: true, still: 1 });'
inject = """    if (parts[0] === "__enqueue" && parts[1] && request.method === "POST") {
      const b = (env as unknown as Record<string, { send(m: unknown): Promise<void> }>)[decodeURIComponent(parts[1]).toUpperCase()];
      const body = await request.json().catch(() => null);
      await b!.send(body);
      return new Response("enqueued");
    }
"""
assert anchor in s, "health-route anchor not found"
p.write_text(s.replace(anchor, inject + anchor, 1))
print("patched copy: throwing hook + producer route")
PY
[[ $? -eq 0 ]] || { echo "INJECTION FAILED"; exit 1; }
npx tsc -p e2e-dlq-app/tsconfig.json --noEmit || { echo TYPECHECK FAILED; exit 1; }
echo "generated app typechecks OK"
PORT=8818
ROOT="$PWD"
pushd e2e-dlq-app >/dev/null
npx wrangler dev --local --port $PORT --ip 127.0.0.1 > "$ROOT/e2e-dlq-wrangler.log" 2>&1 &
echo $! > "$ROOT/e2e-dlq.pid"
popd >/dev/null
cleanup() { kill "$(cat e2e-dlq.pid 2>/dev/null)" 2>/dev/null; pkill -f "wrangler dev --local --port $PORT" 2>/dev/null; sleep 1; }
trap cleanup EXIT
for i in $(seq 1 40); do grep -q "Ready on" "$ROOT/e2e-dlq-wrangler.log" 2>/dev/null && break; sleep 0.5; done

for n in 1 2; do
  curl -s -X POST -H 'content-type: application/json' -d "{\"instance\":\"inbox\",\"body\":{\"n\":$n}}" "http://127.0.0.1:$PORT/__enqueue/JOBS"; echo " (msg $n)"
done
echo "--- polling DlqWatcher for dead-letter delivery (up to ~30s) ---"
ok=0
for i in $(seq 1 15); do
  sleep 2
  # DLQ messages retain the original body, so instance is still "inbox".
  ST=$(curl -s "http://127.0.0.1:$PORT/dlqwatcher/inbox/state")
  echo "attempt $i: $ST"
  case "$ST" in *'"dead":2'*) echo "DLQ DELIVERED: dead=2"; ok=1; break;; esac
done
if [ "$ok" -ne 1 ]; then echo "DLQ FAILED: dead letters never delivered"; exit 1; fi
echo "--- worker state (expect jobs=0, handler always threw) ---"
curl -s "http://127.0.0.1:$PORT/worker/inbox/state"; echo
