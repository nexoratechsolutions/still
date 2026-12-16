#!/usr/bin/env bash
# Still deploy preflight — read-only checks before `wrangler deploy`.
#
# Usage: bash scripts/deploy-check.sh <appdir>
#   <appdir>  a generated Still app (contains wrangler.jsonc + src/),
#             e.g. demo-app/
#
# Prints [PASS]/[WARN]/[FAIL] per item, in order, and exits nonzero iff any
# item FAILs. Idempotent and safe to re-run: it never logs in, installs
# packages, creates Cloudflare resources, edits the app, or deploys.
# (Wrangler itself may refresh its local .wrangler/ cache during --dry-run.)
# See docs/DEPLOY.md for the full production runbook.
set -u
export WRANGLER_HIDE_BANNER=true

PASS_N=0; WARN_N=0; FAIL_N=0
pass() { PASS_N=$((PASS_N + 1)); printf '[PASS] %s\n' "$*"; }
warn() { WARN_N=$((WARN_N + 1)); printf '[WARN] %s\n' "$*"; }
fail() { FAIL_N=$((FAIL_N + 1)); printf '[FAIL] %s\n' "$*"; }
note() { printf '       %s\n' "$*"; }

strip_ansi() { sed $'s/\x1b\\[[0-9;]*m//g'; }

# run_wr <timeout-secs> <cmd...>: run with stdin closed (never interactive)
# and a hard timeout when available; combined stdout+stderr on stdout.
run_wr() {
  local t="$1"; shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "$t" "$@" </dev/null 2>&1
  else
    "$@" </dev/null 2>&1
  fi
}

if [ $# -ne 1 ]; then
  echo "usage: $0 <appdir>" >&2
  echo "  <appdir>: generated Still app dir containing wrangler.jsonc (e.g. demo-app)" >&2
  exit 2
fi
APP_RAW="$1"
if [ ! -d "$APP_RAW" ]; then
  echo "FAIL: appdir is not a directory: $APP_RAW" >&2
  exit 2
fi
APP_DIR="$(cd "$APP_RAW" && pwd)"
CONFIG="$APP_DIR/wrangler.jsonc"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/still-deploy-check.XXXXXX")" || exit 2
trap 'rm -rf "$TMP"' EXIT

echo "== Still deploy preflight =="
echo "appdir: $APP_DIR"
echo "config: $CONFIG"
echo "mode:   read-only (no login, no provisioning, no deploy, no edits)"

# ---------------------------------------------------------------------------
# 1. wrangler CLI present
# ---------------------------------------------------------------------------
CLI_OK=0
( cd "$APP_DIR" && run_wr 60 npx wrangler --version >"$TMP/ver.raw" 2>&1 ); ver_rc=$?
strip_ansi <"$TMP/ver.raw" >"$TMP/ver.txt"
ver_line="$(head -n 1 "$TMP/ver.txt" | tr -d '\r')"
if [ "$ver_rc" -eq 0 ] && printf '%s' "$ver_line" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+'; then
  CLI_OK=1
  pass "wrangler CLI: npx wrangler --version -> $ver_line"
else
  fail "wrangler CLI: 'npx wrangler --version' failed (exit $ver_rc)"
  note "remediation: cd \"$APP_DIR\" && npm install -D wrangler @cloudflare/workers-types typescript"
  [ -s "$TMP/ver.txt" ] && note "output: $(head -n 1 "$TMP/ver.txt")"
fi

# ---------------------------------------------------------------------------
# 2. auth state (never attempts login)
# ---------------------------------------------------------------------------
AUTH_OK=0
AUTH_REMEDIATION_1="remediation (exact): run 'npx wrangler login' interactively once (it opens your browser), then re-run: bash scripts/deploy-check.sh \"$APP_RAW\""
AUTH_REMEDIATION_2="non-interactive alternative: export CLOUDFLARE_API_TOKEN=<token> (scope it to the bindings this app uses) and optionally CLOUDFLARE_ACCOUNT_ID=<account-id>; never commit tokens."
AUTH_REMEDIATION_3="this script never runs login. Note: 'wrangler deploy --temporary' uses a throwaway preview account and is NOT a production deploy."
if [ "$CLI_OK" -ne 1 ]; then
  fail "auth: cannot check login state (wrangler CLI unavailable)"
  note "$AUTH_REMEDIATION_1"
elif ! ( cd "$APP_DIR" && run_wr 60 npx wrangler whoami >"$TMP/who.raw" 2>&1 ); then
  fail "auth: 'npx wrangler whoami' failed"
  note "$AUTH_REMEDIATION_1"
  note "$AUTH_REMEDIATION_2"
  strip_ansi <"$TMP/who.raw" | tail -n 3 | while IFS= read -r l; do note "whoami: $l"; done
else
  strip_ansi <"$TMP/who.raw" >"$TMP/who.txt"
  email="$(grep -oE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' "$TMP/who.txt" | head -n 1)"
  acct_id="$(grep -i 'account id' "$TMP/who.txt" | grep -oE '[0-9a-f]{32}' | head -n 1)"
  logged_as="$(grep -i 'logged in as' "$TMP/who.txt" | head -n 1)"
  if grep -qi 'not authenticated' "$TMP/who.txt"; then
    fail "auth: not logged in ('npx wrangler whoami' reports no authenticated account)"
    note "$AUTH_REMEDIATION_1"
    note "$AUTH_REMEDIATION_2"
    note "$AUTH_REMEDIATION_3"
  elif [ -n "$email" ] || [ -n "$acct_id" ] || [ -n "$logged_as" ]; then
    AUTH_OK=1
    who="${email:-${acct_id:-$logged_as}}"
    note "whoami account: $who"
    pass "auth: 'npx wrangler whoami' shows an authenticated account ($who)"
  else
    fail "auth: 'npx wrangler whoami' output contains no account email/id (treating as not logged in)"
    note "$AUTH_REMEDIATION_1"
    note "$AUTH_REMEDIATION_2"
    note "$AUTH_REMEDIATION_3"
    while IFS= read -r l; do note "whoami: $l"; done <"$TMP/who.txt"
  fi
fi

# ---------------------------------------------------------------------------
# 3. no REPLACE_WITH_* placeholders in wrangler.jsonc
# ---------------------------------------------------------------------------
CONFIG_OK=0
if [ ! -f "$CONFIG" ]; then
  fail "config: wrangler.jsonc not found at $CONFIG"
  note "expected a generated Still app dir; regenerate it with the Still CLI build command, then re-run."
else
  CONFIG_OK=1
  grep -nE 'REPLACE_WITH_[A-Z0-9_]*' "$CONFIG" >"$TMP/placeholders.txt" 2>/dev/null || true
  if [ -s "$TMP/placeholders.txt" ]; then
    n_hits="$(wc -l <"$TMP/placeholders.txt" | tr -d ' ')"
    fail "placeholders: $n_hits REPLACE_WITH_* placeholder(s) remain in wrangler.jsonc"
    while IFS= read -r l; do
      ph="$(printf '%s' "$l" | grep -oE '[0-9]+:.*REPLACE_WITH_[A-Z0-9_]*' | sed -E 's/^([0-9]+):.*(REPLACE_WITH_[A-Z0-9_]*).*$/line \1: \2/')"
      note "placeholder: $ph"
    done <"$TMP/placeholders.txt"
    note "remediation: provision each resource (commands in docs/DEPLOY.md) and replace each placeholder with the real id."
  else
    pass "placeholders: no REPLACE_WITH_* placeholders in wrangler.jsonc"
  fi
fi

# ---------------------------------------------------------------------------
# 4. required resources provisioned per binding type present in config
#    Lists are only fetched when authenticated (they need auth in practice);
#    otherwise each resource is WARN "cannot verify without auth".
# ---------------------------------------------------------------------------
BINDINGS_TSV="$TMP/bindings.tsv"
: >"$BINDINGS_TSV"
PARSE_OK=0
if [ "$CONFIG_OK" -eq 1 ] && command -v python3 >/dev/null 2>&1; then
  if python3 - "$CONFIG" >"$BINDINGS_TSV" 2>"$TMP/bindings.err" <<'PYEOF'
import json, re, sys
text = open(sys.argv[1]).read()
out, i, s, esc = [], 0, False, False
while i < len(text):
    c = text[i]
    if s:
        out.append(c)
        if esc: esc = False
        elif c == '\\': esc = True
        elif c == '"': s = False
        i += 1; continue
    if c == '"': s = True; out.append(c); i += 1; continue
    if c == '/' and i + 1 < len(text) and text[i+1] == '/':
        while i < len(text) and text[i] != '\n': i += 1
        continue
    if c == '/' and i + 1 < len(text) and text[i+1] == '*':
        i += 2
        while i + 1 < len(text) and not (text[i] == '*' and text[i+1] == '/'): i += 1
        i += 2; continue
    out.append(c); i += 1
clean = ''.join(out)
try:
    cfg = json.loads(clean)
except Exception:
    cfg = json.loads(re.sub(r',(\s*[}\]])', r'\1', clean))
def emit(kind, binding, v1='', v2=''):
    print('\t'.join([kind, binding or '-', v1 or '', v2 or '']))
for e in cfg.get('kv_namespaces') or []:
    emit('kv', e.get('binding'), e.get('id'))
for e in cfg.get('d1_databases') or []:
    emit('d1', e.get('binding'), e.get('database_id'), e.get('database_name'))
for e in cfg.get('r2_buckets') or []:
    emit('r2', e.get('binding'), e.get('bucket_name'))
queues = cfg.get('queues') or {}
seen_q = []
for e in queues.get('producers') or []:
    if e.get('queue') and e['queue'] not in seen_q:
        seen_q.append(e['queue']); emit('queue', e.get('binding'), e['queue'])
for e in queues.get('consumers') or []:
    if e.get('queue') and e['queue'] not in seen_q:
        seen_q.append(e['queue']); emit('queue', '-', e['queue'])
for e in cfg.get('vectorize') or []:
    emit('vectorize', e.get('binding'), e.get('index_name'))
for e in cfg.get('hyperdrive') or []:
    emit('hyperdrive', e.get('binding'), e.get('id'))
PYEOF
  then PARSE_OK=1; fi
fi

# Prefetch list output once per kind that is actually declared (auth only).
LIST_RC_KV=1; LIST_RC_D1=1; LIST_RC_R2=1; LIST_RC_QUEUE=1; LIST_RC_VECTORIZE=1; LIST_RC_HYPERDRIVE=1
fetch_list() { # kind, label..., wrangler args...
  local kind="$1"; shift
  ( cd "$APP_DIR" && run_wr 60 npx wrangler "$@" >"$TMP/list-$kind.raw" 2>&1 ); local rc=$?
  strip_ansi <"$TMP/list-$kind.raw" >"$TMP/list-$kind.txt"
  printf '%s' "$rc" >"$TMP/list-$kind.rc"
}
if [ "$AUTH_OK" -eq 1 ]; then
  grep -q '^kv	' "$BINDINGS_TSV" && fetch_list kv kv namespace list
  grep -q '^d1	' "$BINDINGS_TSV" && fetch_list d1 d1 list
  grep -q '^r2	' "$BINDINGS_TSV" && fetch_list r2 r2 bucket list
  grep -q '^queue	' "$BINDINGS_TSV" && fetch_list queue queues list
  grep -q '^vectorize	' "$BINDINGS_TSV" && fetch_list vectorize vectorize list
  grep -q '^hyperdrive	' "$BINDINGS_TSV" && fetch_list hyperdrive hyperdrive list
  [ -f "$TMP/list-kv.rc" ] && LIST_RC_KV="$(cat "$TMP/list-kv.rc")"
  [ -f "$TMP/list-d1.rc" ] && LIST_RC_D1="$(cat "$TMP/list-d1.rc")"
  [ -f "$TMP/list-r2.rc" ] && LIST_RC_R2="$(cat "$TMP/list-r2.rc")"
  [ -f "$TMP/list-queue.rc" ] && LIST_RC_QUEUE="$(cat "$TMP/list-queue.rc")"
  [ -f "$TMP/list-vectorize.rc" ] && LIST_RC_VECTORIZE="$(cat "$TMP/list-vectorize.rc")"
  [ -f "$TMP/list-hyperdrive.rc" ] && LIST_RC_HYPERDRIVE="$(cat "$TMP/list-hyperdrive.rc")"
fi

# check_resource <label> <identifier-kind-err> <list-file> <list-rc> <needle>
# Prints one PASS/WARN/FAIL line for a single provisionable resource.
check_resource() {
  local label="$1" list_file="$2" list_rc="$3" needle="$4" kind_label="$5"
  if [ "$AUTH_OK" -ne 1 ]; then
    warn "resources: $label — cannot verify without auth (re-run after logging in; see the exact remediation in the auth item above — this script never logs in)"
  elif [ "$list_rc" != "0" ]; then
    warn "resources: $label — cannot verify: list command for $kind_label failed (exit $list_rc); see docs/DEPLOY.md"
  elif grep -qF -- "$needle" "$list_file"; then
    pass "resources: $label resolves (found via '$kind_label')"
  else
    fail "resources: $label NOT found via '$kind_label' — provision it first (see docs/DEPLOY.md)"
  fi
}

if [ "$CONFIG_OK" -ne 1 ]; then
  warn "resources: cannot verify (no wrangler.jsonc)"
elif [ "$PARSE_OK" -ne 1 ]; then
  if grep -qE '"(kv_namespaces|d1_databases|r2_buckets|queues|vectorize|hyperdrive)"' "$CONFIG"; then
    warn "resources: could not parse wrangler.jsonc bindings (python3 missing or invalid JSONC) — cannot verify resources"
  else
    pass "resources: no KV/D1/R2/Queue/Vectorize/Hyperdrive bindings declared (nothing to provision)"
  fi
elif [ ! -s "$BINDINGS_TSV" ]; then
  pass "resources: no KV/D1/R2/Queue/Vectorize/Hyperdrive bindings declared (nothing to provision; AI/Durable Objects need no pre-provisioning)"
else
  while IFS="$(printf '\t')" read -r rkind rbinding rv1 rv2; do
    case "$rkind" in
      kv)
        if [ -z "$rv1" ]; then fail "resources: KV namespace (binding $rbinding) has no id in wrangler.jsonc"
        elif printf '%s' "$rv1" | grep -q 'REPLACE_WITH_'; then fail "resources: KV namespace (binding $rbinding) id is still placeholder $rv1"
        else check_resource "KV namespace $rbinding (id $rv1)" "$TMP/list-kv.txt" "$LIST_RC_KV" "$rv1" "wrangler kv namespace list"; fi ;;
      d1)
        if [ -z "$rv1" ]; then fail "resources: D1 database (binding $rbinding) has no database_id in wrangler.jsonc"
        elif printf '%s' "$rv1" | grep -q 'REPLACE_WITH_'; then fail "resources: D1 database (binding $rbinding) database_id is still placeholder $rv1"
        else check_resource "D1 database $rbinding (database_id $rv1)" "$TMP/list-d1.txt" "$LIST_RC_D1" "$rv1" "wrangler d1 list"; fi ;;
      r2)
        if [ -z "$rv1" ]; then fail "resources: R2 bucket (binding $rbinding) has no bucket_name"
        else check_resource "R2 bucket $rbinding (bucket_name $rv1)" "$TMP/list-r2.txt" "$LIST_RC_R2" "$rv1" "wrangler r2 bucket list"; fi ;;
      queue)
        if [ -z "$rv1" ]; then fail "resources: Queue (binding $rbinding) has no queue name"
        else check_resource "Queue $rv1 (binding $rbinding)" "$TMP/list-queue.txt" "$LIST_RC_QUEUE" "$rv1" "wrangler queues list"; fi ;;
      vectorize)
        if [ -z "$rv1" ]; then fail "resources: Vectorize index (binding $rbinding) has no index_name"
        else check_resource "Vectorize index $rv1 (binding $rbinding)" "$TMP/list-vectorize.txt" "$LIST_RC_VECTORIZE" "$rv1" "wrangler vectorize list"; fi ;;
      hyperdrive)
        if [ -z "$rv1" ]; then fail "resources: Hyperdrive config (binding $rbinding) has no id"
        elif printf '%s' "$rv1" | grep -q 'REPLACE_WITH_'; then fail "resources: Hyperdrive config (binding $rbinding) id is still placeholder $rv1"
        else check_resource "Hyperdrive config $rbinding (id $rv1)" "$TMP/list-hyperdrive.txt" "$LIST_RC_HYPERDRIVE" "$rv1" "wrangler hyperdrive list"; fi ;;
    esac
  done <"$BINDINGS_TSV"
fi

# ---------------------------------------------------------------------------
# 4b. Vectorize remote flag: local dev cannot simulate Vectorize; remote:true
#     binds the real account index in dev (needs credentials + provisioned index)
# ---------------------------------------------------------------------------
if [ "$CONFIG_OK" -eq 1 ]; then
  python3 - "$CONFIG" >"$TMP/vec-remote.txt" 2>/dev/null <<'PYEOF'
import json, re, sys
text = open(sys.argv[1]).read()
text = re.sub(r'//[^\n"]*', '', text)
try:
    cfg = json.loads(text)
except Exception:
    cfg = json.loads(re.sub(r',(\s*[}\]])', r'\1', text))
for e in cfg.get('vectorize') or []:
    print(f"{e.get('binding')}\t{e.get('index_name')}\t{'true' if e.get('remote') else 'false'}")
PYEOF
  if [ -s "$TMP/vec-remote.txt" ]; then
    while IFS="$(printf '\t')" read -r vb vi vrem; do
      if [ "$vrem" = "true" ]; then
        pass "vectorize: binding $vb (index $vi) flagged remote:true — local dev uses the account index (verify it was provisioned in resources above)"
      else
        warn "vectorize: binding $vb (index $vi) has no remote:true — wrangler dev cannot simulate Vectorize locally (documented); production deploy is unaffected. Add remote via 'uses vectorize $vb remote;' or --vectorize-remote if you have credentials and want local dev against the account index"
      fi
    done <"$TMP/vec-remote.txt"
  else
    pass "vectorize: no vectorize bindings declared (nothing to flag remote)"
  fi
fi

# ---------------------------------------------------------------------------
# 5. deploy dry-run (bundle builds, bindings recognized; deploys nothing)
# ---------------------------------------------------------------------------
if [ "$CLI_OK" -ne 1 ]; then
  fail "dry-run: skipped ('npx wrangler deploy --dry-run' unavailable without wrangler CLI)"
elif [ "$CONFIG_OK" -ne 1 ]; then
  fail "dry-run: cannot run without wrangler.jsonc"
else
  ( cd "$APP_DIR" && run_wr 180 npx wrangler deploy --dry-run >"$TMP/dry.raw" 2>&1 ); dry_rc=$?
  strip_ansi <"$TMP/dry.raw" >"$TMP/dry.txt"
  upload_line="$(grep -E 'Total Upload:' "$TMP/dry.txt" | head -n 1)"
  if [ "$dry_rc" -eq 0 ]; then
    pass "dry-run: 'npx wrangler deploy --dry-run' succeeds — ${upload_line:-Total Upload line not found in output}"
    note "bundle builds and bindings are recognized; this does NOT provision resources and does NOT deploy."
  else
    fail "dry-run: 'npx wrangler deploy --dry-run' failed (exit $dry_rc)"
    note "last output lines:"
    tail -n 15 "$TMP/dry.txt" | while IFS= read -r l; do note "  $l"; done
  fi
fi

# ---------------------------------------------------------------------------
# 6. secrets hygiene: hardcoded passwords / STILL_ACTOR_TOKEN literals
#    Scans wrangler.jsonc + src/. The documented localConnectionString dev
#    placeholder is WARN-only; anything else password-bearing FAILs.
# ---------------------------------------------------------------------------
note "scanned for secrets hygiene: wrangler.jsonc, src/"
HYG_FAIL=0; HYG_WARNONLY=0
SCAN_TARGETS=""
[ -f "$CONFIG" ] && SCAN_TARGETS="$CONFIG"
[ -d "$APP_DIR/src" ] && SCAN_TARGETS="$SCAN_TARGETS $APP_DIR/src"
if [ -n "$SCAN_TARGETS" ]; then
  # shellcheck disable=SC2086
  grep -rnE -I --exclude-dir=node_modules '(postgres|postgresql|mysql)://[^[:space:]"]+:[^@[:space:]"]+@' $SCAN_TARGETS >"$TMP/hyg-conn.txt" 2>/dev/null || true
  if [ -s "$TMP/hyg-conn.txt" ]; then
    while IFS= read -r hit; do
      if printf '%s' "$hit" | grep -qF 'localConnectionString' \
         && printf '%s' "$hit" | grep -qF 'postgres://user:password@localhost:5432/still_local'; then
        HYG_WARNONLY=1
        note "dev placeholder (WARN-only): $(printf '%s' "$hit" | sed -E 's#://([^:/@[:space:]"]+):[^@[:space:]"]+#://\1:[REDACTED]#g')"
      else
        HYG_FAIL=1
        fail "secrets hygiene: hardcoded password in connection string at $(printf '%s' "$hit" | sed -E 's#://([^:/@[:space:]"]+):[^@[:space:]"]+#://\1:[REDACTED]#g')"
      fi
    done <"$TMP/hyg-conn.txt"
  fi
  # Literal STILL_ACTOR_TOKEN values: JSONC "vars" entries, or src literals.
  # Env reads such as env["STILL_ACTOR_TOKEN"] do not match (no := + quote).
  # shellcheck disable=SC2086
  grep -rnE -I --exclude-dir=node_modules '"STILL_ACTOR_TOKEN"[[:space:]]*:[[:space:]]*"[^"]+"' $SCAN_TARGETS >"$TMP/hyg-tok1.txt" 2>/dev/null || true
  # shellcheck disable=SC2086
  grep -rnE -I --exclude-dir=node_modules "STILL_ACTOR_TOKEN[[:space:]]*[:=][[:space:]]*['\"][^'\"]+['\"]" $SCAN_TARGETS >"$TMP/hyg-tok2.txt" 2>/dev/null || true
  cat "$TMP/hyg-tok1.txt" "$TMP/hyg-tok2.txt" >"$TMP/hyg-tok.txt" 2>/dev/null || true
  # Dedupe identical file:line hits from the two patterns.
  awk -F: '!seen[$1":"$2]++' "$TMP/hyg-tok.txt" >"$TMP/hyg-tok-dedup.txt" 2>/dev/null || true
  if [ -s "$TMP/hyg-tok-dedup.txt" ]; then
    while IFS= read -r hit; do
      HYG_FAIL=1
      loc="$(printf '%s' "$hit" | cut -d: -f1-2)"
      fail "secrets hygiene: STILL_ACTOR_TOKEN literal value at $loc [REDACTED] — set it with 'npx wrangler secret put STILL_ACTOR_TOKEN' instead"
    done <"$TMP/hyg-tok-dedup.txt"
  fi
fi
if [ "$HYG_FAIL" -eq 1 ]; then
  note "remediation: remove hardcoded secrets from wrangler.jsonc/src; use 'npx wrangler secret put <NAME>' for production secrets."
elif [ "$HYG_WARNONLY" -eq 1 ]; then
  warn "secrets hygiene: only the documented localConnectionString dev placeholder found (postgres://user:password@localhost:5432/still_local) — WARN only; keep real passwords out of wrangler.jsonc (Hyperdrive origin credentials belong in the Hyperdrive config, not in git)."
else
  pass "secrets hygiene: no hardcoded passwords in connection strings and no STILL_ACTOR_TOKEN literal values"
fi

# ---------------------------------------------------------------------------
echo "== Summary: PASS=$PASS_N WARN=$WARN_N FAIL=$FAIL_N =="
if [ "$FAIL_N" -gt 0 ]; then
  echo "Verdict: NOT READY TO DEPLOY — fix the FAIL item(s) above (exact remediation lines), then re-run: bash scripts/deploy-check.sh \"$APP_RAW\""
  exit 1
fi
echo "Verdict: READY TO DEPLOY (preflight clean) — deploy per docs/DEPLOY.md: cd \"$APP_DIR\" && npx wrangler deploy"
exit 0
