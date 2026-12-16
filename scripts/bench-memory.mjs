#!/usr/bin/env node
/**
 * Memory and allocation rig (Phase 6 P3, [LOCAL-NODE]).
 *
 * One arm per process (no cross-arm heap contamination):
 *   node --expose-gc scripts/bench-memory.mjs still
 *   node --expose-gc scripts/bench-memory.mjs js
 *
 * Workload: 60,000 ping events at 60 s simulated spacing against the
 * sentinel-Home shape (state lastSeen, interval expectation metadata,
 * per-day request/write budget counters). Budgets are sized large in
 * both arms so the workload stays on the admitted path; this rig
 * measures allocation behavior, not budget rejection.
 *
 * Equivalence scope (stated, not hidden): both arms use the same
 * MemoryStore and perform the same logical store operations per ping
 * (budget bumps, state write, expectation metadata update). The JS arm
 * is a hand-written handler performing those operations directly. The
 * BlobKvStore coalescing layer and workerd SQLite serialization are
 * out of scope here; they are measured by the counting rigs, not this
 * in-process allocation rig.
 *
 * Measurements (real instrumentation, not heap proxies):
 *   - HeapProfiler allocation sampling (V8 precise sampling): total
 *     sampled selfSize and top allocating functions.
 *   - GC events: PerformanceObserver('gc') count and total duration.
 *   - Peak heapUsed sampled every 1,000 operations.
 *   - Retained heap: used_heap_size after forced GC at cycle boundaries.
 * Sampling perturbs execution; it is identical for both arms and runs
 * in separate processes.
 */
import { Session } from "node:inspector";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import v8 from "node:v8";
import { Engine, MemoryStore } from "../dist/src/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ARM = process.argv[2];
if (ARM !== "still" && ARM !== "js") {
  console.error("usage: node --expose-gc scripts/bench-memory.mjs <still|js>");
  process.exit(2);
}
if (typeof global.gc !== "function") {
  console.error("run with --expose-gc");
  process.exit(2);
}

const OPS = 120000;
const CYCLE = 15000;
const STEP_MS = 60000;
let clock = 1700000000000;
const now = () => clock;

const HOME_CONFIG = {
  name: "Home",
  budget: { cpuMs: 8, writesPerDay: 10000000, requestsPerDay: 10000000, neuronsPerDay: -1 },
  states: [{ name: "lastSeen", type: "Time", initial: 0 }],
  derived: [],
  handlers: [{ trigger: "ping", actions: [{ type: "setNow", field: "lastSeen" }] }],
  expectations: [{
    kind: "interval", name: "ping", event: "ping",
    everyMs: 60000, afterMs: 600000, suspectAfterMs: 180000,
    escalateTo: ["owner", "neighbour"],
  }],
};

class TwinPingModel {
  constructor(store) {
    this.store = store;
    if (store.get("state:lastSeen") === undefined) store.set("state:lastSeen", 0);
    if (store.get("exp:ping") === undefined) {
      store.set("exp:ping", { createdAt: now(), firedOffsets: [], intervals: [] });
    }
  }
  bump(kind, day) {
    const key = `budget:${kind}:${day}`;
    const v = (this.store.get(key) ?? 0) + 1;
    this.store.set(key, v);
    return v;
  }
  handlePing() {
    const t = now();
    const day = new Date(t).toISOString().slice(0, 10);
    this.bump("requests", day);
    this.store.set("state:lastSeen", t);
    this.bump("writes", day);
    const meta = this.store.get("exp:ping");
    const prev = meta.lastAt ?? meta.createdAt;
    meta.lastAt = t;
    meta.intervals = [...(meta.intervals ?? []), t - prev].slice(-20);
    this.store.set("exp:ping", meta);
    return { ok: true, notifications: [] };
  }
}

function makeArm() {
  const store = new MemoryStore();
  if (ARM === "still") {
    const engine = new Engine(HOME_CONFIG, store, { now });
    engine.init();
    return () => engine.handleEvent("ping", "");
  }
  const model = new TwinPingModel(store);
  return () => model.handlePing();
}

function walkProfile(root) {
  let totalSelf = 0;
  let nodes = 0;
  const byFn = new Map();
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n !== "object") continue;
    nodes++;
    const self = n.selfSize ?? 0;
    totalSelf += self;
    const fn = n.callFrame?.functionName || "(anonymous)";
    byFn.set(fn, (byFn.get(fn) ?? 0) + self);
    for (const c of n.children ?? []) stack.push(c);
    if (nodes > 5000000) break;
  }
  const top = [...byFn.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
    .map(([fn, bytes]) => ({ fn, sampledBytes: bytes }));
  return { totalSampledBytes: totalSelf, profileNodesWalked: nodes, topFunctions: top };
}

async function main() {
  const handle = makeArm();
  // Warmup outside every measured window: engine indexes, JIT, and the
  // inspector machinery itself allocate on first use.
  for (let i = 0; i < 5000; i++) { clock += STEP_MS; handle(); }
  const session = new Session();
  const post = (method, params = {}) => new Promise((res, rej) => session.post(method, params, (e, r) => (e ? rej(e) : res(r))));
  session.connect();
  await post("HeapProfiler.enable");
  await post("HeapProfiler.startSampling", { samplingInterval: 2048 });
  await post("HeapProfiler.stopSampling");
  global.gc();

  const gcEvents = [];
  const gcObserver = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) gcEvents.push({ kind: e.kind, durationMs: e.duration });
  });
  gcObserver.observe({ entryTypes: ["gc"] });
  await post("HeapProfiler.startSampling", { samplingInterval: 2048 });
  const retained = [];
  let peakHeapUsed = 0;
  let ok = 0;
  const t0 = performance.now();
  for (let i = 0; i < OPS; i++) {
    clock += STEP_MS;
    const r = handle();
    if (r.ok) ok++;
    if (i % 1000 === 999) {
      const h = process.memoryUsage().heapUsed;
      if (h > peakHeapUsed) peakHeapUsed = h;
    }
    if (i % CYCLE === CYCLE - 1) {
      global.gc();
      global.gc();
      retained.push({
        afterOps: i + 1,
        usedHeapSize: v8.getHeapStatistics().used_heap_size,
        heapUsed: process.memoryUsage().heapUsed,
      });
    }
  }
  const wallMs = performance.now() - t0;
  await new Promise((r) => setTimeout(r, 200));
  gcObserver.disconnect();
  const { profile } = await post("HeapProfiler.stopSampling");
  session.disconnect();
  global.gc();
  const sampling = walkProfile(profile.head);
  const gcByKind = {};
  for (const g of gcEvents) {
    gcByKind[g.kind] = gcByKind[g.kind] ?? { count: 0, durationMs: 0 };
    gcByKind[g.kind].count++;
    gcByKind[g.kind].durationMs += g.durationMs;
  }
  const result = {
    arm: ARM,
    rig: "[LOCAL-NODE]",
    ops: OPS,
    okCount: ok,
    wallMs: Math.round(wallMs),
    retainedAfterGc: retained,
    peakHeapUsedSampled: peakHeapUsed,
    gc: { eventCount: gcEvents.length, totalDurationMs: Math.round(gcEvents.reduce((a, g) => a + g.durationMs, 0) * 10) / 10, byKind: gcByKind },
    allocationSampling: sampling,
    finalUsedHeapSize: v8.getHeapStatistics().used_heap_size,
  };
  mkdirSync(join(ROOT, "results", "p6-memory"), { recursive: true });
  writeFileSync(join(ROOT, "results", "p6-memory", `${ARM}.json`), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
}

main();
