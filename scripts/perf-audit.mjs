#!/usr/bin/env node
/**
 * Performance audit harness for the Still runtime engine.
 *
 * Uses the built engine (dist/src/runtime/engine.js), mirroring
 * scripts/compare.mjs. Run `npm run build` first.
 *
 * Prints JSON to stdout. All timings are local Node numbers on an
 * in-memory store: ratios and store-op counts are the point; absolute
 * values will differ on workerd/SQLite-backed DO storage (where each
 * store.set is a SQLite write).
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import { Engine, MemoryStore } from "../dist/src/runtime/engine.js";
import { applyParsedImpl, parseDueText } from "../dist/src/runtime/parseDue.js";
import { createDerivedImpl } from "../dist/src/runtime/derived.js";
import { createAggEngineImpl } from "../dist/src/runtime/aggregate.js";
import { createSliceImpl } from "../dist/src/runtime/slice.js";

const root = process.cwd();
const results = { env: { node: process.version, platform: process.platform, arch: process.arch }, benches: {}, storeOps: {}, sizes: {} };
let sink = 0; // prevents dead-code elimination of pure calls

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/** Median-of-runs timing. fn(i) runs `iterations` times per run. */
function bench(iterations, runs, fn, warmupIterations = 2000) {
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

/** Store wrapper counting platform-level ops (reads/writes per logical action). */
class CountingStore {
  constructor(inner = new MemoryStore()) { this.inner = inner; this.reset(); }
  reset() { this.gets = 0; this.sets = 0; this.deletes = 0; this.lists = 0; }
  get(k) { this.gets++; return this.inner.get(k); }
  set(k, v) { this.sets++; this.inner.set(k, v); }
  delete(k) { this.deletes++; this.inner.delete(k); }
  list(p) { this.lists++; return this.inner.list(p); }
  snapshot(n) {
    return { events: n, getsPerEvent: +(this.gets / n).toFixed(2), setsPerEvent: +(this.sets / n).toFixed(2), deletesPerEvent: +(this.deletes / n).toFixed(2), listsPerEvent: +(this.lists / n).toFixed(2), gets: this.gets, sets: this.sets, deletes: this.deletes };
  }
}

// Configs mirroring examples/sentinel.still (Home + Invoice) and the
// derived-value example from scripts/compare.mjs. Budgets unlimited so
// throughput is not truncated by budget rejection (compare.mjs does the same).
const homeCfg = {
  name: "Home",
  budget: { cpuMs: 8, writesPerDay: -1, requestsPerDay: -1, neuronsPerDay: -1 },
  states: [{ name: "lastSeen", type: "Time", initial: 0 }],
  handlers: [{ trigger: "ping", actions: [{ type: "setNow", field: "lastSeen" }] }],
  expectations: [{ kind: "interval", name: "ping", event: "ping", everyMs: 60_000, afterMs: 600_000, escalateTo: ["owner", "neighbour"] }],
};
const calcCfg = {
  name: "Calc",
  budget: { cpuMs: 8, writesPerDay: -1, requestsPerDay: -1, neuronsPerDay: -1 },
  states: [
    { name: "price", type: "Number", initial: 10 },
    { name: "qty", type: "Number", initial: 2 },
  ],
  derived: [{ name: "total", expr: { kind: "bin", op: "+", left: { kind: "bin", op: "*", left: { kind: "ref", name: "price" }, right: { kind: "ref", name: "qty" } }, right: { kind: "number", value: 1 } } }],
  handlers: [{ trigger: "tick", actions: [{ type: "set", field: "price", value: 20 }] }],
  expectations: [],
};

// ---- 1. ping handleEvent (steady state) ----
{
  let now = Date.UTC(2026, 0, 1);
  const engine = new Engine(homeCfg, new MemoryStore(), { now: () => now, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl });
  engine.init();
  const writesBefore = engine.stats.logicalWrites;
  const N = 20_000;
  results.benches.pingHandleEvent = bench(N, 5, () => { now += 1000; sink += engine.handleEvent("ping").notifications.length; });
  results.benches.pingHandleEvent.logicalWritesPerEvent = +((engine.stats.logicalWrites - writesBefore) / (N * 5 + 2000)).toFixed(3); // state writes only, excl. budget/meta store writes (see storeOps)
}

// ---- 2. alarm() no-op (healthy, nothing due) ----
{
  let now = Date.UTC(2026, 0, 1);
  const engine = new Engine(homeCfg, new MemoryStore(), { now: () => now, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl });
  engine.init();
  engine.handleEvent("ping");
  const N = 20_000;
  results.benches.alarmNoop = bench(N, 5, () => { sink += engine.alarm().length; });
}

// ---- 3. getState with derived cache hits ----
{
  let now = Date.UTC(2026, 0, 1);
  const engine = new Engine(calcCfg, new MemoryStore(), { now: () => now, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl });
  engine.init();
  engine.getState(); // prime derived cache
  const before = { ...engine.derivedStats };
  const N = 20_000;
  results.benches.getStateDerivedHit = bench(N, 5, () => { sink += engine.getState()["total"]; });
  results.benches.getStateDerivedHit.derivedCacheHitsPerCall = +((engine.derivedStats.cacheHits - before.cacheHits) / (N * 5 + 2000)).toFixed(2);
  results.benches.getStateDerivedHit.derivedComputationsPerCall = +((engine.derivedStats.computations - before.computations) / (N * 5 + 2000)).toFixed(4);
}

// ---- 4. parseDueText on typical emails ----
const TYPICAL_EMAIL = [
  "From: billing@utility.example",
  "Subject: Your December invoice is ready",
  "",
  "Hello,",
  "Your statement is available. Amount due: $1,234.56.",
  "Please pay by 2026-12-31 to avoid a late fee. If a payment was already",
  "made by December 20, 2026, please disregard this reminder. Questions?",
  "Reply to this email or call support. Thank you for your business.",
].join("\n");
const MONTHNAME_EMAIL = TYPICAL_EMAIL.replace("2026-12-31", "31 December 2026");
const NODATE_EMAIL = "From: billing@utility.example\nSubject: Statement ready\nAmount due: $1,234.56. Please pay by the end of the month. Thank you.";
{
  const N = 20_000;
  const run = (text) => bench(N, 5, () => { const r = parseDueText(text); sink += (r.amount ?? 0) + (r.dueMs ?? 0) / 1e12; });
  results.benches.parseDueTextTypicalIsoEmail = { emailChars: TYPICAL_EMAIL.length, ...run(TYPICAL_EMAIL) };
  results.benches.parseDueTextMonthNameEmail = { emailChars: MONTHNAME_EMAIL.length, ...run(MONTHNAME_EMAIL) };
  results.benches.parseDueTextNoDateEmail = { emailChars: NODATE_EMAIL.length, ...run(NODATE_EMAIL) };
  results.benches.parseDueTextTypicalIsoEmail.parsed = parseDueText(TYPICAL_EMAIL);
}

// ---- 5. MemoryStore list / listNotifications at retention cap (1000) ----
{
  const store = new MemoryStore();
  const CAP = 1000;
  for (let i = 1; i <= CAP; i++) {
    store.set(`notif:${String(i).padStart(8, "0")}`, { ts: 1_700_000_000_000 + i, kind: "log", expectation: "ping", message: `notification ${i}`, targets: ["owner"] });
  }
  const listed = store.list("notif:");
  const engine = new Engine(homeCfg, store, { now: () => 0, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl });
  const N = 2_000;
  results.benches.memoryStoreList1000 = { count: listed.length, ...bench(N, 5, () => { sink += store.list("notif:").length; }, 200) };
  results.benches.engineListNotifications1000 = { count: engine.listNotifications().length, ...bench(N, 5, () => { sink += engine.listNotifications().length; }, 200) };
  results.benches.notificationsJsonBytesAtCap = Buffer.byteLength(JSON.stringify(engine.listNotifications()));
}

// ---- 6. Engine init (cold wake) ----
{
  const NOW = Date.UTC(2026, 0, 1);
  // (a) Restarted wake: store already initialized (the DO hibernation case).
  // Pre-seeded stores are allocated outside the timed loop and recycled.
  const seededStores = [];
  for (let s = 0; s < 16; s++) {
    const st = new MemoryStore();
    st.set("meta:initialized", true);
    st.set("state:lastSeen", NOW);
    st.set("exp:ping", { createdAt: NOW, lastAt: NOW, firedOffsets: [] });
    seededStores.push(st);
  }
  const N = 20_000;
  let idx = 0;
  results.benches.coldWakeConstructorPlusInit = bench(N, 5, () => {
    const e = new Engine(homeCfg, seededStores[idx++ & 15], { now: () => NOW, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl });
    e.init();
    sink += e.nextAlarmAt ?? 0;
  }, 500);
  // (b) First-ever init on an empty store (writes initial state/meta).
  const freshStores = Array.from({ length: 6000 }, () => new MemoryStore());
  let fidx = 0;
  results.benches.firstInitEmptyStore = bench(2000, 3, () => {
    const e = new Engine(homeCfg, freshStores[fidx++], { now: () => NOW, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl });
    e.init();
    sink += e.nextAlarmAt ?? 0;
  }, 0);
}

// ---- Store-op counts (steady state, separate from timing loops) ----
{
  let now = Date.UTC(2026, 0, 1);
  const counting = new CountingStore();
  const engine = new Engine(homeCfg, counting, { now: () => now, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl });
  engine.init();
  counting.reset();
  const PINGS = 1000;
  for (let i = 0; i < PINGS; i++) { now += 1000; engine.handleEvent("ping"); }
  results.storeOps.pingSteadyState = counting.snapshot(PINGS);
  results.storeOps.pingSteadyState.note = "unlimited budgets (bumpBudget early-returns, engine.ts:246-254)";
  // Same ping with finite budgets like examples/sentinel.still Home (requests 1500/day, writes 100000/day):
  // bumpBudget then write-throughs both counters on every event.
  {
    const finiteCfg = structuredClone(homeCfg);
    finiteCfg.budget.requestsPerDay = 1500;
    finiteCfg.budget.writesPerDay = 100_000;
    const fc = new CountingStore();
    const fe = new Engine(finiteCfg, fc, { now: () => now, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl });
    fe.init();
    fc.reset();
    for (let i = 0; i < PINGS; i++) { now += 1000; fe.handleEvent("ping"); }
    results.storeOps.pingFiniteBudgetsSentinelLike = { ...fc.snapshot(PINGS), note: "requests+writes budget counters write-through per event" };
  }
  engine.handleEvent("ping"); // refresh lastAt at current shared `now` so alarm() below is a true no-op
  counting.reset();
  const ALARMS = 1000;
  for (let i = 0; i < ALARMS; i++) engine.alarm();
  results.storeOps.alarmNoop = counting.snapshot(ALARMS);
  counting.reset();
  for (let i = 0; i < PINGS; i++) engine.getState();
  results.storeOps.getStateSteadyState = counting.snapshot(PINGS);

  // Cold-wake init reads against an already-initialized store (Home: 1 state, 1 expectation).
  const coldStore = new CountingStore();
  coldStore.inner.set("meta:initialized", true);
  coldStore.inner.set("state:lastSeen", now);
  coldStore.inner.set("exp:ping", { createdAt: now, lastAt: now, firedOffsets: [] });
  coldStore.reset();
  const cold = new Engine(homeCfg, coldStore, { now: () => now, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl });
  cold.init();
  results.storeOps.coldWakeInitHome = { gets: coldStore.gets, sets: coldStore.sets, deletes: coldStore.deletes, lists: coldStore.lists };
}

// ---- Dist sizes ----
for (const p of ["dist/src/runtime/engine.js", "dist/src/runtime/do.js", "dist/src/cli.js", "dist/src/parser.js", "dist/src/checker.js", "dist/src/compiler.js", "dist/src/lexer.js"]) {
  try { results.sizes[p] = statSync(join(root, p)).size; } catch { results.sizes[p] = null; }
}
results.sizes.runtimeJsTotal = (results.sizes["dist/src/runtime/engine.js"] ?? 0) + (results.sizes["dist/src/runtime/do.js"] ?? 0);

results.sink = sink;
console.log(JSON.stringify(results, null, 2));
