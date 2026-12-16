#!/usr/bin/env node
/**
 * Prototype: automatic incremental computation for Still `derived` values.
 *
 * Question: does push / hybrid propagation with a dependency graph beat
 * optimized hand-written JS memoization by enough to justify building it
 * into Still's compiler/runtime (possibly persisted in actor storage)?
 *
 * Three implementations over ONE shared 100-node derived graph:
 *   (a) baseline — the shipping Engine (dist/src/runtime/engine.js):
 *       lazy pull, AST interpretation (evalExpr allocates a Map per node),
 *       per-write transitive cache deletion in setState. This is the
 *       current src/runtime/engine.ts semantics, unmodified.
 *   (b) push — eager propagation: writes accumulate into a batch, flush()
 *       once per batch scans a precomputed topological order and
 *       recomputes a node iff a direct dependency actually changed value
 *       (early cutoff: an unchanged recomputation does not propagate).
 *       Evaluation is precompiled closures over a flat values array —
 *       the "optimized hand-written JS" form, deliberately not AST eval.
 *   (c) hybrid — Salsa-style revision stamps (O(1) write: bump a global
 *       revision, record field changedAt; no traversal, no deletion) +
 *       lazy pull with early-cutoff checks (verifiedAt/changedAt) +
 *       promotion: a node read >= HOT_READS times (and its derived
 *       ancestors) becomes "hot" and is flushed eagerly at batch end.
 *       Non-hot nodes stay pull-only. The pull path of (c) over the same
 *       precompiled graph is the optimized-lazy decomposition reference:
 *       (b)/(c)-minus-(a) conflates compilation with policy; (b) vs (c)
 *       isolates policy.
 *
 * Graph (100 derived, 2 fields a=idx0, b=idx1; derived d_i = unified 2+i):
 *   SegA    d0..d24   deps a only (fib-shaped chain)
 *   SegS    d25..d49  shield branch: d25 = (a-a)*d24+5 (always 5, deps a,d24),
 *                     d26..d49 chain on d25. SYNTHETIC early-cutoff probe:
 *                     real Still arithmetic has no trunc/clamp/min/max, so
 *                     a value-preserving shield this clean is an upper
 *                     bound, not a typical program (see PROTO doc).
 *   SegB    d50..d74  deps b head (d50), a at d51, then fib chain
 *   SegTop  d75..d99  deps SegB head, then fib chain; sink d99
 * Sinks: d24 (A), d49 (Shield), d74 (B), d99 (Top). readTop demands
 * SegB+SegTop (50), readShield demands SegA+SegS (26), readAll demands 100.
 *
 * Requires `npm run build` first (imports dist engine for the baseline).
 * Prints ONLY JSON to stdout. Exit non-zero if any correctness check fails.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

const distEngine = join(process.cwd(), "dist/src/runtime/engine.js");
if (!existsSync(distEngine)) {
  console.error(`missing ${distEngine} — run: npm run build  (in /home/ubuntu/still)`);
  process.exit(1);
}
const { Engine, MemoryStore } = await import(distEngine);

// ---------------------------------------------------------------- graph ---
const U = (i) => 2 + i; // unified index of derived d_i
const FA = 0, FB = 1;
const num = (value) => ({ kind: "number", value });
const ref = (name) => ({ kind: "ref", name });
const bin = (op, left, right) => ({ kind: "bin", op, left, right });

const nodeDefs = []; // {name, deps:[unified], ast, fn:(v)=>number}
function def(i, deps, ast, fn) {
  nodeDefs[i] = { name: `d${i}`, deps, ast, fn };
}
def(0, [FA], bin("+", bin("*", ref("a"), num(2)), num(1)), (v) => v[FA] * 2 + 1);
def(1, [U(0)], bin("+", ref("d0"), num(3)), (v) => v[U(0)] + 3);
for (let i = 2; i <= 24; i++)
  def(i, [U(i - 1), U(i - 2)], bin("+", ref(`d${i - 1}`), ref(`d${i - 2}`)), (v) => v[U(i - 1)] + v[U(i - 2)]);
def(25, [FA, U(24)], bin("+", bin("*", bin("-", ref("a"), ref("a")), ref("d24")), num(5)), (v) => (v[FA] - v[FA]) * v[U(24)] + 5);
def(26, [U(25)], bin("+", ref("d25"), num(1)), (v) => v[U(25)] + 1);
for (let i = 27; i <= 49; i++)
  def(i, [U(i - 1)], bin("+", ref(`d${i - 1}`), num(1)), (v) => v[U(i - 1)] + 1);
def(50, [FB], bin("+", bin("*", ref("b"), num(3)), num(1)), (v) => v[FB] * 3 + 1);
def(51, [U(50), FA], bin("+", ref("d50"), ref("a")), (v) => v[U(50)] + v[FA]);
for (let i = 52; i <= 74; i++)
  def(i, [U(i - 1), U(i - 2)], bin("+", ref(`d${i - 1}`), ref(`d${i - 2}`)), (v) => v[U(i - 1)] + v[U(i - 2)]);
def(75, [U(74)], bin("+", ref("d74"), num(2)), (v) => v[U(74)] + 2);
for (let i = 76; i <= 99; i++)
  def(i, [U(i - 1), U(i - 2)], bin("+", ref(`d${i - 1}`), ref(`d${i - 2}`)), (v) => v[U(i - 1)] + v[U(i - 2)]);

const N = 100, NU = 102;
for (let i = 0; i < N; i++) for (const d of nodeDefs[i].deps) if (d >= U(i)) throw new Error(`not topo: d${i} depends on ${d}`);

// dependents adjacency over unified indices (push graph edges)
const dependents = Array.from({ length: NU }, () => []);
let edgeCount = 0;
for (let i = 0; i < N; i++) for (const d of nodeDefs[i].deps) { dependents[d].push(U(i)); edgeCount++; }

function referenceAll(a, b) {
  const v = new Array(NU); v[FA] = a; v[FB] = b;
  for (let i = 0; i < N; i++) v[U(i)] = nodeDefs[i].fn(v);
  return v.slice(2);
}

// ------------------------------------------------------------- baseline ---
class Baseline {
  constructor() {
    const cfg = {
      name: "Proto", budget: { cpuMs: 8, writesPerDay: -1, requestsPerDay: -1, neuronsPerDay: -1 },
      states: [{ name: "a", type: "Number", initial: 1 }, { name: "b", type: "Number", initial: 2 }],
      derived: nodeDefs.map((d) => ({ name: d.name, expr: d.ast })),
      handlers: [], expectations: [],
    };
    this.engine = new Engine(cfg, new MemoryStore(), { now: () => 0 });
    this.engine.getState(); // prime caches (snapshot counters after this)
  }
  write(field, val) { this.engine.setField(field, val); }
  endBatch() { /* lazy: nothing to flush; invalidation already happened per write */ }
  read(i) { return this.engine.getDerived(`d${i}`); }
  readAll() { const s = this.engine.getState(); return nodeDefs.map((d) => s[d.name]); }
  recomputes() { return this.engine.derivedStats.computations; }
  extra() { return { cacheHits: this.engine.derivedStats.cacheHits }; }
}

// ----------------------------------------------------------------- push ---
class Push {
  constructor(a = 1, b = 2) {
    this.vals = new Array(NU); this.vals[FA] = a; this.vals[FB] = b;
    for (let i = 0; i < N; i++) this.vals[U(i)] = nodeDefs[i].fn(this.vals);
    this.changedFields = new Set();
    this.recomputes = 0;
  }
  write(u, val) { if (this.vals[u] !== val) { this.vals[u] = val; this.changedFields.add(u); } }
  endBatch() { this.flush(); }
  flush() {
    if (!this.changedFields.size) return;
    const changed = new Set(this.changedFields); this.changedFields.clear();
    for (let i = 0; i < N; i++) { // index order is a valid topo order (asserted above)
      const u = U(i);
      let stale = false;
      for (const d of nodeDefs[i].deps) if (changed.has(d)) { stale = true; break; }
      if (!stale) continue;
      const nv = nodeDefs[i].fn(this.vals); this.recomputes++;
      if (nv !== this.vals[u]) { this.vals[u] = nv; changed.add(u); } // early cutoff
    }
  }
  read(i) { return this.vals[U(i)]; }
  readAll() { return this.vals.slice(2); }
  recomputesNow() { return this.recomputes; }
  extra() { return {}; }
}

// --------------------------------------------------------------- hybrid ---
const HOT_READS = 8;
class Hybrid {
  constructor(a = 1, b = 2) {
    this.vals = new Array(NU); this.vals[FA] = a; this.vals[FB] = b;
    this.changedAt = new Int32Array(NU); this.verifiedAt = new Int32Array(NU);
    this.demand = new Int32Array(NU); this.hot = new Uint8Array(NU);
    this.rev = 0; this.recomputes = 0;
    for (let i = 0; i < N; i++) this.vals[U(i)] = nodeDefs[i].fn(this.vals);
  }
  write(u, val) { // O(1): bump revision, no traversal, no cache deletion
    if (this.vals[u] === val) return;
    this.vals[u] = val; this.changedAt[u] = ++this.rev;
  }
  endBatch() { // push hot subgraph only, in topo order
    for (let i = 0; i < N; i++) if (this.hot[U(i)]) this.ensure(U(i));
  }
  ensure(u) {
    if (this.verifiedAt[u] === this.rev) return this.vals[u];
    const deps = nodeDefs[u - 2].deps;
    for (const d of deps) if (d >= 2) this.ensure(d);
    let stale = false;
    for (const d of deps) if (this.changedAt[d] > this.verifiedAt[u]) { stale = true; break; }
    if (stale) {
      const nv = nodeDefs[u - 2].fn(this.vals); this.recomputes++;
      if (nv !== this.vals[u]) { this.vals[u] = nv; this.changedAt[u] = this.rev; } // early cutoff
    }
    this.verifiedAt[u] = this.rev;
    return this.vals[u];
  }
  promote(u) { // hot = node + transitive derived ancestors
    const stack = [u];
    while (stack.length) {
      const x = stack.pop();
      if (this.hot[x]) continue; this.hot[x] = 1;
      for (const d of nodeDefs[x - 2].deps) if (d >= 2) stack.push(d);
    }
  }
  read(i) {
    const u = U(i); this.demand[u]++;
    const v = this.ensure(u);
    if (!this.hot[u] && this.demand[u] >= HOT_READS) this.promote(u);
    return v;
  }
  readAll() { const out = new Array(N); for (let i = 0; i < N; i++) out[i] = this.read(i); return out; }
  recomputesNow() { return this.recomputes; }
  hotCount() { let c = 0; for (let i = 2; i < NU; i++) c += this.hot[i]; return c; }
  extra() { return { hotNodes: this.hotCount() }; }
}

// Uniform impl adapters (baseline uses field names, push/hybrid unified idx)
function makeImpl(kind) {
  if (kind === "baseline") { const b = new Baseline(); return {
    writeA: (v) => b.write("a", v), writeB: (v) => b.write("b", v), endBatch: () => b.endBatch(),
    read: (i) => b.read(i), readAll: () => b.readAll(), recomputes: () => b.recomputes(), extra: () => b.extra(), raw: b }; }
  const Cls = kind === "push" ? Push : Hybrid;
  const o = new Cls();
  return { writeA: (v) => o.write(FA, v), writeB: (v) => o.write(FB, v), endBatch: () => o.endBatch(),
    read: (i) => o.read(i), readAll: () => o.readAll(),
    recomputes: () => (o.recomputesNow ? o.recomputesNow() : o.recomputes), extra: () => o.extra(), raw: o };
}
const seq = (cycle, k) => ((cycle * 31 + k * 7) % 900) + 2; // consecutive writes always differ, bounded, never the initial 1

// ------------------------------------------------------------ workloads ---
// Each returns {writes, reads} primitive ops for one cycle; sink accumulates reads.
const WORKLOADS = {
  burstReadAll: { countCycles: 10, run(impl, c, s) {
    for (let k = 0; k < 20; k++) impl.writeA(seq(c, k));
    impl.endBatch();
    for (const v of impl.readAll()) s.sink += v;
    return { writes: 20, reads: 100 }; } },
  burstReadShield: { countCycles: 10, run(impl, c, s) {
    for (let k = 0; k < 20; k++) impl.writeA(seq(c, k));
    impl.endBatch();
    s.sink += impl.read(49);
    return { writes: 20, reads: 1 }; } },
  burstReadTop: { countCycles: 10, run(impl, c, s) {
    for (let k = 0; k < 20; k++) impl.writeA(seq(c, k));
    impl.endBatch();
    s.sink += impl.read(99);
    return { writes: 20, reads: 1 }; } },
  interleavedReadAll: { countCycles: 3, run(impl, c, s) {
    for (let k = 0; k < 20; k++) { impl.writeA(seq(c * 20, k)); impl.endBatch(); for (const v of impl.readAll()) s.sink += v; }
    return { writes: 20, reads: 2000 }; } },
  interleavedReadTop: { countCycles: 10, run(impl, c, s) {
    for (let k = 0; k < 20; k++) { impl.writeA(seq(c * 20, k)); impl.endBatch(); s.sink += impl.read(99); }
    return { writes: 20, reads: 20 }; } },
  readMostlyTop: { countCycles: 10, run(impl, c, s) {
    impl.writeA(seq(c, 0)); impl.endBatch();
    for (let k = 0; k < 200; k++) s.sink += impl.read(99);
    return { writes: 1, reads: 200 }; } },
};
const KINDS = ["baseline", "push", "hybrid"];
const checks = [];
function check(name, ok, detail = "") { checks.push({ name, ok, detail }); if (!ok) throw new Error(`check failed: ${name} ${detail}`); }

// ---------------------------------------------------------- correctness ---
{
  const ref = referenceAll(7, 11);
  const b = makeImpl("baseline"), p = makeImpl("push"), h = makeImpl("hybrid");
  for (const [label, impl] of [["baseline", b], ["push", p], ["hybrid", h]]) {
    impl.writeA(7); impl.writeB(11); impl.endBatch();
    const got = impl.readAll();
    check(`${label} agrees with reference (a=7,b=11)`, JSON.stringify(got) === JSON.stringify(ref));
  }
  // same-value write: baseline recomputes (no equality check in setState),
  // push/hybrid skip. Values must still agree afterwards.
  const b0 = b.recomputes(); b.writeA(7); b.endBatch(); b.readAll();
  check("baseline same-value write recomputes (documents current semantics)", b.recomputes() > b0, `delta=${b.recomputes() - b0}`);
  // shield: changing only `a` must leave d25..d49 at 5,6,...
  const p2 = makeImpl("push"); p2.writeA(123); p2.endBatch();
  check("shield segment value-invariant under a-change", p2.read(25) === 5 && p2.read(49) === 29, `d25=${p2.read(25)} d49=${p2.read(49)}`);
  void p; void h;
}

// ------------------------------------------------------------ count runs --
const results = {};
for (const [wname, w] of Object.entries(WORKLOADS)) {
  const entry = { countCycles: w.countCycles, results: {} };
  // ops per cycle measured on a scratch push instance
  const probe = makeImpl("push"); const ps = { sink: 0 };
  const ops = w.run(probe, 0, ps);
  entry.opsPerCycle = ops.writes + ops.reads; entry.writesPerCycle = ops.writes; entry.readsPerCycle = ops.reads;
  for (const kind of KINDS) {
    const impl = makeImpl(kind);
    const s = { sink: 0 };
    const r0 = impl.recomputes(); let firstCycle = null;
    for (let c = 0; c < w.countCycles; c++) {
      w.run(impl, c, s);
      if (c === 0) firstCycle = impl.recomputes() - r0;
    }
    const total = impl.recomputes() - r0;
    entry.results[kind] = {
      recomputesTotal: total,
      recomputesPerCycle: +(total / w.countCycles).toFixed(2),
      recomputesFirstCycle_prePromotion: firstCycle,
      sinkFinite: Number.isFinite(s.sink),
      ...impl.extra(),
    };
    // correctness of final state vs reference (mirror field values)
    const lastCycleA = wname.startsWith("interleaved") ? seq((w.countCycles - 1) * 20, 19)
      : wname === "readMostlyTop" ? seq(w.countCycles - 1, 0) : seq(w.countCycles - 1, 19);
    const expect = referenceAll(lastCycleA, 2);
    const got = impl.readAll();
    check(`${kind}/${wname} final values match reference`, JSON.stringify(got) === JSON.stringify(expect),
      `expected d99=${expect[99]} got=${got[99]}`);
  }
  results[wname] = entry;
}

// ------------------------------------------------------------ timing runs --
function median(xs) { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; }
for (const [wname, w] of Object.entries(WORKLOADS)) {
  const entry = results[wname];
  const cyclesPerRun = Math.min(3000, Math.max(20, Math.round(120000 / entry.opsPerCycle)));
  entry.timing = { cyclesPerRun, runs: 5, results: {} };
  const runMs = { baseline: [], push: [], hybrid: [] };
  for (let r = 0; r < 5; r++) {
    const order = [...KINDS.slice(r % 3), ...KINDS.slice(0, r % 3)]; // rotate order across runs
    for (const kind of order) {
      const impl = makeImpl(kind);
      const s = { sink: 0 };
      for (let c = 0; c < 10; c++) w.run(impl, c, s); // warmup (also promotes hybrid)
      const t0 = performance.now();
      for (let c = 0; c < cyclesPerRun; c++) w.run(impl, 1000 + c, s);
      runMs[kind].push(performance.now() - t0);
      if (!Number.isFinite(s.sink)) throw new Error(`non-finite sink ${kind}/${wname}`);
      entry.timing.results[kind] = entry.timing.results[kind] || {};
      entry.timing.results[kind].sink = +(s.sink % 1e9).toFixed(3); // sanity only (values huge in fib segs)
    }
  }
  for (const kind of KINDS) {
    const med = median(runMs[kind]);
    const per = entry.timing.results[kind];
    per.medianMsPerRun = +med.toFixed(3);
    per.runMs = runMs[kind].map((x) => +x.toFixed(3));
    per.usPerCycle = +((med * 1000) / cyclesPerRun).toFixed(3);
    per.usPerOp = +((med * 1000) / (cyclesPerRun * entry.opsPerCycle)).toFixed(4);
  }
}

// ------------------------------------------------- write-only / read-only --
const micro = {};
{
  const w = {}, r = {};
  for (const kind of KINDS) {
    const impl = makeImpl(kind);
    for (let i = 0; i < 1000; i++) impl.writeA((i % 900) + 2);
    const NW = 20000;
    let t0 = performance.now();
    for (let i = 0; i < NW; i++) impl.writeA((i % 900) + 2);
    w[kind] = +(((performance.now() - t0) * 1000) / NW).toFixed(4);
    impl.endBatch();
    impl.read(99);
    const NR = 200000;
    t0 = performance.now();
    let s = 0;
    for (let i = 0; i < NR; i++) s += impl.read(99);
    r[kind] = { usPerRead: +(((performance.now() - t0) * 1000) / NR).toFixed(4), sinkFinite: Number.isFinite(s) };
  }
  micro.writeOnly_noFlush_usPerWrite = w;
  micro.readOnlyTopCacheHit_usPerRead = r;
  micro.note = "writeOnly: endBatch deferred to after the loop (baseline endBatch is a no-op; its per-write transitive delete is inside write). readOnly: d99 after a write+flush/pull, all hits.";
}

// -------------------------------------------------------------- cold wake --
const cold = {};
{
  // baseline: fresh Engine (empty derived cache, as after DO hibernation), first readAll
  const ts = [];
  for (let r = 0; r < 30; r++) {
    const cfg = { name: "Proto", budget: { cpuMs: 8, writesPerDay: -1, requestsPerDay: -1, neuronsPerDay: -1 },
      states: [{ name: "a", type: "Number", initial: 42 }, { name: "b", type: "Number", initial: 2 }],
      derived: nodeDefs.map((d) => ({ name: d.name, expr: d.ast })), handlers: [], expectations: [] };
    const e = new Engine(cfg, new MemoryStore(), { now: () => 0 });
    const t0 = performance.now(); e.getState(); ts.push(performance.now() - t0);
  }
  cold.baselineFreshFirstReadAllUs_median = +((median(ts) * 1000)).toFixed(2);
  // push/hybrid fresh compute-all (closures)
  const tp = [], th = [];
  for (let r = 0; r < 30; r++) {
    let t0 = performance.now(); const p = new Push(42, 2); tp.push(performance.now() - t0);
    t0 = performance.now(); const h = new Hybrid(42, 2); th.push(performance.now() - t0);
  }
  cold.pushFreshComputeAllUs_median = +(median(tp) * 1000).toFixed(2);
  cold.hybridFreshComputeAllUs_median = +(median(th) * 1000).toFixed(2);
  // persisted restore: JSON round-trip of the 100 values (what a DO blob would store)
  const vals = referenceAll(42, 2);
  const json = JSON.stringify(vals);
  cold.persistedValuesJsonBytes_per100 = Buffer.byteLength(json);
  const tr = [];
  for (let r = 0; r < 50; r++) {
    const t0 = performance.now();
    const parsed = JSON.parse(json);
    const arr = new Array(NU); arr[FA] = 42; arr[FB] = 2;
    for (let i = 0; i < N; i++) arr[U(i)] = parsed[i];
    tr.push(performance.now() - t0);
  }
  cold.persistedParseAssignUs_median = +(median(tr) * 1000).toFixed(2);
}

// ---------------------------------------------------------------- memory --
const astJsonBytes = Buffer.byteLength(JSON.stringify(nodeDefs.map((d) => d.ast)));
const dependentsJsonBytes = Buffer.byteLength(JSON.stringify(dependents));
const depsJsonBytes = Buffer.byteLength(JSON.stringify(nodeDefs.map((d) => d.deps)));
const transitiveNames = (fieldIdx) => { // baseline dependentsByField sizes (names)
  const seen = new Set(); const q = [fieldIdx];
  while (q.length) { const x = q.pop(); for (const dn of dependents[x]) if (!seen.has(dn)) { seen.add(dn); q.push(dn); } }
  return [...seen].map((u) => `d${u - 2}`);
};
const transA = transitiveNames(FA), transB = transitiveNames(FB);
const denseBytes = (() => {
  const depEdges = edgeCount, depEdgesRev = edgeCount;
  return Math.ceil(NU * 8 /*values f64*/ + NU * 4 * 2 /*changedAt+verifiedAt i32*/ + NU /*flags*/ + depEdges * 4 + depEdgesRev * 4);
})();
const memory = {
  note: "JSON byte counts are exact serialized sizes. Per-node in-memory figures are MODELS (V8 object/Map/Set overhead varies); use ratios, not absolutes.",
  derivedNodes: N, dependencyEdges: edgeCount,
  astJsonBytes_per100: astJsonBytes,
  baselineTransitiveDependents: { a: transA.length, b: transB.length,
    jsonBytes: Buffer.byteLength(JSON.stringify({ a: transA, b: transB })) },
  pushAdjacencyJsonBytes: dependentsJsonBytes, depsJsonBytes,
  baselineModel: { bytesPerNode_est: 168, basis: "derivedCache Map entry + string key + expr subtree refs + transitive Set member (model)" },
  pushAsPrototypedModel: { bytesPerNode_est: 112, basis: "JS array slot + closure object + dependents array header (model)" },
  hybridAsPrototypedModel: { bytesPerNode_est: 144, basis: "push + changedAt/verifiedAt/demand/hot arrays (model)" },
  pushDenseTypedArrayModel: { bytesPer100_est: denseBytes, bytesPerNode_est: +(denseBytes / N).toFixed(1),
    basis: "Float64 values + 2xInt32 stamps + flags + flat Int32 dep/dependent edges (computed from graph)" },
  persistedValuesJsonBytes_per100: cold.persistedValuesJsonBytes_per100,
};

// ----------------------------------------------------------------- output --
console.log(JSON.stringify({
  proto: "still-incremental-push-pull-hybrid",
  env: { node: process.version, platform: process.platform, arch: process.arch },
  graph: { derivedNodes: N, fields: ["a", "b"], dependencyEdges: edgeCount,
    segments: { SegA: "d0..d24 (a)", SegS: "d25..d49 (shield, synthetic)", SegB: "d50..d74 (b,a)", SegTop: "d75..d99 (SegB)" },
    sinks: { tailA: 24, shield: 49, tailB: 74, top: 99 },
    readSets: { readAll: 100, readTop_d99: 50, readShield_d49: 26 } },
  hotReadsThreshold: HOT_READS,
  correctness: { passed: checks.every((c) => c.ok), checks },
  workloads: results,
  micro,
  coldWake: cold,
  memory,
  notes: [
    "baseline = shipping Engine AST eval + per-write transitive cache deletion (src/runtime/engine.ts getDerived/evalExpr/setState); push/hybrid = precompiled closures over flat arrays. baseline->push gap therefore conflates compilation with propagation policy; push-vs-hybrid and hybrid first-cycle (pre-promotion pull) counts isolate policy.",
    "µs/op denominator = primitive writes+reads per cycle. Local Node + MemoryStore; ratios are the point (workerd/SQLite differ).",
    "hybrid promotion: read>=8 promotes node + derived ancestors (monotonic). Warmup cycles run before timing, so timed hybrid includes promoted state; count runs start fresh and report first-cycle separately.",
  ],
}, null, 2));
