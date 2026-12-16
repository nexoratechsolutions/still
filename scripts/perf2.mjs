#!/usr/bin/env node
/**
 * PERF2: sustained mixed-workload profile of the Still engine (local Node,
 * dist/ build). Companion to scripts/perf-audit.mjs (post-audit fixes
 * landed; this harness targets what remains under sustained load).
 *
 * Default:  node scripts/perf2.mjs            (prints JSON)
 * Quick:    node scripts/perf2.mjs --quick
 * No prof:  node scripts/perf2.mjs --no-cpu-prof
 * Sustained loop only (used by the --cpu-prof child, also runnable alone):
 *           node scripts/perf2.mjs --sustained [--sustained-ms=3000]
 *
 * Workloads (engine.handleEvent unless noted):
 *  a ping-only baseline                     b ping + 15-node derived chain,
 *                                             invalidated every event
 *  c parse-due email events                 d slice processing of 10k lines
 *  e phi-expectation feed + alarm cycles    + allocation-sensitive ops:
 *    notifications at the 1000 cap, getState with derived (hit + recompute),
 *    BlobKvStore flush (sizes, puts, aged-blob scaling), slice checkpoint
 *    logical bytes (counting store, JSON-serialized size accounting).
 *
 * Local numbers are CPU floors on an in-memory store. Where workerd cost
 * differs qualitatively (SQLite serialization of stored values), the
 * counting-store sections report logical ops + serialized bytes so the
 * platform cost can be inferred from measured sizes, not guesses.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine, MemoryStore } from "../dist/src/runtime/engine.js";
import { BlobKvStore } from "../dist/src/runtime/blobstore.js";
import { meanStd, phiAccrual, phiThresholdMs, phiThresholds } from "../dist/src/runtime/phi.js";
import { applyParsedImpl, parseDueText } from "../dist/src/runtime/parseDue.js";
import { createDerivedImpl } from "../dist/src/runtime/derived.js";
import { createAggEngineImpl } from "../dist/src/runtime/aggregate.js";
import { createSliceImpl } from "../dist/src/runtime/slice.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(HERE, "..");
const SCRIPT = fileURLToPath(import.meta.url);
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const argVal = (name, def) => {
  const hit = args.find((a) => a.startsWith(name + "="));
  return hit ? Number(hit.slice(name.length + 1)) : def;
};
const QUICK = has("--quick");
const SCALE = QUICK ? 0.25 : 1;
const int = (n) => Math.max(1, Math.round(n * SCALE));
let sink = 0;

// ---------------------------------------------------------------- helpers
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
/** Median-of-runs bench. fn(i) runs `iterations` times per run. */
function bench(iterations, runs, fn, warmupIterations = 0) {
  for (let i = 0; i < warmupIterations; i++) fn(i);
  const times = [];
  for (let r = 0; r < runs; r++) {
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) fn(i);
    times.push(performance.now() - t0);
  }
  const ms = median(times);
  return {
    iterationsPerRun: iterations,
    runs,
    medianMsPerRun: +ms.toFixed(3),
    runMs: times.map((t) => +t.toFixed(3)),
    opsPerSec: Math.round((iterations / ms) * 1000),
    usPerOp: +((ms * 1000) / iterations).toFixed(3),
  };
}
const jsonBytes = (v) => Buffer.byteLength(JSON.stringify(v ?? null));

/** Store wrapper: op counts + serialized-byte accounting per key prefix. */
class CountingStore {
  constructor(inner = new MemoryStore()) { this.inner = inner; this.reset(); }
  reset() {
    this.gets = 0; this.sets = 0; this.deletes = 0; this.lists = 0;
    this.setBytes = 0; this.bytesByPrefix = {}; this.setsByPrefix = {};
  }
  get(k) { this.gets++; return this.inner.get(k); }
  set(k, v) {
    this.sets++;
    const p = k.split(":")[0] + ":";
    this.setsByPrefix[p] = (this.setsByPrefix[p] ?? 0) + 1;
    const b = jsonBytes(v);
    this.setBytes += b;
    this.bytesByPrefix[p] = (this.bytesByPrefix[p] ?? 0) + b;
    this.inner.set(k, v);
  }
  delete(k) { this.deletes++; this.inner.delete(k); }
  list(p, o) { this.lists++; return this.inner.list(p, o); }
  snapshot(n) {
    return {
      events: n,
      getsPerEvent: +(this.gets / n).toFixed(3), setsPerEvent: +(this.sets / n).toFixed(3),
      deletesPerEvent: +(this.deletes / n).toFixed(3), listsPerEvent: +(this.lists / n).toFixed(3),
      setBytesTotal: this.setBytes, setBytesPerEvent: Math.round(this.setBytes / n),
      setsByPrefix: this.setsByPrefix, setBytesByPrefix: this.bytesByPrefix,
    };
  }
}
/** Fake synchronous KV for BlobKvStore (stores references, like MemoryStore). */
class FakeKv {
  constructor() { this.m = new Map(); this.puts = 0; this.deletes = 0; this.lists = 0; this.listEntriesReturned = 0; this.lastPut = null; }
  get(k) { return this.m.get(k); }
  put(k, v) { this.puts++; this.lastPut = [k, v]; this.m.set(k, v); }
  delete(k) { this.deletes++; this.m.delete(k); }
  list(opts) {
    this.lists++;
    const out = [...this.m.entries()]
      .filter(([k]) => k.startsWith(opts.prefix) && (opts.startAfter === undefined || k > opts.startAfter))
      .sort(([a], [b]) => (a < b ? -1 : 1));
    const sliced = opts.limit !== undefined ? out.slice(0, opts.limit) : out;
    this.listEntriesReturned += sliced.length;
    return sliced;
  }
}

// ---------------------------------------------------------------- configs
const BUDGET = { cpuMs: 8, writesPerDay: -1, requestsPerDay: -1, neuronsPerDay: -1 };
const homeCfg = () => ({
  name: "Home", budget: { ...BUDGET },
  states: [{ name: "lastSeen", type: "Time", initial: 0 }],
  handlers: [{ trigger: "ping", actions: [{ type: "setNow", field: "lastSeen" }] }],
  expectations: [{ kind: "interval", name: "ping", event: "ping", everyMs: 60_000, afterMs: 600_000, escalateTo: ["owner", "neighbour"] }],
});
function derivedCfg() {
  const derived = [];
  for (let i = 0; i < 15; i++) {
    derived.push({
      name: `d${i}`,
      expr: i === 0
        ? { kind: "bin", op: "+", left: { kind: "bin", op: "*", left: { kind: "ref", name: "base" }, right: { kind: "ref", name: "mult" } }, right: { kind: "ref", name: "add" } }
        : { kind: "bin", op: "+", left: { kind: "bin", op: "*", left: { kind: "ref", name: `d${i - 1}` }, right: { kind: "ref", name: "mult" } }, right: { kind: "ref", name: "base" } },
    });
  }
  return {
    name: "Calc15", budget: { ...BUDGET },
    states: [
      { name: "base", type: "Number", initial: 1 },
      { name: "mult", type: "Number", initial: 2 },
      { name: "add", type: "Number", initial: 1 },
    ],
    derived,
    handlers: [{ trigger: "ping", actions: [{ type: "setExpr", field: "base", expr: { kind: "bin", op: "+", left: { kind: "ref", name: "base" }, right: { kind: "number", value: 1 } } }] }],
    expectations: [],
  };
}
const invoiceCfg = () => ({
  name: "Invoice", budget: { ...BUDGET },
  states: [
    { name: "amount", type: "Number", initial: 0 },
    { name: "due", type: "Time", initial: 0 },
    { name: "paid", type: "Bool", initial: false },
  ],
  handlers: [{ trigger: "email", actions: [{ type: "parseDue" }] }],
  expectations: [{ kind: "deadline", name: "paid", conditionField: "paid", byField: "due",
    reminders: [{ offsetMs: -259_200_000 }, { offsetMs: 0 }, { offsetMs: 604_800_000 }], proof: "receipt matches amount" }],
});
const phiCfg = () => ({
  name: "Home", budget: { ...BUDGET },
  states: [{ name: "lastSeen", type: "Time", initial: 0 }],
  handlers: [{ trigger: "ping", actions: [{ type: "setNow", field: "lastSeen" }] }],
  expectations: [{ kind: "interval", name: "ping", event: "ping", everyMs: 60_000, afterMs: 600_000,
    phi: { suspectPhi: 2, alertPhi: 4 }, escalateTo: ["owner"] }],
});
const sliceCfg = () => ({
  name: "Bulk", budget: { ...BUDGET },
  states: [],
  handlers: [{ trigger: "email", actions: [{ type: "slice", chunkSize: 100, name: "processLine" }] }],
  expectations: [],
});

const EMAIL = [
  "From: billing@utility.example",
  "Subject: Your December invoice is ready",
  "",
  "Hello,",
  "Your statement is available. Amount due: $1,234.56.",
  "Please pay by 2026-12-31 to avoid a late fee. If a payment was already",
  "made by December 20, 2026, please disregard this reminder. Questions?",
  "Reply to this email or call support. Thank you for your business.",
].join("\n");
const SLICE_LINES = 10_000;
const SLICE_PAYLOAD = Array.from({ length: SLICE_LINES }, (_, i) => `line-${i}`).join("\n");
const PHI_FEEDS_PER_CYCLE = 60;
const phiGap = (j) => 58_000 + (j % 5) * 1_000; // 58..62s deterministic jitter

function runFullSlice(engine, nowRef) {
  engine.handleEvent("email", SLICE_PAYLOAD);
  let invocations = 1;
  while (engine.nextAlarmAt !== null) {
    nowRef.v = engine.nextAlarmAt;
    engine.alarm();
    if (++invocations > 100_000) throw new Error("slice did not terminate");
  }
  return invocations;
}
function phiCycle(engine, nowRef) {
  let fired = 0;
  for (let j = 0; j < PHI_FEEDS_PER_CYCLE; j++) {
    nowRef.v += phiGap(j);
    engine.handleEvent("ping");
  }
  nowRef.v += 180_000;
  fired += engine.alarm().length;
  return fired;
}

// ------------------------------------------------- prototype (phi pair)
// Candidate shape for the one prioritized optimization is measured, NOT
// shipped: normInv Acklam coefficients hoisted to module constants and one
// shared meanStd for both thresholds (vs phiThresholdMs x2 per feed, each
// allocating the four coefficient arrays + recomputing mean/std).
const ACK_A = [-3.969683028665376e1, 2.209460984245205e2, -2.759285984469534e2, 1.383577518672690e2, -3.066479806614716e1, 2.506628277459239e0];
const ACK_B = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
const ACK_C = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838e0, -2.549732539343734e0, 4.374664141464968e0, 2.938163982698783e0];
const ACK_D = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996e0, 3.754408661907416e0];
function normInvHoisted(p) {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const plow = 0.02425, phigh = 1 - plow;
  // Same Horner evaluation order as phi.ts normInv, spelled out stepwise.
  if (p < plow || p > phigh) {
    const q = Math.sqrt(-2 * Math.log(p < plow ? p : 1 - p));
    let num = ACK_C[0];
    for (let i = 1; i < 6; i++) num = num * q + ACK_C[i];
    let den = ACK_D[0];
    for (let i = 1; i < 4; i++) den = den * q + ACK_D[i];
    den = den * q + 1;
    return p < plow ? num / den : -num / den;
  }
  const q = p - 0.5, r = q * q;
  let num = ACK_A[0];
  for (let i = 1; i < 6; i++) num = num * r + ACK_A[i];
  let den = ACK_B[0];
  for (let i = 1; i < 5; i++) den = den * r + ACK_B[i];
  den = den * r + 1;
  return num * q / den;
}
function phiThresholdPairCandidate(intervals, suspectPhi, alertPhi) {
  const { mean, std } = meanStd(intervals);
  return [
    mean + normInvHoisted(1 - Math.pow(10, -suspectPhi)) * std,
    mean + normInvHoisted(1 - Math.pow(10, -alertPhi)) * std,
  ];
}

// ---------------------------------------------------------------- sustained
function makeSustainedEngines() {
  const now = { v: Date.UTC(2026, 0, 1) };
  const mk = (cfg, opts = {}) => new Engine(cfg, new MemoryStore(), { phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl, now: () => now.v, ...opts });
  const home = mk(homeCfg());
  const derived = mk(derivedCfg());
  const invoice = mk(invoiceCfg());
  const phi = mk(phiCfg());
  let sliceProcessed = 0;
  const slice = mk(sliceCfg(), { customAction: () => { sliceProcessed++; } });
  for (const e of [home, derived, invoice, phi, slice]) e.init();
  return { now, home, derived, invoice, phi, slice, sliceCount: () => sliceProcessed };
}
function runSustained(msTarget) {
  const S = makeSustainedEngines();
  const t0 = performance.now();
  let cycles = 0, emails = 0, phiFeeds = 0, phiAlarms = 0, sliceSteps = 0, sliceActive = false;
  let localSink = 0;
  for (;;) {
    // (a) ping baseline
    S.now.v += 1000;
    localSink += S.home.handleEvent("ping").notifications.length;
    // (b) derived: invalidate every event, then read (forces recompute)
    S.now.v += 1000;
    S.derived.handleEvent("ping");
    localSink += S.derived.getState().d14;
    // (c) parse-due email
    S.now.v += 1000;
    localSink += S.invoice.handleEvent("email", EMAIL).notifications.length;
    emails++;
    // (e) phi feed (1 per cycle) + alarm every 60 cycles
    S.now.v += phiGap(cycles);
    S.phi.handleEvent("ping"); phiFeeds++;
    if (cycles % 60 === 59) { S.now.v += 180_000; localSink += S.phi.alarm().length; phiAlarms++; }
    // (d) one slice chunk step every 20 cycles
    if (cycles % 20 === 0) {
      if (sliceActive) { S.now.v = S.slice.nextAlarmAt ?? S.now.v; S.slice.alarm(); }
      else S.slice.handleEvent("email", SLICE_PAYLOAD);
      sliceSteps++;
      sliceActive = S.slice.nextAlarmAt !== null;
    }
    if (++cycles % 1024 === 0 && performance.now() - t0 >= msTarget) break;
  }
  return {
    mode: "sustained", targetMs: msTarget, elapsedMs: +(performance.now() - t0).toFixed(1),
    cycles, pingEvents: cycles, derivedReads: cycles, emailEvents: emails,
    phiFeeds, phiAlarms, sliceSteps, sliceItemsProcessed: S.sliceCount(), sink: localSink,
  };
}
if (has("--sustained")) {
  console.log(JSON.stringify(runSustained(argVal("--sustained-ms", argVal("--cpu-prof-ms", 3000)))));
  process.exit(0);
}

// ------------------------------------------------------------- cpu profile
function cpuProfileTop(msTarget) {
  const dir = mkdtempSync(join(tmpdir(), "still-perf2-"));
  try {
    const res = spawnSync(process.execPath,
      ["--cpu-prof", "--cpu-prof-dir", dir, SCRIPT, "--sustained", `--sustained-ms=${msTarget}`],
      { encoding: "utf8", cwd: ROOT, timeout: 120_000 });
    const file = readdirSync(dir).find((f) => f.endsWith(".cpuprofile"));
    if (!file) return { error: `no .cpuprofile produced (status=${res.status})`, stderr: (res.stderr ?? "").slice(0, 500) };
    let child = null;
    try { child = JSON.parse((res.stdout ?? "").trim().split("\n").pop()); } catch { /* profile is the point */ }
    const prof = JSON.parse(readFileSync(join(dir, file), "utf8"));
    const self = new Map();
    for (let i = 0; i < prof.samples.length; i++) {
      const id = prof.samples[i];
      self.set(id, (self.get(id) ?? 0) + (prof.timeDeltas[i] ?? 0));
    }
    const frameById = new Map(prof.nodes.map((n) => [n.id, n.callFrame]));
    const byFn = new Map();
    let totalUs = 0;
    for (const [id, t] of self) {
      totalUs += t;
      const f = frameById.get(id);
      if (!f) continue;
      const key = `${f.functionName || "(anonymous)"} @ ${(f.url || "").split("/").pop() || "(native)"}:${(f.lineNumber ?? -1) + 1}`;
      byFn.set(key, (byFn.get(key) ?? 0) + t);
    }
    const top = [...byFn.entries()]
      .map(([fn, us]) => ({ fn, selfUs: Math.round(us), selfPct: +(100 * us / totalUs).toFixed(2) }))
      .filter((x) => !x.fn.startsWith("(idle") && !x.fn.startsWith("(program") && !x.fn.startsWith("(root"))
      .sort((a, b) => b.selfUs - a.selfUs)
      .slice(0, 10);
    return { sustainedMsTarget: msTarget, child, totalSelfUs: Math.round(totalUs), samples: prof.samples.length, top10SelfTime: top };
  } catch (e) {
    return { error: String(e) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------- main
const results = {
  env: { node: process.version, platform: process.platform, arch: process.arch, quick: QUICK },
  benches: {}, storeOps: {}, allocations: {}, checks: {},
};
const T0 = Date.UTC(2026, 0, 1);

// (a) ping-only baseline
{
  const now = { v: T0 };
  const e = new Engine(homeCfg(), new MemoryStore(), { derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), parseDueApply: applyParsedImpl, parseDueImpl: parseDueText, now: () => now.v });
  e.init();
  results.benches.a_pingHandleEvent = bench(int(50_000), 5, () => { now.v += 1000; sink += e.handleEvent("ping").notifications.length; }, int(5_000));
  results.checks.pingLastSeenAdvanced = e.getState().lastSeen > T0;
}
// (b) ping + 15-node derived, invalidated each event
{
  const now = { v: T0 };
  const e = new Engine(derivedCfg(), new MemoryStore(), { derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), parseDueApply: applyParsedImpl, parseDueImpl: parseDueText, now: () => now.v });
  e.init();
  e.getState(); // prime
  const before = { ...e.derivedStats };
  results.benches.b1_pingPlusInvalidationOnly = bench(int(20_000), 5, () => { now.v += 1000; sink += e.handleEvent("ping").notifications.length; }, int(2_000));
  const afterB1 = { ...e.derivedStats };
  // handleEvent alone must invalidate (clear cache) without computing:
  results.benches.b1_pingPlusInvalidationOnly.derivedComputationsPerEvent = +((afterB1.computations - before.computations) / (int(20_000) * 5 + int(2_000))).toFixed(4);
  results.benches.b1_pingPlusInvalidationOnly.derivedCacheHitsPerEvent = +((afterB1.cacheHits - before.cacheHits) / (int(20_000) * 5 + int(2_000))).toFixed(3);
  const before2 = { ...e.derivedStats };
  results.benches.b2_pingPlusGetStateRecompute15 = bench(int(20_000), 5, () => { now.v += 1000; e.handleEvent("ping"); sink += e.getState().d14; }, int(2_000));
  const total2 = int(20_000) * 5 + int(2_000);
  results.benches.b2_pingPlusGetStateRecompute15.derivedComputationsPerOp = +((e.derivedStats.computations - before2.computations) / total2).toFixed(2);
  results.benches.b2_pingPlusGetStateRecompute15.derivedCacheHitsPerOp = +((e.derivedStats.cacheHits - before2.cacheHits) / total2).toFixed(2);
  const st = e.getState();
  results.checks.derived15_monotonic = st.d14 > st.d13 && st.d0 === st.base * st.mult + st.add;
}
// (c) parse-due email events (+ direct parser attribution)
{
  const now = { v: T0 };
  const e = new Engine(invoiceCfg(), new MemoryStore(), { now: () => now.v, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl() });
  e.init();
  results.benches.c_parseDueEmailHandleEvent = bench(int(20_000), 5, () => { now.v += 1000; sink += e.handleEvent("email", EMAIL).notifications.length; }, int(2_000));
  results.benches.c_parseDueTextDirect = { emailChars: EMAIL.length, ...bench(int(20_000), 5, () => { const r = parseDueText(EMAIL); sink += (r.amount ?? 0) + (r.dueMs ?? 0) / 1e12; }, int(2_000)) };
  const st = e.getState();
  results.checks.emailParsed = { amount: st.amount, paid: st.paid, dueSet: Number(st.due) > 0 };
}
// (d) slice processing 10k lines (full run = 1 op)
{
  const now = { v: T0 };
  let processed = 0;
  const e = new Engine(sliceCfg(), new MemoryStore(), { derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), parseDueApply: applyParsedImpl, parseDueImpl: parseDueText, now: () => now.v, customAction: () => { processed++; }, sliceImplFactory: createSliceImpl });
  e.init();
  const runs = 5, perRun = Math.max(2, int(10));
  const before = processed;
  results.benches.d_slice10kLinesFullRun = bench(perRun, runs, () => { sink += runFullSlice(e, now); }, 2);
  const promptItems = SLICE_LINES * (perRun * runs + 2);
  results.benches.d_slice10kLinesFullRun.itemsPerOp = SLICE_LINES;
  results.benches.d_slice10kLinesFullRun.usPerLine = +(results.benches.d_slice10kLinesFullRun.usPerOp / SLICE_LINES).toFixed(4);
  // invocationsPerRun filled in from the counting-store slice run below
  results.checks.sliceProcessedAllLines = processed - before === promptItems;
  results.checks.slicePayloadChars = SLICE_PAYLOAD.length;
}
// (e) phi-expectation feed + alarm cycles (1 op = 60 feeds + 1 alarm at +180s)
{
  const now = { v: T0 };
  const e = new Engine(phiCfg(), new MemoryStore(), { derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), parseDueApply: applyParsedImpl, parseDueImpl: parseDueText, now: () => now.v, phiImpl: { phiAccrual, phiThresholds } });
  e.init();
  let alerts = 0;
  const aligned = (n) => { const r = phiCycle(e, now); alerts += r; sink += r; };
  results.benches.e_phiFeedPlusAlarmCycle = bench(int(1_000), 5, aligned, int(50));
  results.benches.e_phiFeedPlusAlarmCycle.feedsPerOp = PHI_FEEDS_PER_CYCLE;
  results.benches.e_phiFeedPlusAlarmCycle.alarmsPerOp = 1;
  results.benches.e_phiFeedPlusAlarmCycle.usPerFeedApprox = +(results.benches.e_phiFeedPlusAlarmCycle.usPerOp / (PHI_FEEDS_PER_CYCLE + 1)).toFixed(3);
  const totalCycles = int(1_000) * 5 + int(50);
  results.checks.phiAlertsPerCycle = +(alerts / totalCycles).toFixed(3);
}
// phi threshold attribution: current pair vs hoisted/shared prototype
{
  const intervals = Array.from({ length: 20 }, (_, i) => 58_000 + (i % 5) * 1_000);
  const cur = [phiThresholdMs(intervals, 2), phiThresholdMs(intervals, 4)];
  const cand = phiThresholdPairCandidate(intervals, 2, 4);
  results.checks.phiPrototypeMaxAbsDiffMs = Math.max(Math.abs(cur[0] - cand[0]), Math.abs(cur[1] - cand[1]));
  results.benches.e2_phiThresholdPairCurrent = bench(int(50_000), 5, () => { sink += phiThresholdMs(intervals, 2) + phiThresholdMs(intervals, 4); }, int(5_000));
  results.benches.e3_phiThresholdPairPrototypeHoistedShared = bench(int(50_000), 5, () => { const p = phiThresholdPairCandidate(intervals, 2, 4); sink += p[0] + p[1]; }, int(5_000));
  // Both pair benches run in this process AFTER the (e) phi bench above
  // (sustained context, engine call sites already exercised phi.ts).
  for (const k of ["e2_phiThresholdPairCurrent", "e3_phiThresholdPairPrototypeHoistedShared"]) {
    results.benches[k].context = "same process after (e) bench; intervals length 20";
  }
}

// -------------------------------------------------------- store-op counts
{
  // ping steady state
  const now = { v: T0 };
  const cs = new CountingStore();
  const e = new Engine(homeCfg(), cs, { derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), parseDueApply: applyParsedImpl, parseDueImpl: parseDueText, now: () => now.v });
  e.init(); cs.reset();
  const N = 1_000;
  for (let i = 0; i < N; i++) { now.v += 1000; e.handleEvent("ping"); }
  results.storeOps.ping = cs.snapshot(N);
  // derived ping+getState
  const cs2 = new CountingStore();
  const e2 = new Engine(derivedCfg(), cs2, { derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), parseDueApply: applyParsedImpl, parseDueImpl: parseDueText, now: () => now.v });
  e2.init(); e2.getState(); cs2.reset();
  for (let i = 0; i < N; i++) { now.v += 1000; e2.handleEvent("ping"); e2.getState(); }
  results.storeOps.derivedPingPlusGetState = cs2.snapshot(N);
  // email
  const cs3 = new CountingStore();
  const e3 = new Engine(invoiceCfg(), cs3, { derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), parseDueApply: applyParsedImpl, parseDueImpl: parseDueText, now: () => now.v });
  e3.init(); cs3.reset();
  for (let i = 0; i < N; i++) { now.v += 1000; e3.handleEvent("email", EMAIL); }
  results.storeOps.parseDueEmail = cs3.snapshot(N);
  // phi cycle (100 cycles)
  const cs4 = new CountingStore();
  const now4 = { v: T0 };
  const e4 = new Engine(phiCfg(), cs4, { derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), parseDueApply: applyParsedImpl, parseDueImpl: parseDueText, now: () => now4.v });
  e4.init(); cs4.reset();
  for (let i = 0; i < 100; i++) phiCycle(e4, now4);
  results.storeOps.phiCycle = cs4.snapshot(100);
  // slice: one full 10k run under counting (serialized-byte accounting)
  const cs5 = new CountingStore();
  const now5 = { v: T0 };
  let processed5 = 0;
  const e5 = new Engine(sliceCfg(), cs5, { derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), parseDueApply: applyParsedImpl, parseDueImpl: parseDueText, sliceImplFactory: createSliceImpl, now: () => now5.v, customAction: () => { processed5++; } });
  e5.init(); cs5.reset();
  const invocations = runFullSlice(e5, now5);
  const sliceSnap = cs5.snapshot(1);
  results.benches.d_slice10kLinesFullRun.invocationsPerRun = invocations;
  results.storeOps.slice10kFullRun = {
    ...sliceSnap, invocations, sliceProcessingInvocations: invocations,
    itemsProcessed: processed5, lines: SLICE_LINES,
    sliceSets: cs5.setsByPrefix["slice:"] ?? 0,
    sliceSetBytes: cs5.bytesByPrefix["slice:"] ?? 0,
    perInvocationSliceSets: +(((cs5.setsByPrefix["slice:"] ?? 0)) / invocations).toFixed(2),
  };
  // one full SliceState JSON size vs cursor-only hypothetical (measured sizes)
  const fullState = { hash: "x", items: SLICE_PAYLOAD.split("\n"), index: 0, done: false };
  const cursorOnly = { hash: fullState.hash, index: 0, done: false, nextChunk: 100 };
  results.allocations.sliceStateJsonBytesFull = jsonBytes(fullState);
  results.allocations.sliceStateJsonBytesCursorOnlyHypothetical = jsonBytes(cursorOnly);
  results.allocations.sliceCheckpointRatioFullVsCursor = +(results.allocations.sliceStateJsonBytesFull / results.allocations.sliceStateJsonBytesCursorOnlyHypothetical).toFixed(1);
}

// -------------------------------------------- allocation-sensitive ops
{
  // notifications at cap (1000), MemoryStore path (engine harness path)
  const store = new MemoryStore();
  for (let i = 1; i <= 1000; i++) {
    store.set(`notif:${String(i).padStart(8, "0")}`, { ts: 1_700_000_000_000 + i, kind: "log", expectation: "ping", message: `notification ${i}`, targets: ["owner"] });
  }
  const eng = new Engine(homeCfg(), store, { derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), parseDueApply: applyParsedImpl, parseDueImpl: parseDueText, now: () => 0 });
  const rawList = store.list("notif:");
  results.allocations.notificationsAtCap = {
    count: rawList.length,
    jsonBytes1000: jsonBytes(eng.listNotifications(1000)),
    jsonBytesDefault100: jsonBytes(eng.listNotifications()),
    list1000: bench(int(2_000), 5, () => { sink += eng.listNotifications(1000).length; }, int(200)),
    listDefault100: bench(int(2_000), 5, () => { sink += eng.listNotifications().length; }, int(200)),
    memoryStoreList1000: bench(int(2_000), 5, () => { sink += store.list("notif:").length; }, int(200)),
  };
  // BlobKvStore list("notif:") limit forwarding: does the kv.list limit reach the KV?
  const kv = new FakeKv();
  for (let i = 1; i <= 1000; i++) kv.m.set(`notif:${String(i).padStart(8, "0")}`, { ts: i, kind: "log", message: `n${i}` });
  const blob = new BlobKvStore(kv);
  kv.listEntriesReturned = 0; kv.lists = 0;
  const got = blob.list("notif:", { limit: 100 });
  results.allocations.blobStoreListNotifLimit100 = {
    returnedToCaller: got.length, kvListCalls: kv.lists, kvEntriesFetched: kv.listEntriesReturned,
    note: "BlobKvStore.list drops opts.limit when calling kv.list (blobstore.ts list()); limit applied after merge+sort",
  };
  // getState with derived: cache-hit vs forced recompute (15-node)
  const now = { v: T0 };
  const e = new Engine(derivedCfg(), new MemoryStore(), { derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), parseDueApply: applyParsedImpl, parseDueImpl: parseDueText, now: () => now.v });
  e.init(); e.getState();
  results.allocations.getStateDerived15CacheHit = bench(int(50_000), 5, () => { sink += e.getState().d14; }, int(5_000));
  const before = { ...e.derivedStats };
  results.allocations.getStateDerived15CacheHit.derivedComputationsPerCall =
    +((e.derivedStats.computations - before.computations) / (int(50_000) * 5 + int(5_000))).toFixed(4);
  // recompute-only: invalidate via one ping per timed op is bench b2; here
  // isolate getState-after-invalidate by timing ping+getState minus b1 in doc.
  // BlobKvStore flush: steady ping blob (Home) + aged synthetic blob scaling
  {
    const kv2 = new FakeKv();
    const blob2 = new BlobKvStore(kv2);
    const now2 = { v: T0 };
    const e2 = new Engine(homeCfg(), blob2, { derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), parseDueApply: applyParsedImpl, parseDueImpl: parseDueText, now: () => now2.v });
    e2.init(); blob2.flush();
    const putsAfterInit = kv2.puts;
    results.allocations.blobFlushPingOp = bench(int(20_000), 5, () => { now2.v += 1000; e2.handleEvent("ping"); blob2.flush(); sink += blob2.pending; }, int(2_000));
    const blobVal = kv2.get("blob:main");
    results.allocations.blobFlushPingOp.blobJsonBytes = jsonBytes(blobVal);
    results.allocations.blobFlushPingOp.blobKeyCount = blobVal ? Object.keys(blobVal).length : 0;
    results.allocations.blobFlushPingOp.kvPutsAfterInitPerOpApprox = +((kv2.puts - putsAfterInit) / (int(20_000) * 5 + int(2_000))).toFixed(3);
    results.allocations.blobFlushPingOp.note = "op = handleEvent(ping) + BlobKvStore.flush() (do-base.ts per-request pattern); fake KV stores references, JSON bytes measured separately";
    // aged synthetic blob: 180 days of budget day-keys (2/day) + 50 state + 20 exp keys
    const aged = { __v: 1 };
    for (let d = 0; d < 180; d++) {
      const day = new Date(T0 + d * 86_400_000).toISOString().slice(0, 10);
      aged[`budget:${day}:requests`] = 1000; aged[`budget:${day}:writes`] = 2000;
    }
    for (let i = 0; i < 50; i++) aged[`state:f${i}`] = i;
    for (let i = 0; i < 20; i++) aged[`exp:e${i}`] = { createdAt: T0, lastAt: T0, firedOffsets: [], intervals: Array(20).fill(60_000) };
    const kv3 = new FakeKv();
    kv3.m.set("blob:main", aged);
    const blob3 = new BlobKvStore(kv3);
    blob3.get("state:f0"); // load blob once (authoritative)
    const agedBytes = jsonBytes(aged);
    const agedBench = bench(int(5_000), 5, () => { blob3.set("state:f0", sink % 97); blob3.flush(); }, int(500));
    results.allocations.blobFlushAgedSynthetic = {
      ...agedBench, agedBlobEntryCount: Object.keys(aged).length - 1, agedBlobJsonBytes: agedBytes,
      note: "synthetic aged blob (180d budget day-keys + 50 states + 20 exps), set+flush per op on BlobKvStore directly",
    };
  }
}

// ---------------------------------------------------------------- cpu prof
if (!has("--no-cpu-prof")) {
  results.cpuProfile = cpuProfileTop(argVal("--cpu-prof-ms", QUICK ? 1500 : 3000));
}

results.sink = sink;
console.log(JSON.stringify(results, null, 2));
