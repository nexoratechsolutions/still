#!/usr/bin/env bash
# Fair head-to-head: Still fleet-watchdog vs hand-written TS equivalent
# (bench-fleet-ts/), identical driver scenario (scripts/fleet-driver.py).
#
#   bash scripts/bench-fleet-compare.sh local   # wrangler dev both, loopback
#   bash scripts/bench-fleet-compare.sh prod    # deploy both, drive workers.dev, delete both
#
# Both implement: 20 sensor instances, tempC readings, silence expectation
# (Still) / lastSeen (TS), push-maintained fleet mean, keyed alert queue
# with consumer dedupe. Driver asserts identical normalized outcomes.
set -u
cd "$(dirname "$0")/.."
MODE="${1:-local}"
export WRANGLER_HIDE_BANNER=true
PIDS=()

cleanup() {
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done
  pkill -f "wrangler dev --local --port 885" 2>/dev/null
  sleep 1
}
trap cleanup EXIT

STILL_APP_NAME="${STILL_APP_NAME:-still-fleet-still}"
STILL_SRC_OVERRIDE=""
STILL_QUEUE_BINDING="ALERTS"
build_still() {
  rm -rf bench-fleet-still
  npm run build >/dev/null 2>&1 || { echo "BUILD FAILED (compiler)"; exit 1; }
  node dist/src/cli.js build "${STILL_SRC_OVERRIDE:-examples/fleet-watchdog.still}" -o bench-fleet-still --app-name "$STILL_APP_NAME" >/dev/null \
    || { echo "BUILD FAILED (fleet app)"; exit 1; }
  python3 - "$STILL_QUEUE_BINDING" <<'PY'
import pathlib, sys
binding = sys.argv[1]
p = pathlib.Path("bench-fleet-still/src/actors.ts")
s = p.read_text()
anchor = "  static readonly __stillConfig: ActorConfig = Sensor_CONFIG;\n}"
method = f"""  static readonly __stillConfig: ActorConfig = Sensor_CONFIG;
  protected override async customAction(name: string, payload: string): Promise<void> {{
    if (name !== "enqueue") return;
    await this.bindings.queue("{binding}").send({{ instance: "alerter", job: payload }}, {{ key: `alert:${{payload}}` }});
  }}
}}"""
assert anchor in s, "anchor not found in generated actors.ts"
p.write_text(s.replace(anchor, method, 1))
print("injected Still producer hook")
PY
  npx tsc -p bench-fleet-still/tsconfig.json --noEmit || { echo "TYPECHECK FAILED"; exit 1; }
  echo "still fleet app typechecks OK"
}

boot_local() { # $1=dir $2=port $3=log
  (cd "$1" && npx wrangler dev --local --port "$2" --ip 127.0.0.1 > "$OLDPWD/$3" 2>&1 & echo $! > "$OLDPWD/.fleet.pid")
  PIDS+=("$(cat .fleet.pid)")
  for i in $(seq 1 40); do grep -q "Ready on" "$3" 2>/dev/null && return 0; sleep 0.5; done
  echo "BOOT FAILED $1 (see $3)"; exit 1
}

if [ "$MODE" = "local" ]; then
  build_still
  rm -rf bench-fleet-ts/.wrangler bench-fleet-still/.wrangler
  boot_local bench-fleet-still 8851 fleet-still.log
  boot_local bench-fleet-ts 8852 fleet-ts.log
  python3 scripts/fleet-driver.py http://127.0.0.1:8851 http://127.0.0.1:8852
elif [ "$MODE" = "prod" ]; then
  # Fresh worker AND queue names per run: DO namespaces, queue consumers
  # and aggregator membership never leak between runs (observed: shared
  # queue names collide — only one consumer registers per queue).
  RUN_ID=$(date +%s)
  export STILL_APP_NAME="still-fleet-still-$RUN_ID"
  TS_NAME="still-fleet-ts-$RUN_ID"
  SQ="alerts$RUN_ID"
  TQ="alerts-ts-$RUN_ID"
  STILL_QUEUE_BINDING="ALERTS$RUN_ID"
  # Still routes are keyed by queue name == lowercase(binding): rename the
  # BINDING in a temp copy of the source (renaming only wrangler.jsonc's
  # queue silently unroutes messages — see SPEC queue consumers note).
  sed "s/ALERTS/ALERTS$RUN_ID/g" examples/fleet-watchdog.still > /tmp/fleet-watchdog-$RUN_ID.still
  STILL_SRC_OVERRIDE="/tmp/fleet-watchdog-$RUN_ID.still"
  build_still
  rm -f "$STILL_SRC_OVERRIDE"
  TS_DIR="/tmp/fleet-ts-$RUN_ID"
  rm -rf "$TS_DIR"; cp -r bench-fleet-ts "$TS_DIR"; rm -rf "$TS_DIR/.wrangler"
  python3 - "$TS_DIR/wrangler.jsonc" "$TQ" <<'PY'
import json, sys
p = sys.argv[1]
cfg = json.load(open(p))
for pr in cfg.get("queues", {}).get("producers", []): pr["queue"] = sys.argv[2]
for co in cfg.get("queues", {}).get("consumers", []): co["queue"] = sys.argv[2]
open(p, "w").write(json.dumps(cfg, indent=2) + "\n")
print(f"ts queues -> {sys.argv[2]}")
PY
  echo "== deploying Still fleet (prod, $STILL_APP_NAME) =="
  (cd bench-fleet-still && npx wrangler deploy 2>&1 | grep -E "Startup|https://" | head -3)
  echo "== deploying TS fleet (prod, $TS_NAME) =="
  (cd "$TS_DIR" && npx wrangler deploy --name "$TS_NAME" 2>&1 | grep -E "Startup|https://" | head -3)
  sleep 5
  python3 scripts/fleet-driver.py \
    "https://$STILL_APP_NAME.pharma-pos-licence.workers.dev" \
    "https://$TS_NAME.pharma-pos-licence.workers.dev" "$RUN_ID"
  echo "== cleanup: consumers -> scripts -> queues (API order; wrangler delete is blocked while a worker is a queue consumer/producer) =="
  python3 - "$SQ" "$TQ" "$STILL_APP_NAME" "$TS_NAME" <<'PY'
import re, urllib.request, urllib.error, json, sys
text = open("/home/ubuntu/.config/.wrangler/config/default.toml").read()
tok = re.search(r'oauth_token\s*=\s*"([^"]+)"', text).group(1)
AID = None  # resolved below from /accounts
def api(path, method="GET"):
    req = urllib.request.Request(f"https://api.cloudflare.com/client/v4{path}", method=method,
        headers={"Authorization": f"Bearer {tok}", "User-Agent": "curl/8.5.0"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r: return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read() or b"{}")
        except Exception: return e.code, {}
s, d = api("/accounts")
AID = d["result"][0]["id"]
queue_names = {sys.argv[1], sys.argv[2]}
s, d = api(f"/accounts/{AID}/queues")
for q in d.get("result", []):
    if q.get("queue_name") in queue_names:
        s2, d2 = api(f"/accounts/{AID}/queues/{q['queue_id']}/consumers")
        for c in d2.get("result", []):
            print("del consumer", c.get("script"), api(f"/accounts/{AID}/queues/{q['queue_id']}/consumers/{c['consumer_id']}", "DELETE")[0])
for name in [sys.argv[3], sys.argv[4]]:
    print("del script", name, api(f"/accounts/{AID}/workers/scripts/{name}", "DELETE")[0])
s, d = api(f"/accounts/{AID}/queues")
for q in d.get("result", []):
    if q.get("queue_name") in queue_names:
        print("del queue", q.get("queue_name"), api(f"/accounts/{AID}/queues/{q['queue_id']}", "DELETE")[0])
PY
  rm -rf "$TS_DIR"
else
  echo "usage: $0 local|prod" >&2; exit 2
fi
