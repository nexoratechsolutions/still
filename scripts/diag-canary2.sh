#!/usr/bin/env bash
# Phase 5 Stage 8 Stage-D diagnostic — DO NOT RUN without explicit owner approval
# (see docs/PHASE5_STAGE8_PREFLIGHT.md). Executes ONLY the approved scope:
# deploy still-p5-canary2 (fresh name/namespace), capture wrangler tail
# BEFORE first ping, single ping, alarm smoke, journal probe, delete,
# verify absence. Any abort condition -> cleanup + exit 1, no retries.
set -u
cd "$(dirname "$0")/.."
if [ "${APPROVED:-}" != "1" ]; then
  echo "REFUSING: set APPROVED=1 only with explicit owner approval for Stage 5D scope (PHASE5_STAGE8_PREFLIGHT.md §approval)" >&2
  exit 2
fi
APP_DIR="${1:-/tmp/p5-canary2-build}"
URL="https://still-p5-canary2.pharma-pos-licence.workers.dev"
mkdir -p results/p5-stage8
TAIL_LOG="results/p5-stage8/tail-canary2.jsonl"
fail_cleanup() {
  echo "ABORT: $1" >&2
  kill "$TAILPID" 2>/dev/null
  sleep 1
  (cd "$APP_DIR" && npx wrangler delete --name still-p5-canary2 </dev/null >/dev/null 2>&1)
  sleep 2
  if npx wrangler deployments list --name still-p5-canary2 2>&1 | grep -qi "does not exist"; then
    echo "cleanup: still-p5-canary2 absent verified" >&2
  else
    echo "cleanup WARNING: absence NOT verified — check manually" >&2
  fi
  exit 1
}

echo "== deploy still-p5-canary2 (only mutation)"
(cd "$APP_DIR" && npx wrangler deploy) || fail_cleanup "deploy failed"

echo "== start tail (before first ping)"
timeout 240 npx wrangler tail still-p5-canary2 --format json > "$TAIL_LOG" 2>&1 &
TAILPID=$!
sleep 8

echo "== FIRST PING (single attempt)"
PING_OUT=$(curl -s -m 30 -w "\nHTTP %{http_code}" -X POST "$URL/home/kitchen/event/ping")
PING_CODE=$(printf '%s' "$PING_OUT" | tail -1 | awk '{print $NF}')
echo "$PING_OUT"
sleep 3
kill "$TAILPID" 2>/dev/null
wait "$TAILPID" 2>/dev/null
if [ "$PING_CODE" != "200" ]; then
  fail_cleanup "first ping HTTP $PING_CODE (see $TAIL_LOG)"
fi

echo "== alarm smoke (wait 3s, expect alert+escalate seq1,2 to [owner])"
sleep 3
curl -s -m 30 "$URL/home/kitchen/notifications?limit=1000" | tee results/p5-stage8/smoke-notifications.json | head -c 400; echo
echo "== journal probe (expect exit 0)"
node scripts/probe-journal-health.mjs --url "$URL" --actors home:owner --instance kitchen || fail_cleanup "probe exit nonzero"

echo "== cleanup: delete only still-p5-canary2"
(cd "$APP_DIR" && npx wrangler delete --name still-p5-canary2 </dev/null) || fail_cleanup "delete failed"
sleep 2
if npx wrangler deployments list --name still-p5-canary2 2>&1 | grep -qi "does not exist"; then
  echo "absence verified: still-p5-canary2 does not exist"
else
  echo "WARNING: absence NOT verified" >&2; exit 1
fi
echo "== sentinel untouched check"
npx wrangler deployments list --name still-sentinel 2>/dev/null | grep "Version(s)" | head -1
echo "DIAGNOSTIC COMPLETE"
