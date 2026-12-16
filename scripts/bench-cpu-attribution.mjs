#!/usr/bin/env node
/**
 * Phase 5 Stage 1 CPU attribution: still-per-shape vs equivalent JS twin
 * (bench-equivalent-home), identical CountingCloneKv + timestamp schedule
 * (same as paired-bench node-cpu). Ablations stub single components via
 * own-property overrides on transient instances (bench-only; no src changes).
 * Modes:
 *   (default)  attribution workloads, ABBA-ish alternating reps, JSON out
 *   --mode=profile-still|profile-twin  long full-ping loop for --cpu-prof
 * Run attribution: node --expose-gc scripts/bench-cpu-attribution.mjs
 * Run profile:     node --cpu-prof --cpu-prof-dir=/tmp/p5prof scripts/bench-cpu-attribution.mjs --mode=profile-still
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const SENTINEL_LIKE = `
actor Home {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else suspect after 3m alert after 10m escalate [owner, neighbour];
}`;

class CountingCloneKv {
  constructor() { this.map = new Map(); this.reset(); }
  reset() { this.gets = 0; this.puts = 0; this.deletes = 0; this.putBytes = 0; this.getBytes = 0; }
  snap() { return { gets: this.gets, puts: this.puts, deletes: this.deletes, putBytes: this.putBytes, getBytes: this.getBytes }; }
  get(k) {
    this.gets++;
    const v = this.map.get(k);
    if (v !== undefined) this.getBytes += JSON.stringify(v).length;
    return v === undefined ? undefined : structuredClone(v);
  }
  put(k, v) { this.puts++; this.putBytes += JSON.stringify(v).length; this.map.set(k, structuredClone(v)); }
  delete(k) { this.deletes++; this.map.delete(k); }
  list(opts) {
    const entries = [...this.map.entries()].filter(([k]) => k.startsWith(opts.prefix)).sort((a, b) => (a < b ? -1 : 1)).map(([k, v]) => [k, structuredClone(v)]);
    return new Map(entries);
  }
}

async function loadClasses() {
  const { compile } = await import("../dist/src/compiler.js");
  const { parse } = await import("../dist/src/parser.js");
  const dir = mkdtempSync(join(tmpdir(), "p5-attr-"));
  const stubPath = join(dir, "workers-stub.mjs");
  writeFileSync(stubPath, "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n");
  const stubUrl = JSON.stringify(pathToFileURL(stubPath).href);
  const compiled = compile(parse(SENTINEL_LIKE), { specialize: true, specializeShape: true });
  const stillJs = ts.transpileModule(compiled.actorsTs, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const streamUrl = JSON.stringify(pathToFileURL(join(process.cwd(), "dist/src/runtime/stream.js")).href);
  const stillRewritten = stillJs
    .replace(/from\s+"cloudflare:workers"/g, `from ${stubUrl}`)
    .replace(/from\s+"[^"]*stream\.js"/g, `from ${streamUrl}`);
  writeFileSync(join(dir, "still.mjs"), stillRewritten);
  const twinSrc = readFileSync(join(process.cwd(), "bench-equivalent-home/index.js"), "utf8")
    .replace(/from\s+"cloudflare:workers"/g, `from ${stubUrl}`);
  writeFileSync(join(dir, "twin.mjs"), twinSrc);
  const stillMod = await import(pathToFileURL(join(dir, "still.mjs")).href);
  const twinMod = await import(pathToFileURL(join(dir, "twin.mjs")).href);
  return { stillCls: stillMod.Home, twinCls: twinMod.Home };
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

function makeSchedule(total) {
  const schedule = new Array(total);
  let t = 1700000000000;
  let since = 0;
  for (let i = 0; i < total; i++) {
    schedule[i] = t;
    t += 1; since++;
    if (since >= 1400) { t = (Math.floor(t / 86400000) + 1) * 86400000 + 1000; since = 0; }
  }
  return schedule;
}

function mkArm(Cls, schedule, holder, ablate) {
  class Sub extends Cls {
    _now() { holder.calls++; return holder.v; }
  }
  const kv = new CountingCloneKv();
  const { ctx } = fakeCtx(kv);
  const inst = new Sub(ctx, {});
  if (ablate === "noop-handler") {
    inst.handleStillEvent = async () => ({ ok: true, notifications: [] });
  }
  if (ablate === "no-persist") inst._persist = () => {};
  if (ablate === "no-sync") inst._syncAlarm = async () => {};
  if (ablate === "no-persist-sync") { inst._persist = () => {}; inst._syncAlarm = async () => {}; }
  if (ablate === "no-notify") inst._notify = () => {};
  let idx = 0;
  return {
    inst, kv,
    async stepPing() {
      holder.v = schedule[idx++ % schedule.length];
      await inst.handleStillEvent("ping", "");
    },
  };
}

function pct(sorted, p) {
  const n = sorted.length;
  return sorted[Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1))];
}
function summarize(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return { n: s.length, p25: pct(s, 0.25), p50: pct(s, 0.5), p75: pct(s, 0.75), min: s[0], max: s[s.length - 1] };
}

async function benchWorkload(label, Cls, schedule, ablate, ops, reps, alarmMode) {
  const holder = { v: schedule[0], calls: 0 };
  const arm = mkArm(Cls, schedule, holder, ablate);
  const step = alarmMode
    ? async (i) => { holder.v = schedule[0] + i * 600001; await arm.inst.alarm(); }
    : () => arm.stepPing();
  const warm = alarmMode ? 200 : 2000;
  for (let i = 0; i < warm; i++) await step(i);
  const perRep = [];
  for (let r = 0; r < reps; r++) {
    arm.kv.reset();
    holder.calls = 0;
    globalThis.gc?.();
    const h0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    for (let i = 0; i < ops; i++) await step(i);
    const ms = performance.now() - t0;
    globalThis.gc?.();
    const h1 = process.memoryUsage().heapUsed;
    perRep.push({
      usPerOp: +((ms * 1000) / ops).toFixed(3),
      retainedHeapDeltaPerOpB: +((h1 - h0) / ops).toFixed(1),
      nowCallsPerOp: +(holder.calls / ops).toFixed(2),
      opsPerOp: (() => { const s = arm.kv.snap(); return { puts: s.puts / ops, gets: s.gets / ops, deletes: s.deletes / ops, putBytes: +(s.putBytes / ops).toFixed(1) }; })(),
    });
  }
  return { label, ablate: ablate ?? "full", usPerOp: summarize(perRep.map((x) => x.usPerOp)), nowCallsPerOp: perRep[0].nowCallsPerOp, opsPerOp: perRep[0].opsPerOp, retainedHeapP50: summarize(perRep.map((x) => x.retainedHeapDeltaPerOpB)).p50, reps: perRep };
}

async function profileMode(which) {
  const { stillCls, twinCls } = await loadClasses();
  const Cls = which === "still" ? stillCls : twinCls;
  const schedule = makeSchedule(220000);
  const holder = { v: schedule[0], calls: 0 };
  const arm = mkArm(Cls, schedule, holder, null);
  for (let i = 0; i < 200000; i++) await arm.stepPing();
  console.error(`profile loop done (${which}): nowCalls=${holder.calls}`);
}

const modeArg = process.argv.find((a) => a.startsWith("--mode="));
if (modeArg) {
  const m = modeArg.slice(7);
  if (m === "profile-still" || m === "profile-twin") {
    await profileMode(m === "profile-still" ? "still" : "twin");
    process.exit(0);
  }
}

const REPS = 5;
const OPS = 20000;
const schedule = makeSchedule(2000 + REPS * OPS);
const { stillCls, twinCls } = await loadClasses();

const workloads = [];
for (const ablate of [null, "noop-handler", "no-persist", "no-sync", "no-persist-sync"]) {
  workloads.push({ name: ablate ? `ping/${ablate}` : "ping/full", ablate, alarmMode: false, ops: OPS });
}
workloads.push({ name: "alarm-notify/full", ablate: null, alarmMode: true, ops: 2000 });
workloads.push({ name: "alarm-notify/no-notify", ablate: "no-notify", alarmMode: true, ops: 2000 });

const results = {};
for (const w of workloads) {
  const mkTimed = (Cls) => {
    const holder = { v: schedule[0], calls: 0 };
    const arm = mkArm(Cls, schedule, holder, w.ablate);
    const step = w.alarmMode
      ? async (i) => { holder.v = schedule[0] + i * 600001; await arm.inst.alarm(); }
      : () => arm.stepPing();
    return { holder, arm, step, perRep: [] };
  };
  const arms = { still: mkTimed(stillCls), twin: mkTimed(twinCls) };
  const warm = w.alarmMode ? 200 : 2000;
  for (const a of Object.values(arms)) for (let i = 0; i < warm; i++) await a.step(i);
  for (let rep = 0; rep < REPS; rep++) {
    for (const key of rep % 2 === 0 ? ["still", "twin"] : ["twin", "still"]) {
      const a = arms[key];
      a.arm.kv.reset();
      a.holder.calls = 0;
      globalThis.gc?.();
      const h0 = process.memoryUsage().heapUsed;
      const t0 = performance.now();
      for (let i = 0; i < w.ops; i++) await a.step(i);
      const ms = performance.now() - t0;
      globalThis.gc?.();
      const h1 = process.memoryUsage().heapUsed;
      const snap = a.arm.kv.snap();
      a.perRep.push({
        usPerOp: +((ms * 1000) / w.ops).toFixed(3),
        retainedHeapDeltaPerOpB: +((h1 - h0) / w.ops).toFixed(1),
        nowCallsPerOp: +(a.holder.calls / w.ops).toFixed(2),
        opsPerOp: { puts: snap.puts / w.ops, gets: snap.gets / w.ops, deletes: snap.deletes / w.ops, putBytes: +(snap.putBytes / w.ops).toFixed(1) },
      });
    }
  }
  const wrap = (a) => ({
    label: w.name, ablate: w.ablate ?? "full",
    usPerOp: summarize(a.perRep.map((x) => x.usPerOp)),
    nowCallsPerOp: a.perRep[0].nowCallsPerOp,
    opsPerOp: a.perRep[0].opsPerOp,
    retainedHeapP50: summarize(a.perRep.map((x) => x.retainedHeapDeltaPerOpB)).p50,
    reps: a.perRep,
  });
  results[w.name] = { still: wrap(arms.still), twin: wrap(arms.twin) };
  console.error(`${w.name}: still=${results[w.name].still.usPerOp.p50}us twin=${results[w.name].twin.usPerOp.p50}us nowCalls still=${results[w.name].still.nowCallsPerOp} twin=${results[w.name].twin.nowCallsPerOp}`);
}

// Clone-KV microbench: put+get of a ~245B object.
{
  const kv = new CountingCloneKv();
  const obj = { v: 1, lastSeen: 1700000000000, notifSeq: 42, notifications: [], createdAt: 1700000000000, lastAt: 1700000000000, alerted: false, alertCount: 0, lastFiredAt: 0, suspectFired: false, alarmNext: 0, dayIdx: 19683, req: 1, writes: 2 };
  const N = 20000;
  for (let i = 0; i < 2000; i++) { kv.put("main", obj); kv.get("main"); }
  kv.reset();
  const t0 = performance.now();
  for (let i = 0; i < N; i++) { kv.put("main", obj); kv.get("main"); }
  const us = ((performance.now() - t0) * 1000) / N;
  results["clonekv-putget-245B"] = { usPerPair: +us.toFixed(3), jsonBytes: JSON.stringify(obj).length };
  console.error(`clonekv put+get: ${us.toFixed(3)} us/pair`);
}


// Clone-shape microbench: extract each arm's live `m` object after warmup
// pings, then time JSON.stringify + structuredClone of that exact shape.
{
  const holder = { v: 1700000000000, calls: 0 };
  const shapes = {};
  for (const [key, Cls] of [["still", stillCls], ["twin", twinCls]]) {
    const arm = mkArm(Cls, schedule, holder, null);
    for (let i = 0; i < 3000; i++) await arm.stepPing();
    const m = arm.inst.m;
    const N = 20000;
    for (let i = 0; i < 1000; i++) { JSON.stringify(m); structuredClone(m); }
    globalThis.gc?.();
    let t0 = performance.now();
    for (let i = 0; i < N; i++) JSON.stringify(m);
    const stringifyUs = ((performance.now() - t0) * 1000) / N;
    t0 = performance.now();
    for (let i = 0; i < N; i++) structuredClone(m);
    const cloneUs = ((performance.now() - t0) * 1000) / N;
    shapes[key] = { jsonBytes: JSON.stringify(m).length, stringifyUs: +stringifyUs.toFixed(3), structuredCloneUs: +cloneUs.toFixed(3), keys: Object.keys(m) };
    console.error(`clone-shape ${key}: bytes=${shapes[key].jsonBytes} stringify=${stringifyUs.toFixed(3)}us clone=${cloneUs.toFixed(3)}us`);
  }
  results["clone-shape"] = shapes;
}

console.log(JSON.stringify({
  rig: "[LOCAL-NODE] generated per-shape Still vs JS twin, identical CountingCloneKv + schedule; ablations via bench-only own-property stubs; arms interleaved per rep (order alternates), paired by rep index",
  env: { node: process.version, date: new Date().toISOString() },
  workloads: results,
}, null, 2));
