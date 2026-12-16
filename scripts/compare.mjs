#!/usr/bin/env node
/**
 * Comparison harness: Still vs the default hand-rolled approach
 * (cron polling + naive KV writes + unsliced CPU work), with real
 * local measurements for Still (and Penelope, if cloned in research/).
 *
 * Invocation/write counts are exact arithmetic over a 30-day window.
 * Timings are local Node/workerd numbers — labeled as such; edge CPU
 * differs in absolute terms, ratios and counts are the point.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { compile, costReportFor } from "../dist/src/compiler.js";
import { parse } from "../dist/src/parser.js";
import { Engine, MemoryStore, Slicer, WriteBatcher } from "../dist/src/runtime/engine.js";
import { createDerivedImpl } from "../dist/src/runtime/derived.js";
import { createAggEngineImpl } from "../dist/src/runtime/aggregate.js";
import { applyParsedImpl, parseDueText } from "../dist/src/runtime/parseDue.js";

const root = process.cwd();
const results = { scenarios: {}, still: {}, penelope: null, sizes: {} };

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// ---------- 1. Quota-count scenarios (exact arithmetic, 30 days) ----------
const DAYS = 30;
const MINUTES = DAYS * 24 * 60; // 43,200
results.scenarios["deadline-reminders-30d"] = {
  cronPollingInvocations: MINUTES, // check every minute for 30 days
  stillAlarmInvocations: 3, // due-3d, due, due+7d (first two inside window + event handlers)
  penelopeProcessInvocations: "one pause + one external resume per wait (needs an external scheduler to resume it)",
};
results.scenarios["silence-watch-30d-ping-every-1m"] = {
  sourcePingEvents: MINUTES,
  cronPollingInvocations: MINUTES * 2, // pings + checker sweeps
  stillCheckerInvocations: MINUTES, // pings only; zero sweeps (alarm set at deadline)
  penelopeModelNote: `if modelled as wait_for per ping: ${MINUTES} process resumes x ~35ms Node boot ~= ${Math.round(MINUTES * 0.035)}s of pure boot overhead`,
};
{
  // KV writes for a hot counter: naive vs batched (hourly flush, counters coalesce by key in DO memory)
  const setsPerDay = 10_000;
  let sinkWrites = 0;
  const b = new WriteBatcher(() => sinkWrites++, { maxBatch: 10_000, flushIntervalMs: 3_600_000, now: () => 0 });
  // simulate 24 hourly flushes of coalesced counter keys
  for (let h = 0; h < 24; h++) {
    for (let i = 0; i < setsPerDay / 24; i++) b.set("counter", i);
    b.flush();
  }
  results.scenarios["hot-counter-writes-per-day"] = {
    naiveKvWrites: setsPerDay,
    kvFreeLimitPerDay: 1000,
    stillBatchedSinkWrites: sinkWrites,
    batcherStats: b.stats,
  };
}

// ---------- 2. Still engine microbenchmarks (local Node) ----------
{
  const src = readFileSync(join(root, "examples/sentinel.still"), "utf8");
  const program = parse(src);
  const home = program.actors.find((a) => a.name === "Home");
  const { toActorConfig } = await import("../dist/src/compiler.js");
  const cfg = toActorConfig(home);
  cfg.budget.requestsPerDay = -1;
  cfg.budget.writesPerDay = -1;
  let now = Date.UTC(2026, 0, 1);
  const engine = new Engine(cfg, new MemoryStore(), { now: () => now });
  engine.init();
  const N = 20_000;
  const runs = [];
  for (let rep = 0; rep < 3; rep++) {
    now = Date.UTC(2026, 0, 1) + rep;
    const t0 = performance.now();
    for (let i = 0; i < N; i++) {
      now += 1000;
      engine.handleEvent("ping");
    }
    runs.push(performance.now() - t0);
  }
  const pingMs = median(runs);
  results.still.pingEvent = { ops: N, medianMs: +pingMs.toFixed(2), usPerEvent: +(pingMs * 1000 / N).toFixed(2) };

  // Alarm no-op cost (healthy: nothing due).
  const t1 = performance.now();
  for (let i = 0; i < N; i++) engine.alarm();
  results.still.alarmNoop = { usPerCall: +(((performance.now() - t1) * 1000) / N).toFixed(2) };

  // Derived memoization: repeated reads don't recompute.
  const calcSrc = `
    actor Calc { budget cpu 8ms; state price: Number = 10; state qty: Number = 2;
      derived total: Number = price * qty + 1;
      on tick -> state.price = 20; }`;
  const calc = parse(calcSrc).actors[0];
  const ce = new Engine(toActorConfig(calc), new MemoryStore(), { now: () => now, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), parseDueImpl: parseDueText, parseDueApply: applyParsedImpl });
  ce.init();
  ce.getState(); ce.getState(); ce.getState();
  results.still.derived = { value: ce.getState()["total"], computationsAfter3Reads: ce.derivedStats.computations, cacheHits: ce.derivedStats.cacheHits };
  ce.handleEvent("tick");
  results.still.derived.afterTick = ce.getState()["total"];

  // Slicer: total work vs max chunk time (local).
  const items = Array.from({ length: 200_000 }, (_, i) => i);
  let maxChunkMs = 0;
  let chunkStart = 0;
  const slicer = new Slicer(items, 5_000, (x) => { void x; });
  const t2 = performance.now();
  // time individual chunks via manual loop
  let r = slicer.next();
  while (!r.done) { chunkStart = performance.now(); r = slicer.next(); maxChunkMs = Math.max(maxChunkMs, performance.now() - chunkStart); }
  results.still.slicer = { items: items.length, chunks: slicer.stats.chunks, totalMs: +(performance.now() - t2).toFixed(2), maxChunkMs: +maxChunkMs.toFixed(3) };
}

// ---------- 3. CLI boot + RSS: Still vs Penelope `check` ----------
function measureCli(command, args, label) {
  if (!existsSync(command) && !command.startsWith("node")) return null;
  const times = [];
  let rssKb = null;
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    const res = spawnSync(command, args, { encoding: "utf8", cwd: root });
    times.push(performance.now() - t0);
    if (res.status !== 0 && i === 0) return { label, error: (res.stderr || res.stdout || "").slice(0, 200) };
  }
  // RSS via /usr/bin/time -v (Linux)
  const timed = spawnSync("/usr/bin/time", ["-f", "%M", command, ...args], { encoding: "utf8", cwd: root });
  const m = (timed.stderr || "").match(/^(\d+)\s*$/m);
  if (m) rssKb = Number(m[1]);
  return { label, medianMs: +median(times).toFixed(1), maxRssKb: rssKb };
}
results.still.cliCheck = measureCli("node", ["dist/src/cli.js", "check", "examples/sentinel.still"], "still check sentinel.still (2 actors)");

const penDir = join(root, "research/penelope");
if (existsSync(join(penDir, "bin/penelope"))) {
  const t = [];
  let rss = null;
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    spawnSync(join(penDir, "bin/penelope"), ["check", "examples/08-24h-agent.pen"], { encoding: "utf8", cwd: penDir });
    t.push(performance.now() - t0);
  }
  const timed = spawnSync("/usr/bin/time", ["-f", "%M", join(penDir, "bin/penelope"), "check", "examples/08-24h-agent.pen"], { encoding: "utf8", cwd: penDir });
  const m = (timed.stderr || "").match(/^(\d+)\s*$/m);
  if (m) rss = Number(m[1]);
  const snap = join(penDir, "examples/01-toplevel-pause.penz");
  results.penelope = {
    cliCheck: { medianMs: +median(t).toFixed(1), maxRssKb: rss },
    note: "Local Node process per invocation; snapshot is a local .penz file; resume requires an external trigger (CLI/cron/coordinator).",
    snapshotBytesTrivialExample: existsSync(snap) ? statSync(snap).size : null,
    distJsBytes: readdirSync(join(penDir, "dist")).filter((f) => f.endsWith(".js")).reduce((s, f) => s + statSync(join(penDir, "dist", f)).size, 0),
  };
}

// ---------- 4. Sizes ----------
function dirBytes(dir, filter) {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir, { recursive: true })
    .map((f) => join(dir, f.toString()))
    .filter((p) => statSync(p).isFile() && filter(p))
    .reduce((s, p) => s + statSync(p).size, 0);
}
results.sizes = {
  stillRuntimeJsBytes: dirBytes(join(root, "dist/src/runtime"), (p) => p.endsWith(".js")),
  stillCompilerJsBytes: dirBytes(join(root, "dist/src"), (p) => p.endsWith(".js") && !p.includes("runtime")),
  generatedDemoTotalBytes: dirBytes(join(root, "demo-app"), () => true),
};

writeFileSync(join(root, "comparison-results.json"), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
