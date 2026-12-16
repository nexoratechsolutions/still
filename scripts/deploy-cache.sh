#!/usr/bin/env bash
# One-command live Cache API proof for Still.
#
#   bash scripts/deploy-cache.sh [--dry-run]
#
# Flow: build examples/cache-probe.still (--bindings) -> inject put+match
# probe -> typecheck -> (real mode) attach custom domain route -> deploy
# -> smoke via https://<host>/... asserting hit=1. The Cache API does not
# serve *.workers.dev subdomains in production, hence the custom domain.
#
# Env:
#   STILL_CACHE_HOST   custom-domain hostname on a zone in this account
#                      (default: still-cache.irlify.de5.net). Deploying
#                      creates that one DNS record pointing at the probe
#                      worker; delete the worker to remove it.
#   STILL_CACHE_APP_DIR  app dir (default: prod-cache-app)
#
# Credentials: `npx wrangler login` once OR CLOUDFLARE_API_TOKEN /
# CLOUDFLARE_ACCOUNT_ID (docs/DEPLOY.md §9). Real mode without them exits
# 3 before touching DNS or deploying. --dry-run works unauthenticated.
set -u
cd "$(dirname "$0")/.."
export WRANGLER_HIDE_BANNER=true

DRY_RUN=0
for a in "$@"; do
  case "$a" in
    --dry-run) DRY_RUN=1 ;;
    *) echo "usage: $0 [--dry-run]" >&2; exit 2 ;;
  esac
done

APP_DIR="${STILL_CACHE_APP_DIR:-prod-cache-app}"
HOST="${STILL_CACHE_HOST:-still-cache.irlify.de5.net}"
run_wr() { timeout 180 "$@" </dev/null 2>&1; }

echo "== building $APP_DIR from examples/cache-probe.still (bindings forced on) =="
rm -rf "$APP_DIR"
npm run build >/dev/null 2>&1 || { echo "BUILD FAILED (compiler build)"; exit 1; }
node dist/src/cli.js build examples/cache-probe.still -o "$APP_DIR" --app-name still-cache-probe --bindings >/dev/null \
  || { echo "BUILD FAILED (app build)"; exit 1; }

echo "== injecting cache put+match probe hook =="
python3 - "$APP_DIR" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1]) / "src" / "actors.ts"
s = p.read_text()
anchor = "  static readonly __stillConfig: ActorConfig = CacheProbe_CONFIG;\n}"
method = """  static readonly __stillConfig: ActorConfig = CacheProbe_CONFIG;
  protected override async customAction(name: string, _payload: string): Promise<void> {
    if (name !== "probe") return;
    try {
      await this.bindings.cachePut("still-probe", "cached-value");
      const hit = await this.bindings.cacheMatch("still-probe");
      this.engine.setField("hit", hit === "cached-value" ? 1 : 0);
    } catch { this.engine.setField("hit", -2); }
  }
}"""
assert anchor in s, "anchor not found in generated actors.ts"
p.write_text(s.replace(anchor, method, 1))
print("injected cache probe hook")
PY
[ $? -eq 0 ] || { echo "INJECTION FAILED"; exit 1; }

echo "== attaching custom domain route $HOST =="
python3 - "$APP_DIR/wrangler.jsonc" "$HOST" <<'PY'
import json, re, sys
path, host = sys.argv[1], sys.argv[2]
text = open(path).read()
clean = re.sub(r',(\s*[}\]])', r'\1', re.sub(r'//[^\n"]*', '', text))
cfg = json.loads(clean)
cfg["routes"] = [{"pattern": host, "custom_domain": True}]
open(path, "w").write(json.dumps(cfg, indent=2) + "\n")
print(f"routes -> custom_domain {host}")
PY

echo "== typechecking generated app =="
npx tsc -p "$APP_DIR/tsconfig.json" --noEmit || { echo "TYPECHECK FAILED"; exit 1; }
echo "generated app typechecks OK"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "== dry-run: wrangler deploy --dry-run ($APP_DIR) =="
  (cd "$APP_DIR" && run_wr npx wrangler deploy --dry-run | tail -10)
  echo "dry-run complete. A real run would additionally:"
  echo "  1. refuse here (exit 3) if unauthenticated — see docs/DEPLOY.md §9"
  echo "  2. pass scripts/deploy-check.sh, then wrangler deploy (creates DNS for $HOST)"
  echo "  3. smoke POST https://$HOST/cacheprobe/inst/event/ping, assert state hit=1"
  exit 0
fi

echo "== checking credentials (wrangler whoami) =="
WHO_OUT="$(cd "$APP_DIR" && run_wr npx wrangler whoami)"
if printf '%s' "$WHO_OUT" | grep -qi 'not authenticated'; then
  echo "BLOCKED (credentials): wrangler is not authenticated — nothing was deployed and no DNS was touched."
  echo "Remediation: npx wrangler login   OR   export CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<account-id>"
  echo "Then re-run: bash scripts/deploy-cache.sh   (see docs/DEPLOY.md §9)"
  exit 3
fi

echo "== preflight: scripts/deploy-check.sh $APP_DIR =="
bash scripts/deploy-check.sh "$APP_DIR" > /tmp/deploy-cache-check.txt 2>&1
CHECK_RC=$?
tail -4 /tmp/deploy-cache-check.txt
if [ "$CHECK_RC" -ne 0 ]; then
  echo "DEPLOY REFUSED: deploy-check failed (see above + docs/DEPLOY.md §9 remediation)."
  exit 1
fi

echo "== deploying $APP_DIR (creates DNS $HOST -> probe worker) =="
DEPLOY_OUT="$(cd "$APP_DIR" && run_wr npx wrangler deploy)"
echo "$DEPLOY_OUT" | tail -12

echo "== live smoke: cache put+match via https://$HOST =="
# Fresh custom-domain records can lag in the local resolver while already
# resolving publicly (observed: VPS resolver empty for minutes, 1.1.1.1
# answered immediately). Fall back to --resolve with the 1.1.1.1 answer.
RESOLVE_ARG=""
IP="$(dig +short @1.1.1.1 "$HOST" 2>/dev/null | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | head -1 || true)"
[ -n "$IP" ] && RESOLVE_ARG="--resolve $HOST:443:$IP"
HIT=""
for attempt in 1 2 3 4 5; do
  curl -s -m 30 $RESOLVE_ARG -X POST "https://$HOST/cacheprobe/inst/event/ping" >/dev/null
  sleep 3
  STATE="$(curl -s -m 30 $RESOLVE_ARG "https://$HOST/cacheprobe/inst/state")"
  HIT="$(printf '%s' "$STATE" | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("state", {}).get("hit", "?"))
except Exception: print("?")' 2>/dev/null)"
  echo "attempt $attempt: hit=$HIT"
  [ "$HIT" = "1" ] && break
done
if [ "$HIT" = "1" ]; then
  echo "LIVE CACHE PASS: Cache API put+match round-trip hit=1 at https://$HOST"
  echo "Record in docs/COMPARISON.md + docs/PROGRESS.md."
  echo "Cleanup when retiring: (cd $APP_DIR && npx wrangler delete) — removes the worker and its custom-domain DNS."
  exit 0
fi
echo "LIVE CACHE SMOKE FAILED: hit='$HIT' (state=-2 means Cache API unavailable/errored on this hostname; -1 means hook never ran). Full state: $STATE"
exit 1
