#!/usr/bin/env bash
# One-command live-Vectorize deploy for Still.
#
#   bash scripts/deploy-vectorize.sh [--dry-run]
#
# Flow: build examples/vectorize-probe.still -> inject the probe hook ->
# typecheck -> (real mode) provision the Vectorize index if missing ->
# deploy-check gate -> wrangler deploy -> live smoke (upsert + query,
# assert hits>=1). This exists because a Vectorize deploy FAILS with
# error 10159 when the index does not pre-exist (docs/DEPLOY.md §11):
# provisioning must happen before deploy, in the same command.
#
# Env overrides (real-mode provisioning):
#   STILL_VECTORIZE_INDEX        index name        (default: still-vec-probe)
#   STILL_VECTORIZE_DIMENSIONS   vector dimensions (default: 32 — the
#                                platform minimum, range [32, 1536]; the
#                                injected probe upserts/queries a unit
#                                vector of exactly this length)
#   STILL_VECTORIZE_METRIC       cosine|euclidean|dot-product (default: cosine)
#   STILL_VECTORIZE_PRESET       e.g. @cf/baai/bge-small-en-v1.5 — alternative
#                                to dimensions/metric; set DIMENSIONS to the
#                                preset's width too, or the probe upsert is
#                                rejected on dimension mismatch.
#   STILL_VEC_APP_DIR            app dir           (default: prod-vec-app)
#   STILL_SKIP_BUILD=1           reuse an existing app dir as-is
#
# Credentials: needs `npx wrangler login` once OR CLOUDFLARE_API_TOKEN /
# CLOUDFLARE_ACCOUNT_ID in env (docs/DEPLOY.md §9). Without them the script
# refuses BEFORE provisioning anything (exit 3, "BLOCKED (credentials)").
# --dry-run works unauthenticated: build + inject + typecheck +
# `wrangler deploy --dry-run`, then prints what the real run would do.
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

APP_DIR="${STILL_VEC_APP_DIR:-prod-vec-app}"
INDEX_NAME="${STILL_VECTORIZE_INDEX:-still-vec-probe}"
DIMENSIONS="${STILL_VECTORIZE_DIMENSIONS:-32}"
METRIC="${STILL_VECTORIZE_METRIC:-cosine}"
PRESET="${STILL_VECTORIZE_PRESET:-}"

run_wr() { timeout 120 "$@" </dev/null 2>&1; }

# ---------------------------------------------------------------------------
# Build + inject + typecheck (runs in both modes)
# ---------------------------------------------------------------------------
if [ "${STILL_SKIP_BUILD:-0}" != "1" ]; then
  echo "== building $APP_DIR from examples/vectorize-probe.still =="
  rm -rf "$APP_DIR"
  npm run build >/dev/null 2>&1 || { echo "BUILD FAILED (compiler build)"; exit 1; }
  node dist/src/cli.js build examples/vectorize-probe.still -o "$APP_DIR" --app-name still-vec-probe >/dev/null \
    || { echo "BUILD FAILED (app build)"; exit 1; }

  echo "== injecting probe hook (upsert + query; hits>=1 proves the live index) =="
  python3 - "$APP_DIR" "$INDEX_NAME" "$DIMENSIONS" <<'PY'
import pathlib, re, sys
app = pathlib.Path(sys.argv[1]); index = sys.argv[2]; dims = sys.argv[3]
p = app / "src" / "actors.ts"
s = p.read_text()
anchor = "  static readonly __stillConfig: ActorConfig = VecProbe_CONFIG;\n}"
method = """  static readonly __stillConfig: ActorConfig = VecProbe_CONFIG;
  protected override async customAction(name: string, _payload: string): Promise<void> {
    if (name !== "probe") return;
    try {
      const idx = this.bindings.vectorize("INDEX");
      const v = Array.from({ length: __DIMS__ }, (_, i) => (i === 0 ? 1 : 0));
      await idx.upsert([{ id: "still-probe", values: v, metadata: { src: "still-deploy-vectorize" } }]);
      const m = await idx.query(v, { topK: 1 });
      this.engine.setField("hits", m.length);
    } catch { this.engine.setField("hits", -2); }
  }
}""".replace("__DIMS__", dims)
assert anchor in s, "anchor not found in generated actors.ts"
p.write_text(s.replace(anchor, method, 1))

# Point the generated binding at the (possibly custom) index name.
cfg = app / "wrangler.jsonc"
text = cfg.read_text()
new, n = re.subn(r'"index_name"\s*:\s*"[^"]*"', f'"index_name": "{index}"', text, count=1)
assert n == 1, "index_name not found in wrangler.jsonc"
cfg.write_text(new)
print(f"injected probe hook; index_name -> {index}")
PY
  [ $? -eq 0 ] || { echo "INJECTION FAILED"; exit 1; }
else
  echo "== STILL_SKIP_BUILD=1: reusing $APP_DIR as-is =="
fi

echo "== typechecking generated app =="
npx tsc -p "$APP_DIR/tsconfig.json" --noEmit || { echo "TYPECHECK FAILED"; exit 1; }
echo "generated app typechecks OK"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "== dry-run: wrangler deploy --dry-run ($APP_DIR) =="
  (cd "$APP_DIR" && run_wr npx wrangler deploy --dry-run | tail -12)
  echo "dry-run complete. A real run would additionally:"
  echo "  1. refuse here (exit 3) if unauthenticated — see docs/DEPLOY.md §9"
  echo "  2. create Vectorize index '$INDEX_NAME' if missing (preset: ${PRESET:-<none>}; dimensions=$DIMENSIONS metric=$METRIC)"
  echo "  3. pass scripts/deploy-check.sh, then wrangler deploy"
  echo "  4. smoke POST /vecprobe/inst/event/ping and assert state hits>=1"
  exit 0
fi

# ---------------------------------------------------------------------------
# Real mode: credentials gate (never logs in, never provisions unauthenticated)
# ---------------------------------------------------------------------------
echo "== checking credentials (wrangler whoami) =="
WHO_OUT="$(cd "$APP_DIR" && run_wr npx wrangler whoami)"
if printf '%s' "$WHO_OUT" | grep -qi 'not authenticated'; then
  echo "BLOCKED (credentials): wrangler is not authenticated — nothing was provisioned or deployed."
  echo "Remediation (pick one):"
  echo "  npx wrangler login        # interactive, once; opens your browser"
  echo "  export CLOUDFLARE_API_TOKEN=<token scoped to Vectorize+Workers+DO> CLOUDFLARE_ACCOUNT_ID=<account-id>"
  echo "Then re-run: bash scripts/deploy-vectorize.sh   (see docs/DEPLOY.md §9)"
  exit 3
fi
printf '%s\n' "$WHO_OUT" | grep -iE 'logged in as|account id' | head -2 || true

# ---------------------------------------------------------------------------
# Provision the index BEFORE deploy (the 10159 lesson)
# ---------------------------------------------------------------------------
echo "== ensuring Vectorize index '$INDEX_NAME' exists =="
LIST_OUT="$(cd "$APP_DIR" && run_wr npx wrangler vectorize list)"
if printf '%s' "$LIST_OUT" | grep -Eq "(^|[^A-Za-z0-9_-])${INDEX_NAME}([^A-Za-z0-9_-]|$)"; then
  echo "index '$INDEX_NAME' already exists; verifying config:"
  (cd "$APP_DIR" && run_wr npx wrangler vectorize get "$INDEX_NAME" | tail -8) || true
else
  if [ -n "$PRESET" ]; then
    CREATE_CMD="npx wrangler vectorize create $INDEX_NAME --preset=$PRESET"
  else
    CREATE_CMD="npx wrangler vectorize create $INDEX_NAME --dimensions=$DIMENSIONS --metric=$METRIC"
  fi
  echo "creating: $CREATE_CMD"
  CREATE_OUT="$(cd "$APP_DIR" && eval "$CREATE_CMD" </dev/null 2>&1)"
  printf '%s\n' "$CREATE_OUT" | tail -6
  printf '%s' "$CREATE_OUT" | grep -qiE 'error|failed' && { echo "PROVISIONING FAILED — see output above"; exit 1; }
fi

# ---------------------------------------------------------------------------
# Preflight gate, deploy, live smoke
# ---------------------------------------------------------------------------
echo "== preflight: scripts/deploy-check.sh $APP_DIR =="
bash scripts/deploy-check.sh "$APP_DIR" > /tmp/deploy-vectorize-check.txt 2>&1
CHECK_RC=$?
tail -4 /tmp/deploy-vectorize-check.txt
if [ "$CHECK_RC" -ne 0 ]; then
  echo "DEPLOY REFUSED: deploy-check failed (see above + docs/DEPLOY.md §9 remediation)."
  exit 1
fi

echo "== deploying $APP_DIR =="
DEPLOY_OUT="$(cd "$APP_DIR" && run_wr npx wrangler deploy)"
echo "$DEPLOY_OUT" | tail -12
URL="${STILL_WORKER_URL:-}"
if [ -z "$URL" ]; then
  URL=$(printf '%s' "$DEPLOY_OUT" | grep -oE 'https://[a-zA-Z0-9.-]+\.workers\.dev' | head -1 || true)
fi
if [ -z "$URL" ]; then
  echo "deployed but could not determine worker URL from output; set STILL_WORKER_URL and re-run the smoke manually:"
  echo "  curl -s -X POST $URL/vecprobe/inst/event/ping ; curl -s $URL/vecprobe/inst/state"
  exit 1
fi
echo "worker URL: $URL"

echo "== live smoke: upsert + query against '$INDEX_NAME' =="
# Fresh indexes have propagation lag (measured: ~minutes before the first
# upserted vector is queryable; the hook itself is correct). Retry ~60s.
HITS=""
for attempt in $(seq 1 12); do
  curl -s -X POST "$URL/vecprobe/inst/event/ping" >/dev/null
  sleep 2
  STATE="$(curl -s "$URL/vecprobe/inst/state")"
  HITS="$(printf '%s' "$STATE" | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("state", {}).get("hits", "?"))
except Exception: print("?")' 2>/dev/null)"
  echo "attempt $attempt: state hits=$HITS"
  case "$HITS" in ([0-9]*) [ "$HITS" -ge 1 ] 2>/dev/null && break ;; esac
  sleep 5
done
case "$HITS" in
  ([0-9]*) if [ "$HITS" -ge 1 ]; then
    echo "LIVE VECTORIZE PASS: index '$INDEX_NAME' upsert+query returned hits=$HITS at $URL"
    echo "Record this in docs/COMPARISON.md (production section) and docs/PROGRESS.md."
    exit 0
  fi ;;
esac
echo "LIVE VECTORIZE SMOKE FAILED: hits='$HITS' after 12 attempts over ~90s (state=-2 means the hook errored; hits=0 on a brand-new index usually means propagation lag — wait a few minutes and re-ping)."
echo "Full state: $STATE"
exit 1
