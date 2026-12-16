#!/usr/bin/env bash
# Workflows + Workers Assets e2e on local workerd.
#
# Builds examples/workflows-assets.still (a workflow binding and no Hyperdrive,
# so local boot needs no Postgres), checks that the asset route serves the
# generated index.html, then triggers the generated MIGRATE workflow and polls
# its status until it completes. Exits non-zero on any miss, so the verify gate
# and `run_e2e` can actually fail on it.
set -u
cd "$(dirname "$0")/.."
rm -rf e2e-wf-app
node dist/src/cli.js build examples/workflows-assets.still -o e2e-wf-app --assets >/dev/null || { echo BUILD FAILED; exit 1; }
npx tsc -p e2e-wf-app/tsconfig.json --noEmit || { echo TYPECHECK FAILED; exit 1; }
echo "generated app typechecks OK"
PORT=8797
ROOT="$PWD"
pushd e2e-wf-app >/dev/null
npx wrangler dev --local --port $PORT --ip 127.0.0.1 > "$ROOT/e2e-wf-wrangler.log" 2>&1 &
echo $! > "$ROOT/e2e-wf.pid"
popd >/dev/null
cleanup() { kill "$(cat e2e-wf.pid 2>/dev/null)" 2>/dev/null; pkill -f "wrangler dev --local --port $PORT" 2>/dev/null; sleep 1; }
trap cleanup EXIT

ready=0
for i in $(seq 1 40); do
  if curl -s -m 2 "http://127.0.0.1:$PORT/" >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
if [[ $ready -ne 1 ]]; then
  echo "WORKFLOWS E2E FAILED: local server never became ready"
  tail -5 e2e-wf-wrangler.log
  exit 1
fi

echo "--- GET / (assets) ---"
ASSET=$(curl -s -m 3 "http://127.0.0.1:$PORT/")
echo "$ASSET" | head -c 200; echo
case "$ASSET" in *"Still app"*) ;; *) echo "WORKFLOWS E2E FAILED: asset route did not serve index.html"; exit 1;; esac

echo "--- POST /__workflow/MIGRATE/run1 ---"
CREATE=$(curl -s -m 3 -X POST -H 'content-type: application/json' -d '{"job":1}' "http://127.0.0.1:$PORT/__workflow/MIGRATE/run1")
echo "$CREATE"
case "$CREATE" in *'"id":"run1"'*) ;; *) echo "WORKFLOWS E2E FAILED: workflow was not created"; exit 1;; esac

STATUS=""
for i in $(seq 1 10); do
  sleep 1
  STATUS=$(curl -s -m 3 "http://127.0.0.1:$PORT/__workflow/MIGRATE/run1")
  echo "--- GET /__workflow/MIGRATE/run1 (attempt $i) --- $STATUS"
  case "$STATUS" in *'"status":"complete"'*) break;; esac
done
case "$STATUS" in
  *'"status":"complete"'*) echo "WORKFLOWS E2E OK: asset served, workflow complete";;
  *) echo "WORKFLOWS E2E FAILED: workflow never completed"; exit 1;;
esac
