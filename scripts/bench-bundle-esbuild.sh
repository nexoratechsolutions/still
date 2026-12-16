#!/usr/bin/env bash
# Apples-to-apples bundle sizes: esbuild-alone minified JS bytes (the
# prototype's methodology), no wrangler wrapper/sourcemap overhead.
# Usage: bash scripts/bench-bundle-esbuild.sh
set -u
cd "$(dirname "$0")/.."
ESBUILD="./node_modules/.bin/esbuild"
measure() {
  local entry="$1" label="$2"
  rm -f /tmp/bm-bundle.js
  "$ESBUILD" "$entry" --bundle --minify --format=esm --external:cloudflare:workers \
    --outfile=/tmp/bm-bundle.js --log-level=error
  echo "$label: $(wc -c < /tmp/bm-bundle.js) bytes"
}
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
node dist/src/cli.js build /tmp/minimal.still -o "$TMP/shape-min" --specialize --specialize-shape >/dev/null 2>&1 || true
# minimal.still may not exist on fresh checkouts: recreate it
if [ ! -d "$TMP/shape-min" ]; then
  printf 'actor P {\n  budget cpu 8ms;\n  state n: Number = 0;\n  on ping -> state.n = n + 1;\n}\n' > "$TMP/minimal.still"
  node dist/src/cli.js build "$TMP/minimal.still" -o "$TMP/shape-min" --specialize --specialize-shape >/dev/null 2>&1
fi
printf 'actor Home {\n  budget cpu 8ms, writes 100000/day, requests 1500/day;\n  state lastSeen: Time = 0;\n  on ping -> state.lastSeen = now();\n  expect ping every 1s else alert after 2s escalate [owner];\n}\n' > "$TMP/spec-home.still"
node dist/src/cli.js build "$TMP/spec-home.still" -o "$TMP/shape-home" --specialize --specialize-shape >/dev/null 2>&1
measure "$TMP/shape-min/src/index.ts" "shape-minimal"
measure "$TMP/shape-home/src/index.ts" "shape-sentinel-home"
measure "bench-fleet-ts/index.js" "js-fleet-equivalent"
measure "bench-default/index.js" "js-minimal"
