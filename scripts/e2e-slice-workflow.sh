#!/usr/bin/env bash
# Slice-via-workflow e2e: actor delegates to BulkSliceWorkflow, poll to complete.
set -u
cd "$(dirname "$0")/.."
rm -rf e2e-slicewf-app
node dist/src/cli.js build examples/slice-workflow.still -o e2e-slicewf-app >/dev/null || { echo BUILD FAILED; exit 1; }
npx tsc -p e2e-slicewf-app/tsconfig.json --noEmit || { echo TYPECHECK FAILED; exit 1; }
echo "generated app typechecks OK"
PORT=8801
ROOT="$PWD"
pushd e2e-slicewf-app >/dev/null
npx wrangler dev --local --port $PORT --ip 127.0.0.1 > "$ROOT/e2e-slicewf-wrangler.log" 2>&1 &
echo $! > "$ROOT/e2e-slicewf.pid"
popd >/dev/null
cleanup() { kill "$(cat e2e-slicewf.pid 2>/dev/null)" 2>/dev/null; pkill -f "wrangler dev --local --port $PORT" 2>/dev/null; sleep 1; }
trap cleanup EXIT
for i in $(seq 1 40); do curl -s "http://127.0.0.1:$PORT/" >/dev/null 2>&1 && break; sleep 1; done

seq 1 250 | sed 's/^/line-/' > /tmp/still-lines.txt
RESP=$(curl -s -X POST --data-binary @/tmp/still-lines.txt "http://127.0.0.1:$PORT/bulk/inbox/event/email")
echo "delegate response: $RESP"
WFID=$(echo "$RESP" | python3 -c "import json,sys; print(json.load(sys.stdin)['workflowId'])") || { echo "SLICE WORKFLOW FAILED: no workflowId in response"; exit 1; }
echo "workflowId: $WFID"
ok=0
for i in $(seq 1 15); do
  sleep 1
  ST=$(curl -s "http://127.0.0.1:$PORT/__workflow/BULK_SLICE/$WFID")
  echo "attempt $i: $ST"
  case "$ST" in *'"status":"complete"'*) ok=1; break;; esac
done
if [ "$ok" -ne 1 ]; then echo "SLICE WORKFLOW FAILED: workflow never completed"; exit 1; fi
echo "SLICE WORKFLOW OK"
