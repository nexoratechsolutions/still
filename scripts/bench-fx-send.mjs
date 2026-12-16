#!/usr/bin/env node
/**
 * Phase 4 E2 paired benchmark: DurableFx send cost at the done-window
 * cap, original implementation (verbatim replica with JSON deep-clone
 * load/persist) vs current dist DurableFx, ABBA blocks, identical
 * counting by-reference store + timestamp-free workload.
 * Workload: prefill 1024 keyed done entries (slice-like keys, ~93KB
 * row), then timed keyed sends at steady cap (2 puts/send).
 * Run: node --expose-gc scripts/bench-fx-send.mjs [--reps=7] [--ops=200]
 * Allocation column is RETAINED heap after gc (proxy, labeled) — not
 * an allocation-rate claim. Serialized bytes are exact JSON lengths.
 */
import { randomBytes } from "node:crypto";
import { PerformanceObserver } from "node:perf_hooks";
import { DurableFx } from "../dist/src/runtime/effects.js";

const args = process.argv.slice(2);
const argVal = (name, def) => {
  const hit = args.find((a) => a.startsWith(name + "="));
  return hit ? Number(hit.slice(name.length + 1)) : def;
};
const REPS = argVal("--reps", 7);
const OPS = argVal("--ops", 200);
const PREFILL = 1024;

class CountingStore {
  constructor() { this.m = new Map(); this.puts = 0; this.lastRow = null; }
  get(k) { return this.m.get(k); }
  set(k, v) { this.puts++; this.m.set(k, v); if (k === "fxintent:main") this.lastRow = v; }
}

// Verbatim pre-E2 logic (clone-on-load + clone-on-persist), send path only.
class FxReplicaOld {
  constructor(deps) { this.deps = deps; this.row = null; this.window = deps.window ?? 1024; }
  load() {
    if (!this.row) {
      const raw = this.deps.store.get("fxintent:main");
      this.row = raw ? JSON.parse(JSON.stringify(raw)) : { v: 1, inc: "ab".repeat(16), nextSeq: 0, pending: [], done: [] };
    }
    return this.row;
  }
  persist() { this.deps.onRows?.(1); this.deps.store.set("fxintent:main", JSON.parse(JSON.stringify(this.row))); }
  fxId(seq) { return `sfx1.${this.deps.actor}.${encodeURIComponent(this.deps.instance)}.${this.load().inc}.${seq}`; }
  async send(queue, body, opts) {
    const row = this.load();
    const logicalKey = opts?.key ?? this.deps.workKey?.();
    if (logicalKey !== undefined) {
      const done = row.done.find((d) => d.logicalKey === logicalKey);
      if (done) return done.fx;
      const pending = row.pending.find((p) => p.logicalKey === logicalKey && p.queue === queue);
      if (pending) { await this.deps.transport.send(queue, { ...pending.body, __stillFx: pending.fx }); this.finish([pending]); return pending.fx; }
    }
    const seq = row.nextSeq++;
    const entry = { fx: this.fxId(seq), seq, queue, body, ...(logicalKey !== undefined ? { logicalKey } : {}) };
    row.pending.push(entry);
    this.persist();
    await this.deps.transport.send(queue, { ...body, __stillFx: entry.fx });
    this.finish([entry]);
    return entry.fx;
  }
  finish(entries) {
    const row = this.load();
    const doneFx = new Set(entries.map((e) => e.fx));
    row.pending = row.pending.filter((p) => !doneFx.has(p.fx));
    for (const e of entries) row.done.push({ fx: e.fx, ...(e.logicalKey !== undefined ? { logicalKey: e.logicalKey } : {}) });
    if (row.done.length > this.window) row.done.splice(0, row.done.length - this.window);
    this.persist();
  }
}

function makeArm(label, Cls) {
  const sent = [];
  const transport = { send: async (_q, b) => { sent.push(b); }, sendBatch: async () => {} };
  const store = new CountingStore();
  const fx = new Cls({ store, actor: "Producer", instance: "inst", transport });
  return { label, fx, store, sent };
}

async function prefill(arm) {
  for (let i = 0; i < PREFILL; i++) {
    await arm.fx.send("jobs", { job: i }, { key: `slice:${"ab".repeat(24)}:${i}` });
  }
}

function pct(sorted, p) {
  const n = sorted.length;
  return sorted[Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1))];
}
function summarize(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return { n: s.length, p25: pct(s, 0.25), p50: pct(s, 0.5), p75: pct(s, 0.75), min: s[0], max: s[s.length - 1] };
}
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Clone microbench (the attributed component): JSON round-trip of a capped row.
{
  const arm = makeArm("probe", FxReplicaOld);
  await prefill(arm);
  const row = arm.fx.load();
  const json = JSON.stringify(row);
  const N = 200;
  for (let i = 0; i < 20; i++) JSON.parse(JSON.stringify(row));
  globalThis.gc?.();
  const t0 = performance.now();
  for (let i = 0; i < N; i++) JSON.parse(JSON.stringify(row));
  console.error(`clone microbench: rowJsonBytes=${json.length} jsonRoundTripUs=${(((performance.now() - t0) * 1000) / N).toFixed(1)}`);
}

const blockOrder = [];
{
  let s = 0, t = 0;
  while (s < REPS || t < REPS) {
    for (const x of ["old", "new", "new", "old"]) {
      if (x === "old" && s < REPS) { blockOrder.push(x); s++; }
      if (x === "new" && t < REPS) { blockOrder.push(x); t++; }
    }
  }
}

const perArm = { old: [], new: [] };
for (const key of blockOrder) {
  const Cls = key === "old" ? FxReplicaOld : DurableFx;
  const arm = makeArm(key, Cls);
  await prefill(arm);
  const rowBytes = JSON.stringify(arm.store.lastRow).length;
  for (let i = 0; i < 20; i++) await arm.fx.send("jobs", { job: 9000 + i }, { key: `warm:${i}` });
  arm.store.puts = 0;
  globalThis.gc?.();
  const heap0 = process.memoryUsage().heapUsed;
  // Actual GC activity during the timed loop (events + total duration),
  // reported alongside — not inferred from heap deltas.
  const gcEvents = [];
  const gcObs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) gcEvents.push({ kind: e.detail?.kind, durationMs: +e.duration.toFixed(3) });
  });
  gcObs.observe({ entryTypes: ["gc"] });
  const t0 = performance.now();
  for (let i = 0; i < OPS; i++) await arm.fx.send("jobs", { job: 10000 + i }, { key: `steady:${i}` });
  const ms = performance.now() - t0;
  gcObs.disconnect();
  globalThis.gc?.();
  const heap1 = process.memoryUsage().heapUsed;
  const rec = {
    usPerSend: +((ms * 1000) / OPS).toFixed(1),
    putsPerSend: arm.store.puts / OPS,
    rowJsonBytes: rowBytes,
    retainedHeapDeltaPerOpB: +((heap1 - heap0) / OPS).toFixed(1),
    gcEventsDuringLoop: gcEvents.length,
    gcTotalDurationMs: +gcEvents.reduce((a, e) => a + e.durationMs, 0).toFixed(3),
    gcByKind: gcEvents.reduce((acc, e) => { acc[e.kind] = (acc[e.kind] ?? 0) + 1; return acc; }, {}),
  };
  perArm[key].push(rec);
  console.error(`${key} rep ${perArm[key].length}: ${rec.usPerSend} us/send puts/send=${rec.putsPerSend} rowBytes=${rowBytes}`);
}

const diffs = perArm.old.map((r, i) => r.usPerSend - perArm.new[i].usPerSend);
const rand = mulberry32(1234);
const boots = [];
for (let r = 0; r < 2000; r++) {
  const sample = Array.from({ length: diffs.length }, () => diffs[Math.floor(rand() * diffs.length)]).sort((a, b) => a - b);
  boots.push(pct(sample, 0.5));
}
boots.sort((a, b) => a - b);
const out = {
  rig: "[LOCAL-NODE] by-reference counting store; ABBA blocks old-replica vs current; warmup 20 sends/arm/block discarded; prefill 1024 keyed sends untimed",
  env: { node: process.version, date: new Date().toISOString() },
  ops: OPS, reps: REPS, prefill: PREFILL, blockOrder,
  arms: {
    oldReplica: { usPerSend: summarize(perArm.old.map((r) => r.usPerSend)), putsPerSend: perArm.old[0].putsPerSend, rowJsonBytes: perArm.old[0].rowJsonBytes, retainedHeapDeltaPerOpB: summarize(perArm.old.map((r) => r.retainedHeapDeltaPerOpB)), reps: perArm.old },
    current: { usPerSend: summarize(perArm.new.map((r) => r.usPerSend)), putsPerSend: perArm.new[0].putsPerSend, rowJsonBytes: perArm.new[0].rowJsonBytes, retainedHeapDeltaPerOpB: summarize(perArm.new.map((r) => r.retainedHeapDeltaPerOpB)), reps: perArm.new },
  },
  pairedOldMinusCurrent: {
    diffs,
    medianDeltaUs: pct([...diffs].sort((a, b) => a - b), 0.5),
    bootstrap95CI: [pct(boots, 0.025), pct(boots, 0.975)],
    signsOldSlower: diffs.filter((d) => d > 0).length,
    signsOldFaster: diffs.filter((d) => d < 0).length,
  },
};
console.log(JSON.stringify(out, null, 2));
