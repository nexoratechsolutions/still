#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# E2E steps must be able to fail the gate. Piping `bash script | grep ...`
# swallowed both the script's exit status and a missing marker, so a broken
# e2e looked green. run_e2e captures the output, requires the marker, and
# only then echoes the matching lines.
run_e2e() {
  local script="$1" pattern="$2" label="$3" out
  if ! out=$(bash "$script" 2>&1); then
    echo "FAIL $label: script exited non-zero"
    echo "$out" | tail -25
    exit 1
  fi
  if ! grep -qF "$pattern" <<<"$out"; then
    echo "FAIL $label: expected literal '$pattern' in the output"
    echo "$out" | tail -25
    exit 1
  fi
  echo "$out" | grep -m 8 -F "$pattern"
  echo "PASS $label"
}
echo "== TESTS =="
npm test 2>&1 | tail -6
echo "== EXAMPLE BUILD (typecheck generated app) =="
rm -rf demo-app
npm run build:example 2>&1 | tail -4
echo "== CHECK ALL EXAMPLES =="
for f in examples/sentinel.still examples/calc.still examples/bulk.still examples/pipeline.still examples/bindings.still examples/workflows-assets.still; do
  node dist/src/cli.js check "$f" >/dev/null && echo "OK $f"
done
echo "== CHECK --json (editor/LSP path) =="
node dist/src/cli.js check examples/sentinel.still --json | python3 -c "import json,sys; d=json.load(sys.stdin); print('actors:',d['actors'],'errors:',sum(1 for x in d['diagnostics'] if x['severity']=='error'))"
echo "== FUZZ (5000 mutations, 0 internal errors required) =="
node scripts/fuzz.mjs | python3 -c "import json,sys; d=json.load(sys.stdin); assert d['internalErrors']==0, d; print('fuzz iterations:',d['iterations'],'internalErrors:',d['internalErrors'],'cleanDiagnosticFailures:',d['cleanDiagnosticFailures'])"
echo "== FUZZ2 (multi-source 10k mutations + parseDueText 5k) =="
node scripts/fuzz2.mjs | python3 -c "import json,sys; d=json.load(sys.stdin); assert d['verdict']=='GREEN' and d['internalErrors']==0 and d['parseDueFuzzBad']==0 and d['failuresTotal']==0, d; print('fuzz2 verdict:',d['verdict'],'iterations:',d['iterations'],'internalErrors:',d['internalErrors'],'parseDueBad:',d['parseDueFuzzBad'])"
echo "== SOAK (30 days x 60 actors simulated) =="
node scripts/soak.mjs | tail -3
echo "== PHI SOAK (false positives vs detection delay) =="
node scripts/phi-soak.mjs | python3 -c "import json,sys; d=json.load(sys.stdin); [print(k, v) for k,v in d['arms'].items()]"
echo "== E2E (workerd: ping -> alarm -> notifications) =="
run_e2e scripts/e2e.sh "E2E OK" "workerd e2e"
echo "== AREA QUORUM E2E (3 instances silent -> one area-outage) =="
run_e2e scripts/e2e-area.sh "AREA E2E OK" "area quorum e2e"
echo "== AUTH + BODY CAP E2E (401/401/200/200/413 expected) =="
run_e2e scripts/e2e-auth.sh "AUTH + BODY CAP OK" "auth + body cap e2e"
echo "== CONCURRENCY E2E (20 parallel pings, one DO instance) =="
run_e2e scripts/e2e-concurrency.sh "CONCURRENCY OK" "concurrency e2e"
echo "== SLICE WORKFLOW BACKEND E2E + A/B BENCH =="
run_e2e scripts/e2e-slice-workflow.sh "SLICE WORKFLOW OK" "slice workflow e2e"
node scripts/slice-bench.mjs | python3 -c "import json,sys; d=json.load(sys.stdin); print('DO invocations:',d['doAlarmBackend']['invocations'],'WF steps:',d['workflowBackend']['steps'])" 
echo "== QUEUE CONSUMER E2E (3 msgs -> actor state jobs=3) =="
run_e2e scripts/e2e-queue.sh "QUEUE CONSUMER OK" "queue consumer e2e"
echo "== QUEUE DLQ E2E (handler always throws -> retries -> DLQ dead=2) =="
run_e2e scripts/e2e-queue-dlq.sh "DLQ DELIVERED" "queue dlq e2e"
echo "== DURABLE FX E2E (keyed send deduped: jobs 1 -> dup key stays 1 -> new key 2) =="
run_e2e scripts/e2e-durable-fx.sh "DURABLE FX OK" "durable fx e2e"
echo "== AGGREGATE E2E (3 members -> exact sum/mean/max/min; persists across restart) =="
run_e2e scripts/e2e-aggregate.sh "AGGREGATE OK" "aggregate e2e"
echo "== SPECIALIZE E2E (generated minimal backend: ping -> exact-deadline alert) =="
run_e2e scripts/e2e-specialize.sh "SPECIALIZE E2E OK" "specialize e2e"
echo "== WEBHOOK REPLAY E2E (receiver outage -> pending alerts replay on wake) =="
run_e2e scripts/e2e-webhook-replay.sh "WEBHOOK REPLAY OK" "webhook replay e2e" 
echo "== BINDINGS LIVE E2E (Hyperdrive local ok; Vectorize local = documented -2 limit) =="
run_e2e scripts/e2e-bindings-live.sh "BINDINGS LIVE OK" "bindings live e2e"
echo "== WORKFLOWS + ASSETS E2E (local instance completes, asset served) =="
run_e2e scripts/e2e-workflows.sh "WORKFLOWS E2E OK" "workflows + assets e2e"
echo "== LITE VARIANT (feature-eliminated bundle, cold boots) =="
rm -rf e2e-lite-app
node dist/src/cli.js build examples/e2e.still -o e2e-lite-app --no-ai --no-bindings >/dev/null
npx tsc -p e2e-lite-app/tsconfig.json --noEmit && echo "lite app typechecks OK"
bash scripts/cold-bench.sh e2e-lite-app 8806 "http://127.0.0.1:8806/home/kitchen/event/ping" still-lite-verify 3 2>&1 | tail -1
echo "== LATENCY HEAD-TO-HEAD (workerd, 20 curls median) =="
bash scripts/latency-compare.sh 2>&1
echo "== QUOTA SCENARIOS + MICROBENCH =="
node scripts/compare.mjs >/dev/null && python3 - <<'PY'
import json
d=json.load(open("comparison-results.json"))
print("deadline30d cronPolls:",d["scenarios"]["deadline-reminders-30d"]["cronPollingInvocations"],"stillAlarms:",d["scenarios"]["deadline-reminders-30d"]["stillAlarmInvocations"])
print("hotCounter naiveWrites:",d["scenarios"]["hot-counter-writes-per-day"]["naiveKvWrites"],"batched:",d["scenarios"]["hot-counter-writes-per-day"]["stillBatchedSinkWrites"])
print("ping us/event:",d["still"]["pingEvent"]["usPerEvent"],"alarm noop us:",d["still"]["alarmNoop"]["usPerCall"])
print("cli check:",d["still"]["cliCheck"],"| penelope check:",d["penelope"]["cliCheck"] if d["penelope"] else None)
print("sizes:",d["sizes"])
PY
echo "== PERF AUDIT HARNESS =="
node scripts/perf-audit.mjs 2>&1 | grep -m 6 -E '"usPerOp"|"opsPerSec"'
echo "== PERF2 TEAM HARNESS (quick mode) =="
node scripts/perf2.mjs --quick --no-cpu-prof 2>/dev/null | python3 -c "import json,sys; d=json.load(sys.stdin); b=d['benches']; print('ping us/op:', b.get('a_pingHandleEvent',{}).get('usPerOp'), '| invalidation us/op:', b.get('b1_pingPlusInvalidationOnly',{}).get('usPerOp'))"
echo "== PERF GATE (bundle bytes + perf2 µs regression assertions) =="
node scripts/perf-gate.mjs 2>/dev/null | grep -E "PASS|FAIL|PERF GATE"
echo "== BREAKTHROUGH PROOF BENCHES (fx boundaries / aggregate workload / cert proof) =="
node scripts/bench-durable-fx-boundaries.mjs 2>/dev/null | python3 -c "import json,sys; d=json.load(sys.stdin); print('fx boundaries:', d['verdict'])"
node scripts/bench-aggregate-workload.mjs | python3 -c "import json,sys; d=json.load(sys.stdin); print('aggregate rpcs still/ts-fanout:', d['models']['stillIncremental']['rpcs'], '/', d['models']['tsFanout']['rpcs'], '| equivalent:', d['equivalence']['allEqual'])"
node scripts/bench-cert-proof.mjs 2>/dev/null | python3 -c "import json,sys; d=json.load(sys.stdin); print('cert proof:', d['verdict'])"
echo "== WASM KERNEL (JS vs AssemblyScript) =="
node bench-wasm/bench.mjs
echo "== DEPLOY DRY-RUN (generated app bundles for Cloudflare) =="
(cd demo-app && npx wrangler deploy --dry-run 2>&1 | grep -E "Total Upload|env\." )
echo "== VECTORIZE DEPLOY DRY-RUN (build+inject+typecheck+bundle; live path credential-gated) =="
bash scripts/deploy-vectorize.sh --dry-run 2>&1 | grep -E "Total Upload|env\.INDEX|typechecks OK|dry-run complete"
echo "== HYPERDRIVE DEPLOY DRY-RUN (build+inject+typecheck+bundle; origin gate exit-4 path exercised separately) =="
bash scripts/deploy-hyperdrive.sh --dry-run 2>&1 | grep -E "Total Upload|env\.PG|typechecks OK|dry-run complete"
echo "== CACHE DEPLOY DRY-RUN (build+inject+typecheck+bundle; live proof via custom domain) =="
bash scripts/deploy-cache.sh --dry-run 2>&1 | grep -E "Total Upload|env\.CACHEPROBE|typechecks OK|dry-run complete"
echo "== DONE =="
