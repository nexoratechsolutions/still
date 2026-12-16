#!/usr/bin/env bash
# One-command live-Hyperdrive proof for Still.
#
#   bash scripts/deploy-hyperdrive.sh [--dry-run]
#
# Flow: build examples/hyperdrive-probe.still -> install pg + inject the
# SELECT-probe hook -> typecheck -> (real mode) create/find the Hyperdrive
# config for the origin -> patch its real id into wrangler.jsonc ->
# deploy-check gate -> deploy -> smoke (SELECT 1 through Hyperdrive,
# assert pgRows>=1). This is the production counterpart of the local
# Postgres proof in scripts/e2e-bindings-live.sh.
#
# Origin (real mode; pick one, never commit these):
#   STILL_PG_CONNECTION_STRING   e.g. postgres://user:pass@host:5432/db
#     -- or split vars: STILL_PG_HOST, STILL_PG_PORT (5432), STILL_PG_DATABASE,
#        STILL_PG_USER, STILL_PG_PASSWORD
#   STILL_HYPERDRIVE_ID          reuse an existing config id (skips create)
#   STILL_HYPERDRIVE_NAME        config name (default: still-pg-probe)
# The origin must be reachable FROM Cloudflare's edge (public host or
# tunnel/Access) — a localhost/private DB will create the config fine but
# every query will fail; that distinction is the smoke's job to report.
#
# Credentials: `npx wrangler login` once OR CLOUDFLARE_API_TOKEN /
# CLOUDFLARE_ACCOUNT_ID (docs/DEPLOY.md §9). Exit codes: 3 = not
# authenticated (nothing provisioned), 4 = no origin supplied.
# --dry-run works unauthenticated (build + inject + typecheck + bundle).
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

APP_DIR="${STILL_HD_APP_DIR:-prod-hd-app}"
HD_NAME="${STILL_HYPERDRIVE_NAME:-still-pg-probe}"
run_wr() { timeout 180 "$@" </dev/null 2>&1; }

echo "== building $APP_DIR from examples/hyperdrive-probe.still =="
rm -rf "$APP_DIR"
npm run build >/dev/null 2>&1 || { echo "BUILD FAILED (compiler build)"; exit 1; }
node dist/src/cli.js build examples/hyperdrive-probe.still -o "$APP_DIR" --app-name still-hd-probe >/dev/null \
  || { echo "BUILD FAILED (app build)"; exit 1; }

echo "== installing pg driver + injecting SELECT probe hook =="
(cd "$APP_DIR" && npm init -y >/dev/null 2>&1 && npm i pg >/dev/null 2>&1) || echo "WARNING: pg install failed"
cat > "$APP_DIR/src/pg.d.ts" <<'EOF'
declare module "pg" {
  export class Client {
    constructor(cfg: { connectionString: string });
    connect(): Promise<void>;
    query(sql: string): Promise<{ rows: { v: unknown }[] }>;
    end(): Promise<void>;
  }
}
EOF
python3 - "$APP_DIR" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1]) / "src" / "actors.ts"
s = p.read_text()
anchor = "  static readonly __stillConfig: ActorConfig = PgProbe_CONFIG;\n}"
method = """  static readonly __stillConfig: ActorConfig = PgProbe_CONFIG;
  protected override async customAction(name: string, _payload: string): Promise<void> {
    if (name !== "probe") return;
    try {
      const { Client } = await import("pg");
      const client = new Client({ connectionString: this.bindings.hyperdrive("PG").connectionString });
      await client.connect();
      const res = await client.query("SELECT 1 AS v");
      await client.end();
      this.engine.setField("pgRows", res.rows.length);
    } catch { this.engine.setField("pgRows", -2); }
  }
}"""
assert anchor in s, "anchor not found in generated actors.ts"
p.write_text(s.replace(anchor, method, 1))
print("injected hyperdrive probe hook")
PY
[ $? -eq 0 ] || { echo "INJECTION FAILED"; exit 1; }

echo "== typechecking generated app =="
npx tsc -p "$APP_DIR/tsconfig.json" --noEmit || { echo "TYPECHECK FAILED"; exit 1; }
echo "generated app typechecks OK"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "== dry-run: wrangler deploy --dry-run ($APP_DIR) =="
  (cd "$APP_DIR" && run_wr npx wrangler deploy --dry-run | tail -10)
  echo "dry-run complete. A real run would additionally:"
  echo "  1. refuse here (exit 3) if unauthenticated — see docs/DEPLOY.md §9"
  echo "  2. refuse here (exit 4) if no origin supplied (STILL_PG_CONNECTION_STRING or split STILL_PG_* vars, or STILL_HYPERDRIVE_ID)"
  echo "  3. create/reuse Hyperdrive config '$HD_NAME', patch its id into wrangler.jsonc"
  echo "  4. pass scripts/deploy-check.sh, deploy, smoke SELECT 1 (assert pgRows>=1)"
  exit 0
fi

# --- credentials gate ---
echo "== checking credentials (wrangler whoami) =="
WHO_OUT="$(cd "$APP_DIR" && run_wr npx wrangler whoami)"
if printf '%s' "$WHO_OUT" | grep -qi 'not authenticated'; then
  echo "BLOCKED (credentials): wrangler is not authenticated — nothing was provisioned or deployed."
  echo "Remediation: npx wrangler login   OR   export CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<account-id>"
  echo "Then re-run: bash scripts/deploy-hyperdrive.sh   (see docs/DEPLOY.md §9)"
  exit 3
fi

# --- origin gate ---
HD_ID="${STILL_HYPERDRIVE_ID:-}"
if [ -z "$HD_ID" ] && [ -z "${STILL_PG_CONNECTION_STRING:-}" ] && [ -z "${STILL_PG_HOST:-}" ]; then
  echo "BLOCKED (origin): no Hyperdrive origin supplied and no existing config id."
  echo "Supply one of:"
  echo "  STILL_PG_CONNECTION_STRING='postgres://user:pass@PUBLIC_HOST:5432/dbname'"
  echo "  STILL_PG_HOST + STILL_PG_DATABASE + STILL_PG_USER + STILL_PG_PASSWORD (+ STILL_PG_PORT, default 5432)"
  echo "  STILL_HYPERDRIVE_ID=<existing config id>"
  echo "The origin must be reachable from Cloudflare's edge (public host, tunnel, or Access) —"
  echo "localhost/private addresses create the config but fail every query (the smoke reports this)."
  exit 4
fi

# --- provision config (before deploy: placeholder ids fail preflight) ---
echo "== ensuring Hyperdrive config '$HD_NAME' =="
if [ -z "$HD_ID" ]; then
  LIST_OUT="$(cd "$APP_DIR" && run_wr npx wrangler hyperdrive list)"
  if printf '%s' "$LIST_OUT" | grep -qF "$HD_NAME"; then
    HD_ID="$(printf '%s' "$LIST_OUT" | python3 -c '
import re, sys
text = sys.stdin.read()
for line in text.splitlines():
    if sys.argv[1] in line:
        m = re.findall(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", line)
        if m: print(m[0]); break
' "$HD_NAME")"
    [ -n "$HD_ID" ] && echo "reusing existing config $HD_NAME ($HD_ID)" || echo "config $HD_NAME exists but id not parseable from list output; set STILL_HYPERDRIVE_ID explicitly"
  fi
fi
if [ -z "$HD_ID" ]; then
  if [ -n "${STILL_PG_CONNECTION_STRING:-}" ]; then
    echo "creating Hyperdrive config from STILL_PG_CONNECTION_STRING (value not printed)…"
    CREATE_OUT="$(cd "$APP_DIR" && timeout 120 npx wrangler hyperdrive create "$HD_NAME" --connection-string "$STILL_PG_CONNECTION_STRING" </dev/null 2>&1)"
  else
    echo "creating Hyperdrive config for ${STILL_PG_HOST}:${STILL_PG_PORT:-5432}/${STILL_PG_DATABASE} (password not printed)…"
    CREATE_OUT="$(cd "$APP_DIR" && timeout 120 npx wrangler hyperdrive create "$HD_NAME" --origin-host "$STILL_PG_HOST" --origin-port "${STILL_PG_PORT:-5432}" --database "$STILL_PG_DATABASE" --origin-user "$STILL_PG_USER" --origin-password "$STILL_PG_PASSWORD" </dev/null 2>&1)"
  fi
  HD_ID="$(printf '%s' "$CREATE_OUT" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1 || true)"
  if [ -z "$HD_ID" ]; then
    echo "PROVISIONING FAILED — create output tail:"
    printf '%s\n' "$CREATE_OUT" | tail -8 | sed -E 's#://([^:/@[:space:]"]+):[^@[:space:]"]+#://\1:[REDACTED]#g'
    exit 1
  fi
  echo "created config $HD_NAME ($HD_ID)"
fi

echo "== patching real Hyperdrive id into wrangler.jsonc =="
python3 - "$APP_DIR/wrangler.jsonc" "$HD_ID" <<'PY'
import json, re, sys
path, hd_id = sys.argv[1], sys.argv[2]
text = open(path).read()
clean = re.sub(r',(\s*[}\]])', r'\1', re.sub(r'//[^\n"]*', '', text))
cfg = json.loads(clean)
assert cfg.get("hyperdrive"), "no hyperdrive bindings in generated config"
cfg["hyperdrive"][0]["id"] = hd_id
open(path, "w").write(json.dumps(cfg, indent=2) + "\n")
print("patched hyperdrive id (binding PG)")
PY

# --- preflight, deploy, smoke ---
echo "== preflight: scripts/deploy-check.sh $APP_DIR =="
bash scripts/deploy-check.sh "$APP_DIR" > /tmp/deploy-hyperdrive-check.txt 2>&1
CHECK_RC=$?
tail -4 /tmp/deploy-hyperdrive-check.txt
if [ "$CHECK_RC" -ne 0 ]; then
  echo "DEPLOY REFUSED: deploy-check failed (see above + docs/DEPLOY.md §9 remediation)."
  exit 1
fi

echo "== deploying $APP_DIR =="
DEPLOY_OUT="$(cd "$APP_DIR" && run_wr npx wrangler deploy)"
echo "$DEPLOY_OUT" | tail -10
URL="${STILL_WORKER_URL:-}"
if [ -z "$URL" ]; then
  URL=$(printf '%s' "$DEPLOY_OUT" | grep -oE 'https://[a-zA-Z0-9.-]+\.workers\.dev' | head -1 || true)
fi
if [ -z "$URL" ]; then
  echo "deployed but could not determine worker URL; set STILL_WORKER_URL and smoke manually:"
  echo "  curl -s -X POST <url>/pgprobe/inst/event/ping ; curl -s <url>/pgprobe/inst/state"
  exit 1
fi

echo "== live smoke: SELECT 1 through Hyperdrive config '$HD_NAME' =="
ROWS=""
for attempt in 1 2 3; do
  curl -s -X POST "$URL/pgprobe/inst/event/ping" >/dev/null
  sleep 2
  STATE="$(curl -s "$URL/pgprobe/inst/state")"
  ROWS="$(printf '%s' "$STATE" | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("state", {}).get("pgRows", "?"))
except Exception: print("?")' 2>/dev/null)"
  echo "attempt $attempt: pgRows=$ROWS"
  case "$ROWS" in ([0-9]*) [ "$ROWS" -ge 1 ] 2>/dev/null && break ;; esac
done
case "$ROWS" in
  ([0-9]*) if [ "$ROWS" -ge 1 ]; then
    echo "LIVE HYPERDRIVE PASS: SELECT 1 returned $ROWS row(s) through config '$HD_NAME' at $URL"
    echo "Record in docs/COMPARISON.md + docs/PROGRESS.md. Cleanup: npx wrangler hyperdrive delete $HD_NAME (in $APP_DIR) when retiring."
    exit 0
  fi ;;
esac
echo "LIVE HYPERDRIVE SMOKE FAILED: pgRows='$ROWS' (state=-2 means the query errored — most likely the origin is not reachable from Cloudflare's edge; check host/port/firewall/tunnel). Full state: $STATE"
exit 1
