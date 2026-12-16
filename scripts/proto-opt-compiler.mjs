#!/usr/bin/env node
/**
 * Compiler / generated-code dead-weight measurement for Still.
 *
 * Question: how many bundle bytes (wrangler `deploy --dry-run` Total Upload
 * + gzip) does each suspected dead block in a GENERATED app cost, and which
 * compiler gating rules would remove them?
 *
 * What this script does (prints ONE JSON report to stdout; logs to stderr):
 *   1. Builds three representative apps with the real CLI into /tmp:
 *      (a) minimal ping-only actor (synthesised below: no parse-due, no
 *          `uses` bindings, no area quorum, no aggregates, no phi),
 *      (b) examples/sentinel.still, (c) examples/fleet-watchdog.still.
 *      Records generated src/index.ts + src/actors.ts byte sizes, the
 *      selected runtime variant (do.js / do-ai.js / do-bindings.js /
 *      do-lite.js), whether the wrangler config carries the `ai` binding,
 *      per-file uncompressed + `gzip -9` sizes of every copied runtime/*.js,
 *      and the dry-run Total Upload / gzip for each app.
 *   2. Per-block attribution on the minimal app (cumulative hand-trims of
 *      the GENERATED files in /tmp copies, dry-run re-measured after each):
 *        step "minus-area-route"           remove the /area/<actor>/...
 *                                          route block from src/index.ts
 *        step "minus-area-decls-refs"      additionally remove the
 *                                          AREA_EVENTS / AREA_TIMEOUTS /
 *                                          areaLastPing declarations, both
 *                                          area-ping reference blocks
 *                                          (large-body + RPC paths), and the
 *                                          handleAreaPing? stub-type member
 *        step "minus-area-and-ai-binding"  additionally remove the `ai`
 *                                          binding from wrangler.jsonc
 *      The same area trim (route + decls/refs) is also measured on the
 *      fleet app (whose actors declare no area quorum). It is NOT applied
 *      to sentinel: sentinel's Home declares `area quorum 3`, so those
 *      blocks are live there and the gating condition excludes it (the
 *      script detects this from the generated AREA_EVENTS map being
 *      non-empty and records the reason instead of trimming).
 *      Trims are tolerant of already-gated trees: if a block is absent in
 *      the generated output the step records removed=false and a 0 delta
 *      rather than failing. Each trimmed copy is also typechecked
 *      (`tsc --noEmit`): esbuild bundles some broken trims (undeclared
 *      names) that tsc rejects, and a failed trim must never be read as
 *      a saving.
 *   3. Runtime-module attribution: for selected runtime modules, replace
 *      runtime/<module>.js in a /tmp copy with a minimal stub exporting the
 *      same names, then verify the copy still typechecks (`tsc --noEmit`
 *      against the shipped .d.ts, which the stub does not replace) and
 *      still bundles (`wrangler deploy --dry-run`). The stub delta vs the
 *      app baseline is reported only when both pass; otherwise the delta
 *      is null and the failure is recorded. Stubs never execute: dry-run
 *      bundles without running actor code, so a stubbed LIVE feature
 *      (e.g. effects in the fleet app) prices that feature — it is not a
 *      saving. Expectations (dead vs live per app) are recorded per stub.
 *      Copied-but-unbundled modules are visible as uncompressed sizes with
 *      a 0 stub delta (the bundler tree-shakes unreachable exports).
 *   4. Cold-start proxy (only with --cold): scripts/cold-bench.sh, 3 boots,
 *      POST /ping/default/event/ping, minimal baseline vs fully trimmed.
 *      Without --cold the report says cold was not re-measured.
 *
 * Prerequisite: `npm run build` (this script runs it unless --no-build).
 * Dry-runs are unauthenticated and deploy nothing.
 *
 * Usage:
 *   node scripts/proto-opt-compiler.mjs [--out DIR] [--no-build] [--cold] [--cold-runs N]
 * Output dir defaults to $PROTO_OPT_COMPILER_DIR or /tmp/proto-opt-compiler.
 * See docs/PROTO-OPT-COMPILER.md for the verdict this measurement feeds.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
let outBase = process.env.PROTO_OPT_COMPILER_DIR ?? "/tmp/proto-opt-compiler";
let doBuild = true;
let coldOn = false;
let coldRuns = 3;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--out") outBase = argv[++i] ?? outBase;
  else if (argv[i] === "--no-build") doBuild = false;
  else if (argv[i] === "--cold") coldOn = true;
  else if (argv[i] === "--cold-runs") coldRuns = Number(argv[++i] ?? "3");
  else if (argv[i] === "-h" || argv[i] === "--help") {
    console.log("Usage: node scripts/proto-opt-compiler.mjs [--out DIR] [--no-build] [--cold] [--cold-runs N]");
    process.exit(0);
  } else {
    console.error(`unknown argument: ${argv[i]}`);
    process.exit(2);
  }
}
if (!Number.isInteger(coldRuns) || coldRuns < 1) {
  console.error("--cold-runs must be a positive integer");
  process.exit(2);
}
outBase = resolve(outBase);
const log = (...a) => console.error(...a);

function run(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...opts });
  } catch (e) {
    const out = `${e.stdout ?? ""}${e.stderr ?? ""}`.trim();
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${e.status}): ${out.slice(0, 4000)}`);
  }
}
function runSoft(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: opts.timeout ?? 180_000, cwd: opts.cwd });
  return { rc: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
function removePath(p) {
  if (!existsSync(p) && !safeLstat(p)) return;
  const st = safeLstat(p);
  if (st && st.isSymbolicLink()) unlinkSync(p);
  else rmSync(p, { recursive: true, force: true });
}
function safeLstat(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}
function gzip9Bytes(file) {
  const r = spawnSync("gzip", ["-9", "-c", file], { maxBuffer: 64 * 1024 * 1024 });
  if (r.status === 0 && r.stdout) return { bytes: r.stdout.length, method: "system gzip -9" };
  return { bytes: gzipSync(readFileSync(file), { level: 9 }).length, method: "node zlib gzip level 9 (fallback; system gzip unavailable)" };
}

// ---------------------------------------------------------------------------
// Prerequisite: built dist + wrangler/tsc binaries from the repo root.
// ---------------------------------------------------------------------------
if (doBuild || !existsSync(join(root, "dist/src/runtime/engine.js"))) {
  log("[proto-opt-compiler] npm run build ...");
  run("npm", ["run", "build"], { cwd: root });
}
const cliJs = join(root, "dist/src/cli.js");
if (!existsSync(cliJs)) throw new Error(`compiler CLI not found at ${cliJs}; run npm run build first`);
const wranglerBin = join(root, "node_modules/.bin/wrangler");
if (!existsSync(wranglerBin)) throw new Error(`wrangler not found at ${wranglerBin}; run npm install first`);
const tscBin = join(root, "node_modules/.bin/tsc");
const wranglerVersion = runSoft(wranglerBin, ["--version"], { cwd: root }).out.trim().split("\n")[0] ?? "";

// Tree state (best effort): numbers are only interpretable against a known
// tree, especially if src/ carries uncommitted changes from another session.
function treeState() {
  const head = runSoft("git", ["rev-parse", "HEAD"], { cwd: root });
  const dirty = runSoft("git", ["status", "--porcelain", "--", "src/"], { cwd: root });
  return {
    headSha: head.rc === 0 ? head.out.trim() : null,
    dirtySrcFiles: dirty.rc === 0 ? dirty.out.split("\n").map((s) => s.trim()).filter(Boolean) : [],
  };
}

mkdirSync(outBase, { recursive: true });
mkdirSync(join(outBase, "_sources"), { recursive: true });

// ---------------------------------------------------------------------------
// Program sources
// ---------------------------------------------------------------------------
// Minimal ping-only actor: one interval expectation, one setExpr handler.
// Deliberately NO area quorum, NO parse-due, NO `uses` bindings, NO
// aggregates, NO phi — so every gated block is dead in this shape and the
// compiler must pick the do-lite variant.
const MINIMAL_SOURCE = `// Synthesised by proto-opt-compiler: minimal ping-only actor.
// No area quorum, no parse-due, no uses-bindings, no aggregates, no phi.
actor Ping {
  budget cpu 8ms;
  state n: Number = 0;

  on ping -> state.n = n + 1;

  expect ping every 1m else alert after 5m escalate [owner];
}
`;
const minimalAbs = join(outBase, "_sources/minimal.still");
writeFileSync(minimalAbs, MINIMAL_SOURCE);

const APPS = [
  { key: "minimal", label: "minimal ping-only actor (synthesised; no area/ai/bindings/aggregate/phi)", sourceAbs: minimalAbs },
  { key: "sentinel", label: "examples/sentinel.still (Home interval+area quorum, Invoice deadline+parse-due)", sourceAbs: join(root, "examples/sentinel.still") },
  { key: "fleet", label: "examples/fleet-watchdog.still (Sensor interval+aggregate+queue, Alerter queue; no area quorum, no parse-due)", sourceAbs: join(root, "examples/fleet-watchdog.still") },
];

// ---------------------------------------------------------------------------
// App build + dry-run helpers. Generated apps live under /tmp; a node_modules
// SYMLINK to the repo's (temp only) lets wrangler/tsc resolve offline.
// ---------------------------------------------------------------------------
function linkNodeModules(appDir) {
  const link = join(appDir, "node_modules");
  removePath(link);
  symlinkSync(join(root, "node_modules"), link, "dir");
}
function copyApp(baseDir, destDir) {
  if (!destDir.startsWith(outBase + sep)) throw new Error(`unsafe copy destination ${destDir}`);
  removePath(destDir);
  cpSync(baseDir, destDir, {
    recursive: true,
    filter: (src) => {
      const rel = relative(baseDir, src);
      return rel !== "node_modules" && !rel.startsWith(".wrangler");
    },
  });
  linkNodeModules(destDir);
}
function buildApp(app) {
  const appDir = join(outBase, `app-${app.key}`);
  if (!appDir.startsWith(outBase + sep)) throw new Error(`unsafe path ${appDir}`);
  removePath(appDir);
  mkdirSync(appDir, { recursive: true });
  run(process.execPath, [cliJs, "build", app.sourceAbs, "-o", appDir, "--app-name", `proto-opt-${app.key}`], { cwd: root });
  linkNodeModules(appDir);
  return appDir;
}
function unitBytes(v, unit) {
  const mult = unit === "MiB" ? 1024 * 1024 : unit === "KiB" ? 1024 : 1;
  return Math.round(Number(v) * mult);
}
function dryRun(appDir) {
  const r = runSoft(wranglerBin, ["deploy", "--dry-run"], { cwd: appDir, timeout: 240_000 });
  const m = r.out.match(/Total Upload:\s*([\d.]+)\s*(KiB|MiB|B)\s*\/\s*gzip:\s*([\d.]+)\s*(KiB|MiB|B)/);
  if (!m) {
    return { ok: false, rc: r.rc, uploadBytes: null, gzipBytes: null, uploadRaw: null, gzipRaw: null, errorTail: r.out.slice(-1500) };
  }
  return {
    ok: true,
    rc: r.rc,
    uploadBytes: unitBytes(m[1], m[2]),
    gzipBytes: unitBytes(m[3], m[4]),
    uploadRaw: `${m[1]} ${m[2]}`,
    gzipRaw: `${m[3]} ${m[4]}`,
  };
}
function wranglerHasAi(appDir) {
  try {
    const cfg = JSON.parse(readFileSync(join(appDir, "wrangler.jsonc"), "utf8"));
    return cfg.ai !== undefined;
  } catch {
    return /"ai"\s*:/.test(readFileSync(join(appDir, "wrangler.jsonc"), "utf8"));
  }
}
function runtimeInventory(appDir) {
  const runtimeDir = join(appDir, "runtime");
  const files = readdirSync(runtimeDir)
    .filter((f) => f.endsWith(".js"))
    .sort()
    .map((f) => {
      const p = join(runtimeDir, f);
      const gz = gzip9Bytes(p);
      return { file: f, bytes: statSync(p).size, gzip9Bytes: gz.bytes, gzip9Method: gz.method };
    });
  return {
    files,
    totalBytes: files.reduce((a, f) => a + f.bytes, 0),
    totalGzip9Bytes: files.reduce((a, f) => a + f.gzip9Bytes, 0),
  };
}
function typecheckApp(appDir) {
  if (!existsSync(tscBin)) return { ok: null, rc: null, note: "tsc binary not found in repo node_modules; bundling result only" };
  const r = runSoft(tscBin, ["-p", "tsconfig.json", "--noEmit"], { cwd: appDir, timeout: 240_000 });
  return { ok: r.rc === 0, rc: r.rc, ...(r.rc === 0 ? {} : { errorTail: r.out.slice(-1500) }) };
}
function appFacts(appDir) {
  const indexText = readFileSync(join(appDir, "src/index.ts"), "utf8");
  const actorsText = readFileSync(join(appDir, "src/actors.ts"), "utf8");
  const variant = actorsText.match(/from\s+"\.\.\/runtime\/(do(?:-[a-z]+)?\.js)"/)?.[1] ?? null;
  const areaLine = indexText.match(/^const AREA_EVENTS.*$/m)?.[0] ?? null;
  return {
    indexTsBytes: Buffer.byteLength(indexText),
    actorsTsBytes: Buffer.byteLength(actorsText),
    variantFile: variant,
    wranglerHasAiBinding: wranglerHasAi(appDir),
    // null when the declaration is absent entirely (already-gated tree);
    // true when AREA_EVENTS is the empty map (no area actors: dead code);
    // false when non-empty (area actors present: live code).
    areaEventsEmpty: areaLine === null ? null : /=\s*\{\s*\};/.test(areaLine),
  };
}

// ---------------------------------------------------------------------------
// Hand-trims of generated code (minimal/fleet attribution). Line/anchor
// based so a compiler shape change fails loudly in the recorded flags
// instead of silently mis-measuring.
// ---------------------------------------------------------------------------
function trimAreaRoute(text) {
  const startIdx = text.indexOf("// /area/<actor>/state|notifications");
  if (startIdx === -1) return { text, removed: false };
  const endIdx = text.indexOf("let routes = routesCache.get(env);", startIdx);
  if (endIdx === -1) return { text, removed: false, error: "area route anchor found but routes anchor missing" };
  const lineStart = text.lastIndexOf("\n", startIdx) + 1;
  const endLineStart = text.lastIndexOf("\n", endIdx) + 1;
  const removedText = text.slice(lineStart, endLineStart);
  if (!removedText.includes('parts[0] === "area"')) return { text, removed: false, error: "trimmed slice does not contain the area route condition" };
  return { text: text.slice(0, lineStart) + text.slice(endLineStart), removed: true, removedSourceBytes: Buffer.byteLength(removedText) };
}
function trimAreaRefs(text) {
  const lines = text.split(/(?<=\n)/);
  const out = [];
  let removedDeclLines = 0;
  let removedRefBlocks = 0;
  let removedTypeField = false;
  // Manual index management (no for-post-increment): the ref-block skip
  // below advances `i` past the block, and a post-increment would also
  // eat the first line after the block (const rest / RPC return).
  let i = 0;
  while (i < lines.length) {
    let line = lines[i];
    i++;
    if (/^const (AREA_EVENTS|AREA_TIMEOUTS|areaLastPing)\b/.test(line)) {
      removedDeclLines++;
      continue;
    }
    // (index already advanced past `line` above)
    if (line.includes("; handleAreaPing?(instance: string): Promise<unknown>")) {
      line = line.replace("; handleAreaPing?(instance: string): Promise<unknown>", "");
      removedTypeField = true;
    }
    if (line.includes("const areaEvent = AREA_EVENTS[")) {
      // Remove from the areaEvent line through the closing brace of its
      // `if (areaEvent && ...)` block (brace counting; template-literal
      // braces in these lines are balanced per line).
      let depth = 0;
      let started = false;
      while (i < lines.length) {
        const l = lines[i];
        depth += (l.match(/\{/g) ?? []).length - (l.match(/\}/g) ?? []).length;
        i++;
        if (l.includes("if (areaEvent")) started = true;
        if (started && depth === 0) break;
      }
      removedRefBlocks++;
      continue;
    }
    out.push(line);
  }
  const trimmed = out.join("");
  const leftover = ["AREA_EVENTS", "AREA_TIMEOUTS", "areaLastPing", "handleAreaPing"].filter((t) => trimmed.includes(t));
  return {
    text: trimmed,
    removed: removedDeclLines > 0 || removedRefBlocks > 0 || removedTypeField,
    removedDeclLines,
    removedRefBlocks,
    removedTypeField,
    leftoverTokens: leftover,
  };
}
function trimAiBinding(appDir) {
  const p = join(appDir, "wrangler.jsonc");
  const raw = readFileSync(p, "utf8");
  try {
    const cfg = JSON.parse(raw);
    if (cfg.ai === undefined) return { removed: false };
    delete cfg.ai;
    writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n");
    return { removed: true, method: "parsed JSON, deleted ai key" };
  } catch {
    const next = raw.replace(/\s*"ai"\s*:\s*\{[^}]*\},/, "");
    if (next === raw) return { removed: false, error: "ai binding present per regex probe but JSON parse + regex removal both failed" };
    writeFileSync(p, next);
    return { removed: true, method: "regex removal (JSON parse failed)" };
  }
}
function deltaOf(after, before) {
  if (!after?.ok || !before?.ok) return null;
  return { uploadBytes: before.uploadBytes - after.uploadBytes, gzipBytes: before.gzipBytes - after.gzipBytes };
}

// ---------------------------------------------------------------------------
// Runtime stubs. Each stub exports every runtime name the real module
// exports (dist .js surface), with no-op semantics. The shipped .d.ts in
// the copy is left untouched, so tsc still checks against real types.
// ---------------------------------------------------------------------------
const STUBS = {
  effects: `// Stub injected by proto-opt-compiler.mjs (measurement only; never shipped).
export const FX_SEEN_WINDOW = 1024;
export function fxEnvelope(body) { return body; }
export function fxExtract(body) { return { clean: body }; }
export function fxSeenLoad() { return new Set(); }
export function fxSeenHas(_store, fx, cache) { return cache ? cache.has(fx) : false; }
export function fxSeenAdd(_store, fx, _window, cache) { if (cache) cache.add(fx); }
export class DurableFx {
  constructor() {}
  pendingCount() { return 0; }
  async replayPending() { return { remaining: 0, sent: 0 }; }
}
`,
  phi: `// Stub injected by proto-opt-compiler.mjs (measurement only; never shipped).
export function meanStd(_xs) { return { mean: 0, std: 0 }; }
export function normalCdf(_z) { return 0.5; }
export function normInv(_p) { return 0; }
export function phiAccrual(_elapsedMs, _intervals) { return 0; }
export function phiThresholdMs(_intervals, _phi) { return 0; }
export function phiThresholds(_intervals, _suspectPhi, _alertPhi) { return { suspectMs: 0, alertMs: 0 }; }
`,
  aggregate: `// Stub injected by proto-opt-compiler.mjs (measurement only; never shipped).
export function applyAggDelta(_members, _id, _seq, _value, _now) { return false; }
export function applyAggRemove(_members, _id, _seq, _now) { return false; }
export function pruneAggIdle(_members, _now, _idleMs) { return false; }
export function computeAggField(_members) { return { sum: 0, count: 0, mean: null, max: null, min: null, watermarks: {} }; }
export function aggValue(_result, _op) { return null; }
`,
  area: `// Stub injected by proto-opt-compiler.mjs (measurement only; never shipped).
export function areaStatus(_members, _nowMs, _timeoutMs, _quorum) { return { silentIds: [], isAreaOutage: false, nextDeadlineMs: null }; }
export class AreaTracker {
  constructor() {}
  ping() {}
  status() { return { silentIds: [], isAreaOutage: false, nextDeadlineMs: null }; }
  memberCount() { return 0; }
  pruneIdle() { return 0; }
}
`,
  ai: `// Stub injected by proto-opt-compiler.mjs (measurement only; never shipped).
export function estimateNeuronsDefault(_text) { return 0; }
export async function aiParseDue(_text, _deps) { return {}; }
export async function aiFallbackPayload(text, _deps) { return text; }
`,
  bindings: `// Stub injected by proto-opt-compiler.mjs (measurement only; never shipped).
export class StillBindings {
  constructor() {}
}
`,
};
// Per-app stub plan with the dead/live expectation the delta must be read
// against. A positive delta on a LIVE row prices the feature; it is not a
// saving. A 0 delta on a copied module means the bundler already shakes it.
const STUB_PLAN = [
  { app: "minimal", module: "effects", expectation: "dead in do-lite: DurableFx is constructed by do-base but fx is never enabled (no bindings variant, no queue sends)" },
  { app: "minimal", module: "phi", expectation: "dead: no phi expectation in the program; engine calls phi* only under `exp.phi` guards" },
  { app: "minimal", module: "aggregate", expectation: "expected tree-shaken: no aggregate actors, AggregateWatch not imported by generated actors.ts" },
  { app: "minimal", module: "area", expectation: "expected tree-shaken: no area actors, AreaWatch not imported by generated actors.ts" },
  { app: "sentinel", module: "effects", expectation: "dead in do-ai: DurableFx constructed but fx never enabled (no queue/bindings use)" },
  { app: "sentinel", module: "phi", expectation: "dead: no phi expectation in sentinel.still" },
  { app: "sentinel", module: "area", expectation: "LIVE: Home declares area quorum 3; delta prices the areaStatus core, not a saving" },
  { app: "sentinel", module: "ai", expectation: "LIVE (conditional): Invoice parse-due falls back to env.AI only when the deterministic parser finds nothing; delta prices the fallback module" },
  { app: "fleet", module: "effects", expectation: "LIVE: do-bindings enables DurableFx (durable queue sends from hooks); delta prices the feature, not a saving" },
  { app: "fleet", module: "phi", expectation: "dead: no phi expectation in fleet-watchdog.still" },
  { app: "fleet", module: "aggregate", expectation: "LIVE: Sensor declares aggregate avgTemp; delta prices the aggregate core, not a saving" },
  { app: "fleet", module: "bindings", expectation: "LIVE: queue sends go through StillBindings; delta prices the bindings helper, not a saving" },
];

// ---------------------------------------------------------------------------
// 1. Baselines
// ---------------------------------------------------------------------------
const report = {
  tool: "proto-opt-compiler",
  generatedAt: new Date().toISOString(),
  root,
  outBase,
  tree: treeState(),
  versions: { node: process.version, wrangler: wranglerVersion },
  notes: [
    "Dry-run Total Upload/gzip are printed by wrangler rounded to 0.01 KiB (~10 bytes); deltas below that grain are indistinguishable from 0.",
    "All generated apps, trims and stubs are /tmp copies of CLI output; no tracked file is modified by this script (dist/ is rebuilt by `npm run build` unless --no-build).",
  ],
  apps: {},
};
const built = {}; // key -> {appDir, facts, dry, indexText}
for (const app of APPS) {
  if (!existsSync(app.sourceAbs)) throw new Error(`source program not found: ${app.sourceAbs}`);
  const appDir = buildApp(app);
  const facts = appFacts(appDir);
  const dry = dryRun(appDir);
  if (!dry.ok) throw new Error(`baseline dry-run failed for ${app.key}: ${dry.errorTail}`);
  const inv = runtimeInventory(appDir);
  built[app.key] = { appDir, facts, dry, indexText: readFileSync(join(appDir, "src/index.ts"), "utf8") };
  report.apps[app.key] = {
    label: app.label,
    source: app.key === "minimal" ? "(synthesised minimal.still, see script)" : relative(root, app.sourceAbs),
    appDir,
    ...facts,
    dryRun: dry,
    runtimeJs: inv,
  };
  log(`[proto-opt-compiler] ${app.key}: variant=${facts.variantFile} upload=${dry.uploadBytes}B gzip=${dry.gzipBytes}B index.ts=${facts.indexTsBytes}B actors.ts=${facts.actorsTsBytes}B`);
}

// ---------------------------------------------------------------------------
// 2. Per-block trims (cumulative), minimal + fleet area trim
// ---------------------------------------------------------------------------
function applyAreaTrims(appDir, { route, refs }) {
  const p = join(appDir, "src/index.ts");
  let text = readFileSync(p, "utf8");
  const info = {};
  if (route) {
    const r = trimAreaRoute(text);
    text = r.text;
    info.areaRoute = { removed: r.removed, removedSourceBytes: r.removedSourceBytes ?? 0, ...(r.error ? { error: r.error } : {}) };
  }
  if (refs) {
    const r = trimAreaRefs(text);
    text = r.text;
    info.areaRefs = { removed: r.removed, removedDeclLines: r.removedDeclLines, removedRefBlocks: r.removedRefBlocks, removedTypeField: r.removedTypeField, leftoverTokens: r.leftoverTokens };
  }
  writeFileSync(p, text);
  return info;
}
const trimSteps = [];
{
  const base = built.minimal;
  const plan = [
    { id: "minus-area-route", route: true, refs: false, ai: false },
    { id: "minus-area-decls-refs", route: true, refs: true, ai: false },
    { id: "minus-area-and-ai-binding", route: true, refs: true, ai: true },
  ];
  let prevDry = base.dry;
  for (const step of plan) {
    const stepDir = join(outBase, `trim-minimal-${step.id}`);
    copyApp(base.appDir, stepDir);
    const info = applyAreaTrims(stepDir, step);
    if (step.ai) info.aiBinding = trimAiBinding(stepDir);
    const dry = dryRun(stepDir);
    const entry = {
      id: step.id,
      appDir: stepDir,
      indexTsBytes: statSync(join(stepDir, "src/index.ts")).size,
      wranglerHasAiBinding: wranglerHasAi(stepDir),
      transforms: info,
      // A trim that drops a live line (e.g. an undeclared `rest`) still
      // bundles under esbuild but fails tsc — record it so a broken trim
      // can never be read as a saving.
      typecheck: typecheckApp(stepDir),
      dryRun: dry,
      deltaVsPrevious: deltaOf(dry, prevDry),
      deltaVsBaseline: deltaOf(dry, base.dry),
    };
    if (dry.ok) prevDry = dry;
    trimSteps.push(entry);
    log(`[proto-opt-compiler] trim ${step.id}: ok=${dry.ok} upload=${dry.uploadBytes}B gzip=${dry.gzipBytes}B deltaVsPrev=${JSON.stringify(entry.deltaVsPrevious)}`);
  }
}
let fleetAreaTrim = { applied: false, reason: "not run" };
if (built.fleet.facts.areaEventsEmpty === true || built.fleet.facts.areaEventsEmpty === null) {
  const stepDir = join(outBase, "trim-fleet-minus-area");
  copyApp(built.fleet.appDir, stepDir);
  const info = applyAreaTrims(stepDir, { route: true, refs: true });
  const dry = dryRun(stepDir);
  fleetAreaTrim = {
    applied: true,
    appDir: stepDir,
    indexTsBytes: statSync(join(stepDir, "src/index.ts")).size,
    transforms: info,
    dryRun: dry,
    deltaVsFleetBaseline: deltaOf(dry, built.fleet.dry),
  };
  log(`[proto-opt-compiler] trim fleet-minus-area: ok=${dry.ok} delta=${JSON.stringify(fleetAreaTrim.deltaVsFleetBaseline)}`);
} else {
  fleetAreaTrim = { applied: false, reason: "fleet AREA_EVENTS is non-empty (area actors present): blocks are live" };
}
const sentinelAreaTrim =
  built.sentinel.facts.areaEventsEmpty === false
    ? { applied: false, reason: "sentinel AREA_EVENTS is non-empty (Home declares area quorum 3): route + decls/refs are live, gating must exclude this shape; savings 0 by construction" }
    : { applied: false, reason: "sentinel AREA_EVENTS empty/absent in this tree; see minimal/fleet trims for the identical block shapes" };
report.trims = { minimalSteps: trimSteps, fleetAreaTrim, sentinelAreaTrim };

// ---------------------------------------------------------------------------
// 3. Runtime-module stubs
// ---------------------------------------------------------------------------
const stubResults = [];
for (const plan of STUB_PLAN) {
  const base = built[plan.app];
  const originalBytes = statSync(join(base.appDir, "runtime", `${plan.module}.js`)).size;
  const stubCode = STUBS[plan.module];
  const stubDir = join(outBase, `stub-${plan.app}-${plan.module}`);
  copyApp(base.appDir, stubDir);
  writeFileSync(join(stubDir, "runtime", `${plan.module}.js`), stubCode);
  const typecheck = typecheckApp(stubDir);
  const dry = dryRun(stubDir);
  const bundledOk = dry.ok === true;
  const verified = bundledOk && typecheck.ok !== false;
  const entry = {
    app: plan.app,
    module: plan.module,
    expectation: plan.expectation,
    originalRuntimeJsBytes: originalBytes,
    stubBytes: Buffer.byteLength(stubCode),
    typecheck,
    bundledOk,
    dryRun: dry,
    deltaVsAppBaseline: verified ? deltaOf(dry, base.dry) : null,
    ...(verified ? {} : { note: "stub delta withheld: copy did not both typecheck and bundle (see typecheck/dryRun fields); module sizes above still apply" }),
  };
  stubResults.push(entry);
  log(`[proto-opt-compiler] stub ${plan.app}/${plan.module}: typecheck=${typecheck.ok} bundled=${bundledOk} delta=${JSON.stringify(entry.deltaVsAppBaseline)}`);
}
report.runtimeStubs = stubResults;

// ---------------------------------------------------------------------------
// 4. Cold-start proxy (opt-in)
// ---------------------------------------------------------------------------
if (coldOn) {
  const coldScript = join(root, "scripts/cold-bench.sh");
  const fullyTrimmedDir = trimSteps[trimSteps.length - 1].appDir;
  const runCold = (appDir, port, label) => {
    const url = `http://127.0.0.1:${port}/ping/default/event/ping`;
    // cold-bench.sh greps its log for "Ready on" from boot 1; a stale log
    // from a previous run with the same label can match before the new
    // server truncates it and time a refused curl (~0.1ms). Start clean.
    rmSync(`/tmp/cold-${label}.log`, { force: true });
    rmSync(`/tmp/cold-${label}.txt`, { force: true });
    const r = runSoft("bash", [coldScript, appDir, String(port), url, label, String(coldRuns)], { cwd: root, timeout: 900_000 });
    const m = r.out.match(/median=([\d.]+)ms/);
    let samples = null;
    try {
      samples = readFileSync(`/tmp/cold-${label}.txt`, "utf8").split("\n").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0).map((n) => Math.round(n * 1000 * 10) / 10);
    } catch { /* samples stay null */ }
    return { ok: r.rc === 0 && m !== null, medianMs: m ? Number(m[1]) : null, samplesMs: samples, outputTail: r.out.slice(-800) };
  };
  try {
    const baseCold = runCold(built.minimal.appDir, 8891, "proto-opt-min-base");
    const trimCold = runCold(fullyTrimmedDir, 8892, "proto-opt-min-trim");
    report.cold = {
      measured: baseCold.ok && trimCold.ok,
      method: `scripts/cold-bench.sh, ${coldRuns} boots each, POST /ping/default/event/ping (wrangler dev --local; first ping after "Ready on")`,
      minimalBaseline: baseCold,
      minimalFullyTrimmed: trimCold,
    };
  } catch (e) {
    report.cold = { measured: false, error: e instanceof Error ? e.message : String(e) };
  }
} else {
  report.cold = {
    measured: false,
    reason: "cold-bench.sh not run (pass --cold for 3 boots/app); bundle deltas only — see docs/PROTO-OPT-COMPILER.md",
  };
}

console.log(JSON.stringify(report, null, 2));
process.exit(0);
