#!/usr/bin/env node
/**
 * Phase 4 E0 paired benchmark protocol (normative: docs/PHASE4_PROFILING_REPORT.md §7).
 *
 * Modes:
 *   --mode node-cpu     [LOCAL-NODE] ABBA reps: generated per-shape Still
 *                       vs equivalent-semantics JS twin (bench-equivalent-home)
 *                       over identical counting structuredClone KV.
 *   --mode counting     [LOCAL-WORKERD] bench-counting platform rig:
 *                       counted sync kv ops at Still-relevant row sizes.
 *   --mode latency      [LOCAL-WORKERD] ABBA rounds, both apps booted
 *                       concurrently, steady-state ping both arms.
 *   --mode cold         [LOCAL-WORKERD] alternating boots >=7/arm, first
 *                       ping to a fresh DO instance per boot.
 *   --mode bundle       [DET] wrangler dry-run x2 + esbuild-alone bytes.
 *
 * Comparative modes re-run the differential gate
 * (tests/equivalent-twin.test.ts) first and abort if it fails
 * (pass --skip-gate only for debugging, never for reported results).
 * Distributions: pinned nearest-rank percentiles, per-round medians,
 * paired sign counts, bootstrap 95% CI (seeded). No outlier deletion:
 * suspect samples (non-200, <1ms cold) are flagged in raw data.
 * Output: JSON to stdout; progress to stderr.
 */
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(HERE, "..");
const args = process.argv.slice(2);
const argVal = (name, def) => {
  const eq = args.find((a) => a.startsWith(name + "="));
  if (eq) return eq.slice(name.length + 1);
  const sp = args.indexOf(name);
  return sp >= 0 && args[sp + 1] && !args[sp + 1].startsWith("--") ? args[sp + 1] : def;
};
const has = (f) => args.includes(f);
const MODE = argVal("--mode", "node-cpu");
const log = (...a) => console.error(...a);

// ---------- pinned statistics ----------
function pct(sorted, p) {
  const n = sorted.length;
  if (n === 0) return null;
  const idx = Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1));
  return sorted[idx];
}
function summarize(xs, label = "") {
  const s = [...xs].sort((a, b) => a - b);
  return {
    label, n: s.length,
    p25: pct(s, 0.25), p50: pct(s, 0.5), p75: pct(s, 0.75),
    p95: pct(s, 0.95), p99: pct(s, 0.99),
    min: s[0] ?? null, max: s[s.length - 1] ?? null,
    mean: s.length ? +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(4) : null,
  };
}
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function pairedStats(aVals, bVals, aName, bName) {
  // aVals/bVals indexed by paired rep/round.
  const diffs = aVals.map((v, i) => v - bVals[i]);
  const signs = { aFaster: 0, bFaster: 0, ties: 0 };
  for (const d of diffs) { if (d < 0) signs.aFaster++; else if (d > 0) signs.bFaster++; else signs.ties++; }
  const rand = mulberry32(1234);
  const boots = [];
  for (let r = 0; r < 2000; r++) {
    const sample = [];
    for (let i = 0; i < diffs.length; i++) sample.push(diffs[Math.floor(rand() * diffs.length)]);
    sample.sort((x, y) => x - y);
    boots.push(pct(sample, 0.5));
  }
  boots.sort((x, y) => x - y);
  return {
    pairUnit: `rep/round index (${aName} - ${bName})`,
    diffs,
    medianDelta: pct([...diffs].sort((x, y) => x - y), 0.5),
    bootstrap95CI: [pct(boots, 0.025), pct(boots, 0.975)],
    signs,
  };
}
function envBlock(rig) {
  let head = "unknown";
  try { head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim(); } catch {}
  return {
    rig, gitHead: head, node: process.version, platform: process.platform, arch: process.arch,
    date: new Date().toISOString(),
    percentileEstimator: "nearest-rank sorted[min(n-1, ceil(p*n)-1)] (pinned Phase 4 E0)",
  };
}
function runGate() {
  if (has("--skip-gate")) { log("sic: --skip-gate set, differential gate SKIPPED (not for reported results)"); return; }
  log("running differential gate (dist/tests/equivalent-twin.test.js)...");
  try {
    const out = execFileSync("node", ["--test", "dist/tests/equivalent-twin.test.js"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    process.stderr.write(String(out));
  } catch (e) {
    if (e.stdout) process.stderr.write(String(e.stdout));
    if (e.stderr) process.stderr.write(String(e.stderr));
    throw new Error("differential gate FAILED — comparative mode aborted (use --skip-gate only for debugging)");
  }
  log("differential gate PASS");
}

// ---------- shared class loading (node-cpu) ----------
const SENTINEL_LIKE = `
actor Home {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else suspect after 3m alert after 10m escalate [owner, neighbour];
}`;

class CountingCloneKv {
  constructor() {
    this.map = new Map();
    this.reset();
  }
  reset() {
    this.gets = 0; this.puts = 0; this.deletes = 0; this.lists = 0; this.listRows = 0;
    this.putBytes = 0; this.getBytes = 0;
  }
  snap() {
    return {
      gets: this.gets, puts: this.puts, deletes: this.deletes, lists: this.lists,
      listRows: this.listRows, putBytes: this.putBytes, getBytes: this.getBytes,
    };
  }
  get(k) {
    this.gets++;
    const v = this.map.get(k);
    if (v !== undefined) this.getBytes += JSON.stringify(v).length;
    return v === undefined ? undefined : structuredClone(v);
  }
  put(k, v) {
    this.puts++; this.putBytes += JSON.stringify(v).length;
    this.map.set(k, structuredClone(v));
  }
  delete(k) { this.deletes++; this.map.delete(k); }
  list(opts) {
    this.lists++;
    const entries = [...this.map.entries()]
      .filter(([k]) => k.startsWith(opts.prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => [k, structuredClone(v)]);
    this.listRows += entries.length;
    return new Map(entries);
  }
}

async function loadClasses() {
  const { compile } = await import("../dist/src/compiler.js");
  const { parse } = await import("../dist/src/parser.js");
  const dir = mkdtempSync(join(tmpdir(), "still-paired-"));
  const stubPath = join(dir, "workers-stub.mjs");
  writeFileSync(stubPath, "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n");
  const stubUrl = JSON.stringify(new URL(`file://${stubPath}`).href);
  const compiled = compile(parse(SENTINEL_LIKE), { specialize: true, specializeShape: true });
  const stillJs = ts.transpileModule(compiled.actorsTs, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const streamUrl = JSON.stringify(new URL(`file://${join(ROOT, "dist/src/runtime/stream.js")}`).href);
  const stillRewritten = stillJs
    .replace(/from\s+"cloudflare:workers"/, `from ${stubUrl}`)
    .replace(/from\s+"[^"]*stream\.js"/, `from ${streamUrl}`);
  const stillPath = join(dir, "still.mjs");
  writeFileSync(stillPath, stillRewritten);
  const twinSrc = readFileSync(join(ROOT, "bench-equivalent-home/index.js"), "utf8")
    .replace(/from\s+"cloudflare:workers"/, `from ${stubUrl}`);
  const twinPath = join(dir, "twin.mjs");
  writeFileSync(twinPath, twinSrc);
  const stillMod = await import(new URL(`file://${stillPath}`).href);
  const twinMod = await import(new URL(`file://${twinPath}`).href);
  return { stillCls: stillMod.Home, twinCls: twinMod.Home, dir };
}

function fakeCtx(kv) {
  const state = { platformAt: null };
  return {
    state,
    ctx: {
      id: { name: "kitchen" },
      storage: {
        kv,
        setAlarm: async (t) => { state.platformAt = t; },
        getAlarm: async () => state.platformAt,
        deleteAlarm: async () => { state.platformAt = null; },
      },
    },
  };
}

async function modeNodeCpu() {
  runGate();
  const ops = Number(argVal("--ops", "20000"));
  const reps = Number(argVal("--reps", "7"));
  const warmup = 2000;
  // Identical timestamp schedule for both arms: +1ms/ping, day-jump
  // before the 1500/day requests cap can bind (handler path exercised).
  const total = warmup + reps * ops;
  const schedule = new Array(total);
  let t = 1700000000000;
  let sinceMidnight = 0;
  for (let i = 0; i < total; i++) {
    schedule[i] = t;
    t += 1; sinceMidnight++;
    if (sinceMidnight >= 1400) {
      t = (Math.floor(t / 86400000) + 1) * 86400000 + 1000;
      sinceMidnight = 0;
    }
  }
  const { stillCls, twinCls, dir } = await loadClasses();
  const mkArm = (label, Cls) => {
    const holder = { v: schedule[0] };
    class Sub extends Cls { _now() { return holder.v; } }
    const kv = new CountingCloneKv();
    const { ctx } = fakeCtx(kv);
    const inst = new Sub(ctx, {});
    return { label, inst, kv, holder, idx: 0,
      async step() { holder.v = schedule[this.idx++ % total]; await inst.handleStillEvent("ping", ""); } };
  };
  const arms = { still: mkArm("still-per-shape", stillCls), twin: mkArm("twin-js", twinCls) };
  // Warmup (discarded, uncounted): 2000 steps per arm.
  for (const arm of Object.values(arms)) {
    for (let i = 0; i < warmup; i++) await arm.step();
    arm.kv.reset();
  }
  // ABBA block order: S T T S | S T T S | ... Measurements fill rep slots in order.
  const blockOrder = [];
  while (blockOrder.filter((x) => x === "still").length < reps || blockOrder.filter((x) => x === "twin").length < reps) {
    for (const x of ["still", "twin", "twin", "still"]) {
      const have = blockOrder.filter((y) => y === x).length;
      if (have < reps) blockOrder.push(x);
    }
  }
  const perArm = { still: [], twin: [] };
  for (const key of blockOrder) {
    const arm = arms[key];
    arm.kv.reset();
    globalThis.gc?.();
    const heap0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    for (let i = 0; i < ops; i++) await arm.step();
    const ms = performance.now() - t0;
    globalThis.gc?.();
    const heap1 = process.memoryUsage().heapUsed;
    const counts = arm.kv.snap();
    perArm[key].push({
      usPerOp: +((ms * 1000) / ops).toFixed(3),
      retainedHeapDeltaPerOpB: +((heap1 - heap0) / ops).toFixed(1),
      opsPerEvent: {
        gets: counts.gets / ops, puts: counts.puts / ops, deletes: counts.deletes / ops,
        lists: counts.lists / ops, listRows: counts.listRows / ops,
      },
      serializedBytesPerEvent: {
        putJson: +(counts.putBytes / ops).toFixed(1), getJson: +(counts.getBytes / ops).toFixed(1),
      },
    });
    log(`node-cpu ${key} rep ${perArm[key].length}: ${perArm[key].at(-1).usPerOp} us/op`);
  }
  rmSync(dir, { recursive: true, force: true });
  const out = { env: envBlock("LOCAL-NODE"), mode: "node-cpu", ops, reps, warmupDiscardedPerArm: warmup, blockOrder,
    schedule: "+1ms/ping with UTC-day jump every 1400 pings (identical both arms); budgets non-binding by construction, handler+storage path exercised",
    arms: {}, paired: null };
  for (const [key, label] of [["still", "still-per-shape"], ["twin", "twin-js"]]) {
    const repsArr = perArm[key];
    out.arms[label] = {
      usPerOp: summarize(repsArr.map((r) => r.usPerOp), label),
      retainedHeapDeltaPerOpB: summarize(repsArr.map((r) => r.retainedHeapDeltaPerOpB)),
      opsPerEvent: repsArr[0].opsPerEvent,
      serializedBytesPerEvent: repsArr[0].serializedBytesPerEvent,
      reps: repsArr,
    };
  }
  out.paired = pairedStats(
    perArm.still.map((r) => r.usPerOp), perArm.twin.map((r) => r.usPerOp),
    "still-per-shape", "twin-js",
  );
  return out;
}

// ---------- workerd helpers ----------
// Pin one wrangler binary for every arm. `npx wrangler` resolved the local
// install for in-repo apps and the global install for /tmp apps, silently
// comparing different workerd versions (4.173 vs 4.123 at the time of fix).
const LOCAL_WRANGLER = join(ROOT, "node_modules", ".bin", "wrangler");
const WRANGLER = existsSync(LOCAL_WRANGLER) ? LOCAL_WRANGLER : "npx";
function wranglerArgs(args) {
  return WRANGLER === "npx" ? ["wrangler", ...args] : args;
}
// Fresh copy of the checked-in JS twin per run: no accumulated .wrangler
// state, and the same temp-dir treatment as the generated Still arm.
function copyTwinFresh() {
  const dir = mkdtempSync(join(tmpdir(), "still-paired-twin-"));
  cpSync(join(ROOT, "bench-equivalent-home"), dir, {
    recursive: true,
    filter: (src) => !src.split(/[\\/]/).includes(".wrangler"),
  });
  return dir;
}
function bootWorkerd(appDir, port) {
  // Distinct inspector port per instance: concurrent boots (latency mode)
  // otherwise collide on wrangler's default 127.0.0.1:9229 and exit 1.
  const child = spawn(WRANGLER, wranglerArgs(["dev", "--local", "--port", String(port), "--ip", "127.0.0.1", "--inspector-port", String(port + 100)]),
    { cwd: appDir, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let logBuf = "";
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`workerd on ${port} not ready; tail: ${logBuf.slice(-800)}`)), 120000);
    const onData = (d) => {
      logBuf += d.toString();
      if (logBuf.includes("Ready on")) { clearTimeout(timer); resolve(); }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`workerd ${port} exited ${code}; tail: ${logBuf.slice(-800)}`)); });
  });
  return {
    ready,
    async stop() {
      try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
      await new Promise((r) => setTimeout(r, 1500));
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
    },
  };
}

function buildStillApp(srcText, extra, label) {
  const tmp = mkdtempSync(join(tmpdir(), `still-paired-${label}-`));
  const srcPath = join(tmp, "app.still");
  writeFileSync(srcPath, srcText);
  const outDir = join(tmp, "app");
  execFileSync("node", ["dist/src/cli.js", "build", srcPath, "-o", outDir, ...extra], { cwd: ROOT, encoding: "utf8" });
  return { tmp, outDir };
}

const MINIMAL_SRC = "actor P {\n  budget cpu 8ms;\n  state n: Number = 0;\n  on ping -> state.n = n + 1;\n}\n";
const HOME_SRC = `actor Home {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1s else alert after 2s escalate [owner];
}
`;

async function timedFetch(url, init) {
  const t0 = performance.now();
  const res = await fetch(url, init);
  const text = await res.text();
  return { ms: performance.now() - t0, status: res.status, text };
}

async function modeLatency() {
  runGate();
  const rounds = Number(argVal("--rounds", "8"));
  const perRound = Number(argVal("--per-round", "20"));
  const stillApp = buildStillApp(HOME_SRC, ["--specialize", "--specialize-shape"], "lat-still");
  const twinDir = copyTwinFresh();
  const portS = 8911, portT = 8912;
  const wS = bootWorkerd(stillApp.outDir, portS);
  const wT = bootWorkerd(twinDir, portT);
  try {
    await Promise.all([wS.ready, wT.ready]);
    const url = (p) => `http://127.0.0.1:${p}/home/kitchen/event/ping`;
    // Warmup (discarded): root + 3 pings per arm.
    for (const p of [portS, portT]) {
      await fetch(`http://127.0.0.1:${p}/`).catch(() => {});
      for (let i = 0; i < 3; i++) await timedFetch(url(p), { method: "POST" });
    }
    const data = { still: [], twin: [] };
    const roundMedians = { still: [], twin: [] };
    for (let r = 0; r < rounds; r++) {
      const order = r % 2 === 0 ? ["still", "twin"] : ["twin", "still"]; // ABBA paired rounds
      for (const key of order) {
        const p = key === "still" ? portS : portT;
        const samples = [];
        for (let i = 0; i < perRound; i++) {
          const s = await timedFetch(url(p), { method: "POST" });
          samples.push({ ms: +s.ms.toFixed(3), status: s.status });
          data[key].push(+s.ms.toFixed(3));
        }
        const med = [...samples.map((x) => x.ms)].sort((a, b) => a - b)[Math.floor(samples.length / 2)];
        roundMedians[key].push({ round: r, orderIndex: order.indexOf(key), medianMs: med, statuses: samples.map((x) => x.status) });
      }
      log(`latency round ${r} done`);
    }
    return {
      env: envBlock("LOCAL-WORKERD"), mode: "latency", rounds, perRound, warmupDiscarded: "1 root + 3 pings/arm",
      note: "STILL_ACTOR_TOKEN unset both arms (declared); steal port note: still=8911 twin=8912; instance kitchen both arms",
      pooled: { still: summarize(data.still, "still-per-shape"), twin: summarize(data.twin, "twin-js") },
      roundMedians,
      paired: pairedStats(roundMedians.still.map((x) => x.medianMs), roundMedians.twin.map((x) => x.medianMs), "still-per-shape", "twin-js"),
      rawSamplesMs: data,
    };
  } finally {
    await wS.stop(); await wT.stop();
    rmSync(stillApp.tmp, { recursive: true, force: true });
    rmSync(twinDir, { recursive: true, force: true });
  }
}

async function modeCold() {
  runGate();
  const boots = Number(argVal("--boots", "7"));
  const stillApp = buildStillApp(HOME_SRC, ["--specialize", "--specialize-shape"], "cold-still");
  const twinDir = copyTwinFresh();
  const portS = 8921, portT = 8922;
  const samples = { still: [], twin: [] };
  try {
    for (let i = 0; i < boots; i++) {
      for (const key of i % 2 === 0 ? ["still", "twin"] : ["twin", "still"]) {
        const appDir = key === "still" ? stillApp.outDir : twinDir;
        const port = key === "still" ? portS : portT;
        const inst = `cold${i}`;
        const w = bootWorkerd(appDir, port);
        try {
          await w.ready;
          const s = await timedFetch(`http://127.0.0.1:${port}/home/${inst}/event/ping`, { method: "POST" });
          const suspect = s.status !== 200 || s.ms < 1;
          samples[key].push({ boot: i, instance: inst, ms: +s.ms.toFixed(3), status: s.status, suspect });
        } finally {
          await w.stop();
        }
      }
      log(`cold boot pair ${i} done`);
    }
    return {
      env: envBlock("LOCAL-WORKERD"), mode: "cold", bootsPerArm: boots,
      methodology: "alternating boots ABAB, Ready-on gated, first ping to fresh DO instance per boot; suspect samples flagged, never deleted",
      pooled: {
        still: summarize(samples.still.map((x) => x.ms), "still-per-shape"),
        twin: summarize(samples.twin.map((x) => x.ms), "twin-js"),
      },
      paired: pairedStats(samples.still.map((x) => x.ms), samples.twin.map((x) => x.ms), "still-per-shape", "twin-js"),
      rawSamples: samples,
    };
  } finally {
    rmSync(stillApp.tmp, { recursive: true, force: true });
    rmSync(twinDir, { recursive: true, force: true });
  }
}

async function modeCounting() {
  const port = 8931;
  const w = bootWorkerd(join(ROOT, "bench-counting"), port);
  try {
    await w.ready;
    const specs = [
      ["small", 2000], ["blob58", 200], ["row98", 200], ["notif", 2000], ["list1000", 200],
      ["fxseen-v1", 200], ["fxseen-v2", 200], ["fxseen-v2flat", 200], ["fxseen-v2str", 200],
      ["journal-inrow-0", 200], ["journal-inrow-100", 200], ["journal-inrow-1000", 100], ["journal-rows", 200], ["journal-alarm-inrow", 100], ["journal-alarm-rows", 200],
    ];
    const reps = Number(argVal("--reps", "5"));
    const perSpec = {};
    for (let r = 0; r < reps; r++) {
      const order = [...specs.slice(r % specs.length), ...specs.slice(0, r % specs.length)];
      for (const [spec, n] of order) {
        const res = await timedFetch(`http://127.0.0.1:${port}/bench/run?spec=${spec}&n=${n}`, { method: "POST" });
        const body = JSON.parse(res.text);
        (perSpec[spec] ??= []).push({ ...body, httpMs: +res.ms.toFixed(3), status: res.status });
      }
      log(`counting rep ${r} done`);
    }
    const out = { env: envBlock("LOCAL-WORKERD"), mode: "counting", reps, specs: {} };
    for (const [spec, arr] of Object.entries(perSpec)) {
      out.specs[spec] = {
        summaryUsPerIter: summarize(arr.map((x) => x.usPerIter), spec),
        summaryUsPerOp: summarize(arr.map((x) => x.usPerOp)),
        ops: arr[0].ops, bytes: arr[0].bytes, sampleJsonBytes: arr[0].sampleJsonBytes,
        reps: arr,
      };
    }
    return out;
  } finally {
    await w.stop();
  }
}

function dryRunTotal(appDir) {
  const out = execFileSync(WRANGLER, wranglerArgs(["deploy", "--dry-run"]), { cwd: appDir, encoding: "utf8", timeout: 300000 });
  const m = out.match(/Total Upload:\s*([\d.]+) KiB \/ gzip:\s*([\d.]+) KiB/);
  if (!m) throw new Error(`no Total Upload in dry-run for ${appDir}`);
  return { uploadKiB: Number(m[1]), gzipKiB: Number(m[2]) };
}

function esbuildBytes(entry, cwd) {
  const tmpOut = join(mkdtempSync(join(tmpdir(), "still-paired-esb-")), "out.js");
  execFileSync(join(ROOT, "node_modules/.bin/esbuild"),
    [entry, "--bundle", "--minify", "--format=esm", "--external:cloudflare:workers", "--external:node:async_hooks", `--outfile=${tmpOut}`, "--log-level=error"],
    { cwd, encoding: "utf8" });
  return readFileSync(tmpOut).length;
}

async function modeBundle() {
  const apps = [];
  const addStill = (label, srcText, extra, srcFile) => {
    const built = buildStillApp(srcText, extra, `bundle-${label}`);
    apps.push({ label, dir: built.outDir, entry: "src/index.ts", tmp: built.tmp });
  };
  // sentinel-full builds from examples/sentinel.still directly:
  {
    const tmp = mkdtempSync(join(tmpdir(), "still-paired-bundle-sentinel-"));
    const outDir = join(tmp, "app");
    execFileSync("node", ["dist/src/cli.js", "build", "examples/sentinel.still", "-o", outDir], { cwd: ROOT, encoding: "utf8" });
    apps.push({ label: "sentinel-full", dir: outDir, entry: "src/index.ts", tmp });
  }
  addStill("minimal-full", MINIMAL_SRC, []);
  addStill("specialized-minimal", MINIMAL_SRC, ["--specialize"]);
  addStill("shape-minimal", MINIMAL_SRC, ["--specialize", "--specialize-shape"]);
  addStill("shape-home", HOME_SRC, ["--specialize", "--specialize-shape"]);
  apps.push({ label: "twin-equivalent-home", dir: join(ROOT, "bench-equivalent-home"), entry: "index.js", tmp: null });
  apps.push({ label: "bench-default (NON-equivalent reference)", dir: join(ROOT, "bench-default"), entry: "index.js", tmp: null });
  apps.push({ label: "bench-fleet-ts", dir: join(ROOT, "bench-fleet-ts"), entry: "index.js", tmp: null });
  apps.push({ label: "bench-counting", dir: join(ROOT, "bench-counting"), entry: "index.js", tmp: null });
  try {
    const results = [];
    for (const app of apps) {
      const a = dryRunTotal(app.dir);
      const b = dryRunTotal(app.dir);
      const identical = a.uploadKiB === b.uploadKiB && a.gzipKiB === b.gzipKiB;
      results.push({
        label: app.label, dryRun1: a, dryRun2: b, deterministicIdentical: identical,
        esbuildAloneBytes: esbuildBytes(app.entry, app.dir),
      });
      log(`bundle ${app.label}: ${a.uploadKiB} KiB (identical=${identical})`);
    }
    return { env: envBlock("DET"), mode: "bundle", results };
  } finally {
    for (const app of apps) if (app.tmp) rmSync(app.tmp, { recursive: true, force: true });
  }
}

const MODES = { "node-cpu": modeNodeCpu, latency: modeLatency, cold: modeCold, counting: modeCounting, bundle: modeBundle };
if (!MODES[MODE]) {
  console.error(`unknown mode ${MODE}; expected ${Object.keys(MODES).join("|")}`);
  process.exit(2);
}
const result = await MODES[MODE]();
const outArg = argVal("--out", "");
if (outArg) writeFileSync(outArg, JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result, null, 2));
