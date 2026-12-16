#!/usr/bin/env node
/**
 * Phase 3 baseline harness: one reproducible run, one JSON doc on stdout.
 *
 * Why .mjs and not .sh: the contract is a single JSON document with
 * per-trial raw data + aggregates, process-group lifecycle for four
 * wrangler boots x many curls, parsing of cold-bench.sh / wrangler /
 * perf2 output, and median/spread statistics. In shell that needs
 * python heredocs + jq (jq is not a repo dependency); Node is already
 * required by every existing harness here, and spawn/fetch are stdlib.
 *
 * Sections (defaults are the Phase 3 baseline protocol):
 *  1 latency  boot e2e-app (Still, rebuilt fresh from current dist
 *             per scripts/e2e.sh recipe so provenance is this run,
 *             not whatever stale ignored dir was on disk) and
 *             bench-default (JS DO), each
 *             3 trials x 20 sequential curl POST pings. Per-trial
 *             medians + pooled median. Curl-per-ping replicates
 *             scripts/latency-compare.sh's measurement exactly
 *             (which used upper-median index len//2; this harness
 *             reports the conventional median -- for odd n they are
 *             identical, for even n the delta is < trial spread).
 *  2 cold     5 boots each, by invoking scripts/cold-bench.sh
 *             (median-of-N, Ready-on-gated first ping) unchanged.
 *  3 bundle   wrangler deploy --dry-run Total Upload / gzip lines for
 *             Still sentinel (full), Still lite, JS bench-default,
 *             JS bench-stream-js. Sentinel built as in
 *             scripts/deploy-sentinel.sh; lite built exactly as in
 *             scripts/verify.sh (examples/e2e.still --no-ai
 *             --no-bindings). Both generated apps are built into a
 *             temp dir (not the repo tree) so the run leaves no
 *             tracked/ignored app dirs behind; commands are recorded.
 *  4 engine   scripts/perf2.mjs --quick --no-cpu-prof fields
 *             a_pingHandleEvent (ping) and
 *             b1_pingPlusInvalidationOnly (ping+invalidation).
 *
 * Prerequisite: dist/ is rebuilt (npm run build) at harness start so
 * generated apps and perf2 measure current src/, not a stale dist/.
 *
 * Usage: node scripts/bench-phase3-baseline.mjs [--out=path.json]
 * Progress goes to stderr; stdout is exactly one JSON document.
 * Exit 0 iff every section succeeded; on failure the JSON is still
 * printed with `errors` populated and exit code 1.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import {
  closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, mkdirSync,
} from "node:fs";
import { hostname, cpus, loadavg, totalmem, platform, arch, release, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER = join(ROOT, "node_modules/.bin/wrangler");
const WORKERD = join(ROOT, "node_modules/.bin/workerd");
const LAT_PORT_STILL = 18791, LAT_PORT_JS = 18792;
const COLD_PORT_STILL = 18811, COLD_PORT_JS = 18812;

const args = process.argv.slice(2);
const optVal = (name, def) => {
  const hit = args.find((a) => a.startsWith(name + "="));
  return hit ? hit.slice(name.length + 1) : def;
};
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: node scripts/bench-phase3-baseline.mjs [--latency-trials=3] [--latency-per-trial=20] [--cold-runs=5] [--out=path.json]\nDefaults are the Phase 3 baseline protocol. Stdout: one JSON doc. Exit 0 iff all sections pass.");
  process.exit(0);
}
const LAT_TRIALS = Number(optVal("--latency-trials", "3"));
const LAT_PER_TRIAL = Number(optVal("--latency-per-trial", "20"));
const COLD_RUNS = Number(optVal("--cold-runs", "5"));
const OUT = optVal("--out", "");

const log = (m) => console.error(`[bench-phase3] ${m}`);
const stripAnsi = (s) => String(s ?? "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
const round3 = (x) => +Number(x).toFixed(3);
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function stats(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return {
    n: s.length,
    medianMs: round3(median(s)),
    minMs: round3(s[0]),
    maxMs: round3(s[s.length - 1]),
    spreadMs: round3(s[s.length - 1] - s[0]),
    sortedMs: s.map(round3),
  };
}
function delta(still, js) {
  if (!still || !js) return null;
  return {
    stillMinusJsMs: round3(still.medianMs - js.medianMs),
    ratioStillOverJs: +(still.medianMs / js.medianMs).toFixed(4),
    note: "ratio <1 means Still median lower (faster) in this rig; see docs/PROTO-OPT-BENCH.md for noise bounds",
  };
}
function firstLine(cmd, argv, cwd = ROOT) {
  try {
    const r = spawnSync(cmd, argv, { cwd, encoding: "utf8", timeout: 30_000 });
    return stripAnsi((r.stdout || r.stderr || "").trim().split("\n")[0] ?? "").trim();
  } catch { return null; }
}

// ------------------------------------------------------------ latency
const activeChildren = new Set();
function killGroup(child, sig = "SIGTERM") {
  if (!child || child.pid == null) return;
  try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } }
}
async function bootForLatency(appDirRel, port, label) {
  const logPath = join(tmpdir(), `still-phase3-lat-${label}.log`);
  const fd = openSync(logPath, "w");
  const child = spawn(WRANGLER, ["dev", "--local", "--port", String(port), "--ip", "127.0.0.1"], {
    cwd: join(ROOT, appDirRel), detached: true, stdio: ["ignore", fd, fd],
  });
  activeChildren.add(child);
  child.on("exit", () => activeChildren.delete(child));
  const deadline = Date.now() + 90_000;
  let lastErr = "";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      closeSync(fd);
      throw new Error(`wrangler exited early for ${appDirRel} (code=${child.exitCode}); log tail: ${readFileSync(logPath, "utf8").slice(-600)}`);
    }
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 2000);
      const res = await fetch(`http://127.0.0.1:${port}/`, { signal: ctrl.signal }).catch((e) => { lastErr = String(e); return null; });
      clearTimeout(t);
      if (res) { await res.arrayBuffer().catch(() => {}); closeSync(fd); return { child, logPath }; }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  killGroup(child, "SIGKILL"); closeSync(fd);
  throw new Error(`boot timeout for ${appDirRel} on :${port} (${lastErr}); log tail: ${readFileSync(logPath, "utf8").slice(-600)}`);
}
async function stopChild(child) {
  if (!child) return;
  killGroup(child, "SIGTERM");
  await new Promise((r) => setTimeout(r, 1200));
  if (child.exitCode === null) killGroup(child, "SIGKILL");
  await new Promise((r) => setTimeout(r, 500));
}
async function curlPingMs(url) {
  // Exactly latency-compare.sh measure(): fresh curl process per ping,
  // %{time_total} (connect+request+response), body discarded.
  const { stdout } = await execFileP("curl",
    ["-s", "-o", "/dev/null", "-w", "%{time_total} %{http_code}", "-X", "POST", url],
    { timeout: 30_000 });
  const [sec, code] = String(stdout).trim().split(/\s+/);
  return { ms: round3(Number(sec) * 1000), httpCode: code };
}
async function latencySection(appDirRel, port, path, label) {
  const url = `http://127.0.0.1:${port}${path}`;
  log(`latency: booting ${appDirRel} on :${port}`);
  const { child, logPath } = await bootForLatency(appDirRel, port, label);
  try {
    const trials = [];
    const pooled = [];
    const httpCodes = {};
    for (let t = 1; t <= LAT_TRIALS; t++) {
      const samples = [];
      for (let i = 0; i < LAT_PER_TRIAL; i++) {
        const { ms, httpCode } = await curlPingMs(url);
        httpCodes[httpCode] = (httpCodes[httpCode] ?? 0) + 1;
        if (httpCode !== "200") throw new Error(`ping returned HTTP ${httpCode} (${label} trial ${t})`);
        samples.push(ms);
      }
      pooled.push(...samples);
      trials.push({ trial: t, samplesMs: samples, stats: stats(samples) });
      log(`latency: ${label} trial ${t} median=${trials[t - 1].stats.medianMs}ms min=${trials[t - 1].stats.minMs} max=${trials[t - 1].stats.maxMs}`);
    }
    const pooledStats = stats(pooled);
    return {
      label, appDir: appDirRel, port, url, logPath,
      trials,
      pooled: { ...pooledStats, trialMediansMs: trials.map((x) => x.stats.medianMs) },
      httpCodes,
    };
  } finally {
    await stopChild(child);
  }
}

// ------------------------------------------------------------ cold
function coldSection(appDirRel, port, path, label) {
  const url = `http://127.0.0.1:${port}${path}`;
  log(`cold: ${label} via scripts/cold-bench.sh (${COLD_RUNS} boots)`);
  const r = spawnSync("bash", ["scripts/cold-bench.sh", appDirRel, String(port), url, label, String(COLD_RUNS)],
    { cwd: ROOT, encoding: "utf8", timeout: 600_000 });
  const stdout = stripAnsi(r.stdout ?? "");
  const line = stdout.trim().split("\n").filter((l) => l.includes("cold first-ping ms:")).pop() ?? null;
  // cold-bench.sh appends boot-order seconds to /tmp/cold-<label>.txt
  // and prints the sorted list; recover boot order from that file.
  let bootOrderMs = null, orderNote = "stdout list only (sorted)";
  const rawFile = join(tmpdir(), `cold-${label}.txt`);
  if (existsSync(rawFile)) {
    const xs = readFileSync(rawFile, "utf8").split("\n").map((x) => x.trim()).filter(Boolean).map(Number);
    if (xs.length === COLD_RUNS && xs.every(Number.isFinite)) { bootOrderMs = xs.map((s) => round3(s * 1000)); orderNote = "boot order from /tmp/cold-<label>.txt written by cold-bench.sh"; }
  }
  let printedSortedMs = null, printedMedianMs = null;
  if (line) {
    const m = line.match(/\[([^\]]*)\]\s+median=([0-9.]+)ms/);
    if (m) { printedSortedMs = m[1].split(",").map((x) => Number(x.trim())).filter(Number.isFinite); printedMedianMs = Number(m[2]); }
  }
  const samplesMs = bootOrderMs ?? printedSortedMs;
  if (!samplesMs || samplesMs.length !== COLD_RUNS) {
    throw new Error(`cold-bench parse failed for ${label} (status=${r.status}); stdout tail: ${stdout.slice(-400)}; stderr tail: ${stripAnsi(r.stderr ?? "").slice(-400)}`);
  }
  const st = stats(samplesMs);
  return {
    label, appDir: appDirRel, port, url, runs: COLD_RUNS,
    bootOrderMs: samplesMs, sortedMs: st.sortedMs, orderNote,
    // cold-bench.sh does not check curl's exit code/HTTP status, so a
    // refused/failed first curl records a physically implausible
    // sub-ms "first ping". Flagged, NOT dropped: median stays exactly
    // cold-bench.sh's (median-of-5 tolerates one bad sample).
    suspectSamplesBelow1ms: samplesMs.filter((x) => x < 1),
    medianMs: st.medianMs, minMs: st.minMs, maxMs: st.maxMs, spreadMs: st.spreadMs,
    coldBenchPrintedMedianMs: printedMedianMs, coldBenchStdoutLine: line,
    coldBenchStdoutTail: stdout.trim().split("\n").slice(-3), exitCode: r.status,
  };
}

// ------------------------------------------------------------ bundle
function dryRun(appDirAbs, label) {
  log(`bundle: wrangler deploy --dry-run ${label}`);
  const r = spawnSync(WRANGLER, ["deploy", "--dry-run"], { cwd: appDirAbs, encoding: "utf8", timeout: 300_000 });
  const clean = stripAnsi(r.stdout ?? "") + stripAnsi(r.stderr ?? "");
  const totalLine = clean.split("\n").map((l) => l.trim()).find((l) => l.startsWith("Total Upload:")) ?? null;
  let uploadKiB = null, gzipKiB = null;
  if (totalLine) {
    const m = totalLine.match(/Total Upload:\s*([0-9.]+)\s*KiB\s*\/\s*gzip:\s*([0-9.]+)\s*KiB/);
    if (m) { uploadKiB = Number(m[1]); gzipKiB = Number(m[2]); }
  }
  if (!totalLine) throw new Error(`dry-run produced no Total Upload line for ${label} (status=${r.status}); tail: ${clean.slice(-600)}`);
  return {
    label, appDir: appDirAbs, exitCode: r.status,
    totalUploadLine: totalLine, uploadKiB, gzipKiB,
    bindingLines: clean.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("env.")),
  };
}
function bundleSection() {
  const tmpRoot = mkdtempSync(join(tmpdir(), "still-phase3-bundle-"));
  const sentinelDir = join(tmpRoot, "sentinel");
  const liteDir = join(tmpRoot, "lite");
  const build = (argv) => {
    const r = spawnSync(process.execPath, argv, { cwd: ROOT, encoding: "utf8", timeout: 180_000 });
    if (r.status !== 0) throw new Error(`app build failed: node ${argv.join(" ")}; out: ${stripAnsi(r.stdout ?? "").slice(-400)} err: ${stripAnsi(r.stderr ?? "").slice(-400)}`);
  };
  try {
    // scripts/deploy-sentinel.sh:36 (output redirected to temp dir)
    build(["dist/src/cli.js", "build", "examples/sentinel.still", "-o", sentinelDir, "--app-name", "still-sentinel"]);
    // scripts/verify.sh:49-51 (output redirected to temp dir)
    build(["dist/src/cli.js", "build", "examples/e2e.still", "-o", liteDir, "--no-ai", "--no-bindings"]);
    return {
      buildCommands: {
        stillSentinelFull: `node dist/src/cli.js build examples/sentinel.still -o <tmp>/sentinel --app-name still-sentinel  # recipe: scripts/deploy-sentinel.sh:36; output redirected to temp dir`,
        stillLite: `node dist/src/cli.js build examples/e2e.still -o <tmp>/lite --no-ai --no-bindings  # recipe: scripts/verify.sh:49-51; output redirected to temp dir`,
        jsBenchDefault: "in-tree bench-default/ (no build step)",
        jsBenchStreamJs: "in-tree bench-stream-js/ (no build step)",
      },
      dryRunCommand: "<abs wrangler> deploy --dry-run (cwd = app dir)",
      results: {
        stillSentinelFull: dryRun(sentinelDir, "still-sentinel-full"),
        stillLite: dryRun(liteDir, "still-lite"),
        jsBenchDefault: dryRun(join(ROOT, "bench-default"), "js-bench-default"),
        jsBenchStreamJs: dryRun(join(ROOT, "bench-stream-js"), "js-bench-stream-js"),
      },
      tempDirRemovedAfterCapture: tmpRoot,
    };
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------ e2e app
function ensureE2eApp() {
  // scripts/e2e.sh:6-7 recipe, run by this harness after npm run build.
  const dir = join(ROOT, "e2e-app");
  rmSync(dir, { recursive: true, force: true });
  const r = spawnSync(process.execPath,
    ["dist/src/cli.js", "build", "examples/e2e.still", "-o", "e2e-app"],
    { cwd: ROOT, encoding: "utf8", timeout: 180_000 });
  if (r.status !== 0) throw new Error(`e2e-app build failed (status=${r.status}); out: ${stripAnsi(r.stdout ?? "").slice(-400)} err: ${stripAnsi(r.stderr ?? "").slice(-400)}`);
  return "node dist/src/cli.js build examples/e2e.still -o e2e-app  # scripts/e2e.sh:6-7, run fresh by this harness";
}

// ------------------------------------------------------------ perf2
function perf2Section() {
  log("engine: perf2 --quick --no-cpu-prof");
  const r = spawnSync(process.execPath, ["scripts/perf2.mjs", "--quick", "--no-cpu-prof"],
    { cwd: ROOT, encoding: "utf8", timeout: 300_000 });
  if (r.status !== 0) throw new Error(`perf2 failed (status=${r.status}); stderr tail: ${stripAnsi(r.stderr ?? "").slice(-500)}`);
  const d = JSON.parse(r.stdout);
  return {
    command: "node scripts/perf2.mjs --quick --no-cpu-prof",
    env: d.env,
    ping: d.benches?.a_pingHandleEvent ?? null,
    pingPlusInvalidation: d.benches?.b1_pingPlusInvalidationOnly ?? null,
    note: "usPerOp from perf2 bench() median-of-5-runs; runMs arrays are the raw per-run times (quick scale 0.25: ping 12500 iters/run, invalidation 5000 iters/run)",
  };
}

// ------------------------------------------------------------ main
const startedAt = new Date().toISOString();
const gitStatusAtStart = stripAnsi(spawnSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" }).stdout ?? "").trim().split("\n").filter(Boolean);
const errors = [];
const results = { latency: null, cold: null, bundle: null, enginePerf2Quick: null };

function killGroupActive() { for (const c of activeChildren) killGroup(c, "SIGKILL"); }
process.on("SIGINT", () => { killGroupActive(); process.exit(130); });
process.on("SIGTERM", () => { killGroupActive(); process.exit(143); });

log("rebuilding dist (npm run build)");
const buildR = spawnSync("npm", ["run", "build"], { cwd: ROOT, encoding: "utf8", timeout: 300_000 });
if (buildR.status !== 0) errors.push({ section: "build", message: `npm run build status=${buildR.status}; tail: ${stripAnsi((buildR.stdout ?? "") + (buildR.stderr ?? "")).slice(-600)}` });

const run = async (name, fn) => {
  if (errors.some((e) => e.section === "build")) return;
  try { results[name] = await fn(); }
  catch (e) { errors.push({ section: name, message: String(e?.message ?? e) }); log(`ERROR ${name}: ${e?.message ?? e}`); }
};

let e2eAppBuildCommand = null;
await run("latency", async () => {
  e2eAppBuildCommand = ensureE2eApp();
  const still = await latencySection("e2e-app", LAT_PORT_STILL, "/home/kitchen/event/ping", "still");
  const js = await latencySection("bench-default", LAT_PORT_JS, "/event/ping", "js");
  return { stillAppBuildCommand: e2eAppBuildCommand, still, js, deltaPooled: delta(still.pooled, js.pooled) };
});
await run("cold", async () => {
  const still = coldSection("e2e-app", COLD_PORT_STILL, "/home/kitchen/event/ping", "phase3-still");
  const js = coldSection("bench-default", COLD_PORT_JS, "/event/ping", "phase3-js");
  return { still, js, delta: delta(still, js) };
});
await run("bundle", async () => bundleSection());
await run("enginePerf2Quick", async () => perf2Section());

const doc = {
  schema: "still-phase3-baseline/v1",
  generatedAt: startedAt,
  finishedAt: new Date().toISOString(),
  ok: errors.length === 0,
  errors,
  rig: {
    hostname: hostname(),
    platform: `${platform()} ${release()} ${arch()}`,
    cpu: cpus()[0]?.model ?? null,
    cpuCount: cpus().length,
    totalMemGiB: +(totalmem() / 1024 ** 3).toFixed(1),
    loadAverageAtAssembly: loadavg().map((x) => +x.toFixed(2)),
    node: process.version,
    wrangler: firstLine(WRANGLER, ["--version"]),
    workerd: existsSync(WORKERD) ? firstLine(WORKERD, ["--version"]) : firstLine(join(ROOT, "node_modules/@cloudflare/workerd-linux-64/bin/workerd"), ["--version"]),
    curl: firstLine("curl", ["--version"]),
    python3: firstLine("python3", ["--version"]),
    gitHead: firstLine("git", ["rev-parse", "HEAD"]),
    gitBranch: firstLine("git", ["rev-parse", "--abbrev-ref", "HEAD"]),
    gitStatusPorcelainAtStart: gitStatusAtStart,
    gitStatusPorcelain: stripAnsi(spawnSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" }).stdout ?? "").trim().split("\n").filter(Boolean),
  },
  // NOTE: gitStatusPorcelain is captured at doc assembly (after
  // sections ran, so a first run on a clean tree shows only this
  // harness/doc as untracked). dist/ and .wrangler/ are gitignored.
  protocol: {
    latencyTrials: LAT_TRIALS, latencyPerTrial: LAT_PER_TRIAL, coldRuns: COLD_RUNS,
    medianDefinition: "conventional median (mean of two central values for even n); cold n=5 is odd so identical to cold-bench.sh upper-median; latency-compare.sh used upper-median len//2",
    latency: "boot once per app (wrangler dev --local, GET / readiness poll as in latency-compare.sh), then sequential fresh-curl POST pings, curl %{time_total} per ping",
    cold: "scripts/cold-bench.sh unchanged: wait for Ready on in log (no HTTP probe), time first POST ping per boot",
    bundle: "wrangler deploy --dry-run; Total Upload line captured verbatim (ANSI stripped)",
    perf2: "node scripts/perf2.mjs --quick --no-cpu-prof; a_pingHandleEvent + b1_pingPlusInvalidationOnly objects verbatim",
    localOnlyWarning: "Local workerd loopback numbers do not prove production latency/cold/timing (different isolate/DO placement, network, CPU throttling, SQLite vs local storage). See docs/PROTO-OPT-BENCH.md.",
  },
  results,
};

const json = JSON.stringify(doc, null, 2);
if (OUT) {
  const outPath = isAbsolute(OUT) ? OUT : join(ROOT, OUT);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, json + "\n");
}
console.log(json);
process.exit(errors.length === 0 ? 0 : 1);
