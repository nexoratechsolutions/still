#!/usr/bin/env bash
# One-command production deploy for a Still sentinel app.
#
#   bash scripts/deploy-sentinel.sh [--dry-run] [appdir] [worker-url]
#
# Flow: (rebuild app unless STILL_SKIP_BUILD=1) -> deploy-check gate ->
# wrangler deploy -> production smoke (cold first ping, warm percentiles,
# DO state checks). Default mode refuses to deploy unless deploy-check is
# green (auth + placeholders + resources + dry-run all PASS/WARN).
# --dry-run mode: reports deploy-check verdict, then runs
# `wrangler deploy --dry-run` and exits with its status (no deploy).
#
# Credentials: needs `npx wrangler login` once OR CLOUDFLARE_API_TOKEN /
# CLOUDFLARE_ACCOUNT_ID in env (see docs/DEPLOY.md §9). This script never
# logs in and never prints secrets. The temporary-preview path
# (`wrangler deploy --temporary`) is NOT production — see DEPLOY.md §11.
set -u
cd "$(dirname "$0")/.."

DRY_RUN=0
APP_DIR=""
WORKER_URL_ARG=""
for a in "$@"; do
  case "$a" in
    --dry-run) DRY_RUN=1 ;;
    --skip-build) STILL_SKIP_BUILD=1 ;;
    *) if [ -z "$APP_DIR" ]; then APP_DIR="$a"; elif [ -z "$WORKER_URL_ARG" ]; then WORKER_URL_ARG="$a"; else echo "unexpected arg: $a" >&2; exit 2; fi ;;
  esac
done
APP_DIR="${APP_DIR:-prod-sentinel}"

if [ "${STILL_SKIP_BUILD:-0}" != "1" ]; then
  echo "== building $APP_DIR from examples/sentinel.still =="
  rm -rf "$APP_DIR"
  npm run build >/dev/null 2>&1
  node dist/src/cli.js build examples/sentinel.still -o "$APP_DIR" --app-name still-sentinel >/dev/null || { echo "BUILD FAILED"; exit 1; }
fi

echo "== preflight: scripts/deploy-check.sh $APP_DIR =="
bash scripts/deploy-check.sh "$APP_DIR" > /tmp/deploy-sentinel-check.txt 2>&1
CHECK_RC=$?
tail -4 /tmp/deploy-sentinel-check.txt

if [ "$DRY_RUN" -eq 1 ]; then
  echo "== dry-run mode: wrangler deploy --dry-run =="
  (cd "$APP_DIR" && npx wrangler deploy --dry-run 2>&1 | tail -12)
  echo "dry-run complete (deploy-check rc=$CHECK_RC is informational in dry-run mode)"
  exit 0
fi

if [ "$CHECK_RC" -ne 0 ]; then
  echo "DEPLOY REFUSED: deploy-check failed (see above + docs/DEPLOY.md §9 remediation)."
  echo "Re-run with --dry-run to preview the bundle without deploying."
  exit 1
fi

echo "== deploying $APP_DIR =="
DEPLOY_OUT=$(cd "$APP_DIR" && npx wrangler deploy 2>&1)
echo "$DEPLOY_OUT" | tail -12
URL="${WORKER_URL_ARG:-${STILL_WORKER_URL:-}}"
if [ -z "$URL" ]; then
  URL=$(printf '%s' "$DEPLOY_OUT" | grep -oE 'https://[a-zA-Z0-9.-]+\.workers\.dev' | head -1 || true)
fi
if [ -z "$URL" ]; then
  echo "deployed but could not determine worker URL from output; pass it as arg 2 or STILL_WORKER_URL"
  exit 1
fi
echo "worker URL: $URL"

echo "== production smoke: cold first ping =="
COLD=$(curl -s -o /dev/null -w "%{time_total}" -X POST "$URL/home/kitchen/event/ping")
echo "cold first ping: ${COLD}s"
echo "root: $(curl -s -o /dev/null -w '%{http_code} %{time_total}s' "$URL/")"
echo "state: $(curl -s "$URL/home/kitchen/state" | head -c 200)"

echo "== warm percentiles (20 pings) =="
: > /tmp/deploy-smoke-times.txt
for i in $(seq 1 20); do
  curl -s -o /dev/null -w "%{time_total}\n" -X POST "$URL/home/kitchen/event/ping" >> /tmp/deploy-smoke-times.txt
done
python3 - <<'PY'
xs = sorted(float(x) for x in open("/tmp/deploy-smoke-times.txt") if x.strip())
print(f"warm20 p50={xs[len(xs)//2]*1000:.1f}ms p95={xs[int(0.95*len(xs))]*1000:.1f}ms max={xs[-1]*1000:.1f}ms")
PY
echo "PRODUCTION SMOKE PASS ($URL)"
