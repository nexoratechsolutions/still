#!/usr/bin/env bash
# Durable-effects e2e (local workerd): keyed producer sends are journaled +
# enveloped; the generated consumer dedupes by fx. Sending the same logical
# key twice must process the handler exactly once; a new key processes again.
# Crash-recovery of the intent journal is covered by unit tests (engine-level
# hard-kill simulation) — this script proves the workerd wiring end to end.
set -u
cd "$(dirname "$0")/.."
rm -rf e2e-fx-app
node dist/src/cli.js build examples/durable-fx.still -o e2e-fx-app >/dev/null || { echo BUILD FAILED; exit 1; }
python3 - <<'PY'
import pathlib
p = pathlib.Path("e2e-fx-app/src/actors.ts")
s = p.read_text()
anchor = "  static readonly __stillConfig: ActorConfig = Producer_CONFIG;\n}"
method = """  static readonly __stillConfig: ActorConfig = Producer_CONFIG;
  protected override async customAction(name: string, payload: string): Promise<void> {
    if (name !== "enqueue") return;
    await this.bindings.queue("JOBS").send({ instance: "worker", job: Number(payload) }, { key: `job:${payload}` });
  }
}"""
assert anchor in s, "anchor not found in generated actors.ts"
p.write_text(s.replace(anchor, method, 1))
print("injected producer hook")
PY
npx tsc -p e2e-fx-app/tsconfig.json --noEmit || { echo TYPECHECK FAILED; exit 1; }
echo "generated app typechecks OK"
PORT=8831
ROOT="$PWD"
pushd e2e-fx-app >/dev/null
npx wrangler dev --local --port $PORT --ip 127.0.0.1 > "$ROOT/e2e-fx-wrangler.log" 2>&1 &
echo $! > "$ROOT/e2e-fx.pid"
popd >/dev/null
cleanup() { kill "$(cat e2e-fx.pid 2>/dev/null)" 2>/dev/null; pkill -f "wrangler dev --local --port $PORT" 2>/dev/null; sleep 1; }
trap cleanup EXIT
for i in $(seq 1 40); do grep -q "Ready on" "$ROOT/e2e-fx-wrangler.log" 2>/dev/null && break; sleep 0.5; done

jobs() { curl -s http://127.0.0.1:$PORT/worker/worker/state | python3 -c 'import json,sys; print(json.load(sys.stdin)["state"]["jobs"])' 2>/dev/null || echo "?"; }
wait_jobs() { # $1 expected, $2 seconds budget
  local want="$1" tries=$(( $2 * 2 ))
  for i in $(seq 1 $tries); do [ "$(jobs)" = "$want" ] && return 0; sleep 0.5; done
  return 1
}

echo "--- ping producer job=7 (first send, key job:7) ---"
curl -s -X POST http://127.0.0.1:$PORT/producer/main/event/ping -d "7" >/dev/null
if wait_jobs 1 10; then echo "jobs=1 after first send (expected)"; else echo "DURABLE FX FAILED: timeout waiting jobs=1 (got $(jobs))"; exit 1; fi

echo "--- ping producer job=7 again (same key: must NOT re-send/process) ---"
curl -s -X POST http://127.0.0.1:$PORT/producer/main/event/ping -d "7" >/dev/null
sleep 4
J=$(jobs)
echo "jobs after duplicate key (expect still 1): $J"
if [ "$J" != "1" ]; then echo "DURABLE FX FAILED: duplicate key processed again (jobs=$J)"; exit 1; fi

echo "--- ping producer job=8 (new key) ---"
curl -s -X POST http://127.0.0.1:$PORT/producer/main/event/ping -d "8" >/dev/null
if wait_jobs 2 10; then echo "jobs=2 after new key (expected)"; else echo "DURABLE FX FAILED: timeout waiting jobs=2 (got $(jobs))"; exit 1; fi
echo "final consumer state: $(curl -s http://127.0.0.1:$PORT/worker/worker/state)"
echo "DURABLE FX OK"
