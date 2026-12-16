#!/usr/bin/env node
/**
 * Bundle / module-graph audit for generated Still apps.
 *
 * Builds five variants of the sentinel program (examples/sentinel.still)
 * with `node dist/src/cli.js build`, bundles each generated Worker entry
 * with esbuild (--metafile, minified + unminified), and prints a JSON
 * report: total/minified bytes, gzip bytes (zlib, level 9), unminified
 * bytes, chunk (output) count, and per-input-module retained
 * `bytesInOutput`, plus generated-code markers (which optional handlers /
 * imports the codegen emitted) and runtime files copied to the app but
 * excluded from the bundle by tree-shaking.
 *
 * Variants (all from examples/sentinel.still unless noted):
 *   full        default flags (AI + bindings adapters on)
 *   lite        --no-ai --no-bindings
 *   noai        --no-ai
 *   nobindings  --no-bindings
 *   noarea      sentinel with the `area quorum 3;` line removed
 *               (there is no --no-area CLI flag; the stripped source is
 *               synthesised under <out>/_sources/ so examples/ is untouched)
 *               — isolates the AreaWatch/area cost against `full`.
 *
 * Prerequisite: `npm run build` (built dist/). If dist/src/cli.js is
 * missing this script runs it for you. esbuild is resolved from the
 * repo's node_modules (wrangler devDependency).
 *
 * Usage:
 *   node scripts/bundle-audit.mjs [--out /tmp/bundle-audit]
 * Output dir defaults to $BUNDLE_AUDIT_DIR or /tmp/bundle-audit.
 * Prints JSON to stdout; exits non-zero on any build/bundle failure.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
let outBase = process.env.BUNDLE_AUDIT_DIR ?? "/tmp/bundle-audit";
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--out") outBase = argv[++i] ?? outBase;
  else if (argv[i] === "-h" || argv[i] === "--help") {
    console.log("Usage: node scripts/bundle-audit.mjs [--out DIR]  (default /tmp/bundle-audit)");
    process.exit(0);
  } else {
    console.error(`unknown argument: ${argv[i]}`);
    process.exit(2);
  }
}
outBase = resolve(outBase);

function run(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...opts });
  } catch (e) {
    const out = `${e.stdout ?? ""}${e.stderr ?? ""}`.trim();
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${e.status}): ${out.slice(0, 4000)}`);
  }
}

const cliJs = join(root, "dist/src/cli.js");
if (!existsSync(cliJs)) run("npm", ["run", "build"], { cwd: root });

const esbuildCandidates = [join(root, "node_modules/.bin/esbuild"), join(root, "node_modules/esbuild/bin/esbuild")];
const esbuildBin = esbuildCandidates.find((p) => existsSync(p));
if (!esbuildBin) throw new Error(`esbuild not found (looked in ${esbuildCandidates.join(", ")}); run npm install first`);
const esbuildVersion = run(esbuildBin, ["--version"], { cwd: root }).trim();

const sentinelAbs = join(root, "examples/sentinel.still");
const noareaSourceAbs = join(outBase, "_sources/sentinel-noarea.still");
{
  const src = readFileSync(sentinelAbs, "utf8");
  const stripped = src.replace(/^[^\S\n]*area quorum[^\n]*\n/m, "");
  if (stripped === src || /area quorum/.test(stripped)) {
    throw new Error("could not synthesise no-area sentinel source (area quorum line not found/removed)");
  }
  mkdirSync(dirname(noareaSourceAbs), { recursive: true });
  writeFileSync(noareaSourceAbs, stripped);
}

const VARIANTS = [
  { name: "full", sourceArg: sentinelAbs, sourceDisplay: "examples/sentinel.still", flags: [] },
  { name: "lite", sourceArg: sentinelAbs, sourceDisplay: "examples/sentinel.still", flags: ["--no-ai", "--no-bindings"] },
  { name: "noai", sourceArg: sentinelAbs, sourceDisplay: "examples/sentinel.still", flags: ["--no-ai"] },
  { name: "nobindings", sourceArg: sentinelAbs, sourceDisplay: "examples/sentinel.still", flags: ["--no-bindings"] },
  {
    name: "noarea",
    sourceArg: noareaSourceAbs,
    sourceDisplay: "examples/sentinel.still minus `area quorum 3;` (synthesised, no --no-area flag exists)",
    flags: [],
  },
];

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function normalizeInputPath(p, appDir) {
  const abs = resolve(appDir, p); // resolve() handles absolute p and ../ segments
  return relative(appDir, abs).split(sep).join("/");
}

function bundleVariant(appDir, outfile, metafile, minify) {
  run(
    esbuildBin,
    [
      "src/index.ts",
      "--bundle",
      "--format=esm",
      "--platform=neutral",
      "--external:cloudflare:workers",
      ...(minify ? ["--minify"] : []),
      `--metafile=${metafile}`,
      `--outfile=${outfile}`,
      "--log-level=warning",
    ],
    { cwd: appDir },
  );
  return JSON.parse(readFileSync(join(appDir, metafile), "utf8"));
}

const INDEX_MARKERS = ["__workflow", "_AREA", "async queue", "async email", "ASSETS", "STILL_ACTOR_TOKEN", "handleAreaPing", "routesCache", "collectStreamText", "isAuthorized"];
const BUNDLE_MARKERS = ["aicache:", "_SLICE", "__workflow", "unknown area", "bindings are not compiled", "still.cache", "area-outage", "slice ", "complete (", "Extract the amount and due date"];

const variants = [];
for (const v of VARIANTS) {
  const appDir = join(outBase, v.name);
  if (!appDir.startsWith(outBase + sep)) throw new Error(`refusing to clean unsafe path ${appDir}`);
  rmSync(appDir, { recursive: true, force: true });
  mkdirSync(appDir, { recursive: true });

  run(process.execPath, [cliJs, "build", v.sourceArg, "-o", appDir, "--app-name", `still-bundle-${v.name}`, ...v.flags], { cwd: root });

  const metaMin = bundleVariant(appDir, "bundle.min.js", "bundle-meta.min.json", true);
  const metaUnmin = bundleVariant(appDir, "bundle.js", "bundle-meta.json", false);

  if (Object.keys(metaMin.outputs).length !== 1) throw new Error(`${v.name}: expected exactly 1 bundle chunk, got ${Object.keys(metaMin.outputs).length}`);
  const outMin = Object.values(metaMin.outputs)[0];
  const minBuf = readFileSync(join(appDir, "bundle.min.js"));
  const unminBuf = readFileSync(join(appDir, "bundle.js"));
  if (minBuf.length !== outMin.bytes) throw new Error(`${v.name}: metafile bytes (${outMin.bytes}) != bundle.min.js size (${minBuf.length})`);

  const unminByPath = new Map();
  for (const [p, info] of Object.entries(Object.values(metaUnmin.outputs)[0].inputs)) {
    unminByPath.set(normalizeInputPath(p, appDir), info.bytesInOutput);
  }
  const modules = Object.entries(outMin.inputs)
    .map(([p, info]) => {
      const norm = normalizeInputPath(p, appDir);
      return {
        path: norm,
        bytesInOutput: info.bytesInOutput,
        inputBytes: info.bytes,
        bytesInOutputUnminified: unminByPath.get(norm) ?? null,
        shareOfBundle: +(info.bytesInOutput / outMin.bytes).toFixed(4),
      };
    })
    .sort((a, b) => b.bytesInOutput - a.bytesInOutput);

  const indexTs = readFileSync(join(appDir, "src/index.ts"), "utf8");
  const actorsTs = readFileSync(join(appDir, "src/actors.ts"), "utf8");
  const wrangler = JSON.parse(readFileSync(join(appDir, "wrangler.jsonc"), "utf8"));
  const minText = minBuf.toString("utf8");

  const runtimeJsFiles = readdirSync(join(appDir, "runtime")).filter((f) => f.endsWith(".js")).sort();
  const inBundle = new Set(modules.map((m) => m.path));
  const excluded = runtimeJsFiles
    .filter((f) => !inBundle.has(`runtime/${f}`))
    .map((f) => ({ file: `runtime/${f}`, bytes: statSync(join(appDir, "runtime", f)).size }));

  const indexMarkers = Object.fromEntries(INDEX_MARKERS.map((m) => [m, countOccurrences(indexTs, m)]));
  const bundleMarkers = Object.fromEntries(BUNDLE_MARKERS.map((m) => [m, countOccurrences(minText, m)]));

  variants.push({
    name: v.name,
    source: v.sourceDisplay,
    flags: v.flags,
    appDir,
    bundle: {
      bytes: minBuf.length,
      gzipBytes: gzipSync(minBuf, { level: 9 }).length,
      unminifiedBytes: unminBuf.length,
      unminifiedGzipBytes: gzipSync(unminBuf, { level: 9 }).length,
      chunkCount: Object.keys(metaMin.outputs).length,
      minified: "bundle.min.js",
      unminified: "bundle.js",
      metafileMinified: "bundle-meta.min.json",
      metafileUnminified: "bundle-meta.json",
    },
    modules,
    generated: {
      indexTsBytes: Buffer.byteLength(indexTs),
      actorsTsBytes: Buffer.byteLength(actorsTs),
      actorsTsIndentBytes: actorsTs.split("\n").reduce((n, l) => n + (l.match(/^\s+/)?.[0].length ?? 0), 0),
      wranglerBytes: statSync(join(appDir, "wrangler.jsonc")).size,
      wranglerAiBinding: wrangler.ai?.binding ?? null,
      runtimeJsCopiedCount: runtimeJsFiles.length,
      runtimeJsCopiedBytes: runtimeJsFiles.reduce((n, f) => n + statSync(join(appDir, "runtime", f)).size, 0),
      runtimeJsExcludedFromBundle: excluded,
      runtimeJsExcludedBytes: excluded.reduce((n, f) => n + f.bytes, 0),
      importsAreaWatch: /import \{[^}]*\bAreaWatch\b/.test(actorsTs),
      areaWatchClasses: countOccurrences(actorsTs, "extends AreaWatch"),
      areaWatchExportedByWorker: /export \{[^}]*AreaWatch/.test(indexTs),
      importsWorkflowSlice: actorsTs.includes("runSliceChunks"),
      importsWorkflowEntrypoint: actorsTs.includes("WorkflowEntrypoint"),
      indexMarkers,
      bundleMarkers,
    },
  });
}

const byName = Object.fromEntries(variants.map((v) => [v.name, v]));
for (const v of variants) {
  const full = byName.full.bundle;
  v.deltaVsFull = {
    bytes: v.bundle.bytes - full.bytes,
    gzipBytes: v.bundle.gzipBytes - full.gzipBytes,
    percent: full.bytes ? +(((v.bundle.bytes - full.bytes) / full.bytes) * 100).toFixed(1) : 0,
  };
}
const cost = (a, b) => ({
  bytes: byName[a].bundle.bytes - byName[b].bundle.bytes,
  gzipBytes: byName[a].bundle.gzipBytes - byName[b].bundle.gzipBytes,
});

const report = {
  generatedAt: new Date().toISOString(),
  env: { node: process.version, platform: process.platform, arch: process.arch, esbuild: esbuildVersion },
  outBase,
  note: "bytes = minified bundle bytes; gzipBytes = zlib gzip (level 9) of the minified bundle; modules[].bytesInOutput is esbuild's per-input retained bytes in the minified bundle.",
  variants,
  summary: {
    fullBytes: byName.full.bundle.bytes,
    liteSavingVsFull: cost("full", "lite"),
    aiCostFullMinusNoai: cost("full", "noai"),
    bindingsCostFullMinusNobindings: cost("full", "nobindings"),
    areaCostFullMinusNoarea: cost("full", "noarea"),
  },
};

console.log(JSON.stringify(report, null, 2));
