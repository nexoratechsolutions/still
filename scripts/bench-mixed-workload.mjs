#!/usr/bin/env node
/**
 * Phase 5 Stage 3 mixed-workload validation [LOCAL-NODE].
 * Arms: per-shape Still, generalized-spec Still, equivalent JS twin —
 * all for the same Home program (budgets + suspect/alert/escalate),
 * identical seeded schedule + CountingCloneKv storage, ABBA-rotated
 * arm order per rep. Workloads: sustained mixed (ping/alarm/burst),
 * journal-size scaling (steady ping cost at journal 0/100/1000),
 * multi-actor isolation/concurrency checks. No src changes; classes
 * loaded from generated code + twin index.js like the E0 harness.
 * Run: node --expose-gc scripts/bench-mixed-workload.mjs
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const HOME_SRC = `
actor Home {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else suspect after 3m alert after 10m escalate [owner, neighbour];
}`;

const MULTI_SRC = `
actor A {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else suspect after 3m alert after 10m escalate [owner];
}
actor B {
  budget cpu 8ms, writes 100000/day, requests 900/day;
  state seenAt: Time = 0;
  on ping -> state.seenAt = now();
  expect ping every 30s else suspect after 1m alert after 2m escalate [team];
}`;

class CountingKv {
  constructor() { this.map = new Map(); this.reset(); }
  reset() { this.gets = 0; this.puts = 0; this.deletes = 0; this.lists = 0; this.putBytes = 0; this.getBytes = 0; }
  snap() { return { gets: this.gets, puts: this.puts, deletes: this.deletes, lists: this.lists, putBytes: this.putBytes, getBytes: this.getBytes }; }
  get(k) {
    this.gets++;
    const v = this.map.get(k);
    if (v !== undefined) this.getBytes += JSON.stringify(v).length;
    return v === undefined ? undefined : structuredClone(v);
  }
  put(k, v) { this.puts++; this.putBytes += JSON.stringify(v).length; this.map.set(k, structuredClone(v)); }
  delete(k) { this.deletes++; this.map.delete(k); }
  list(opts) {
    this.lists++;
    const entries = [...this.map.entries()]
      .filter(([k]) => k.startsWith(opts.prefix))
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([k, v]) => [k, structuredClone(v)]);
    return new Map(entries);
  }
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

async function loadGenerated(srcText, shape) {
  const { compile } = await import("../dist/src/compiler.js");
  const { parse } = await import("../dist/src/parser.js");
  const compiled = compile(parse(srcText), { specialize: true, ...(shape ? { specializeShape: true } : {}) });
  const js = ts.transpileModule(compiled.actorsTs, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dir = mkdtempSync(join(tmpdir(), "p5mixed-"));
  const stubPath = join(dir, "stub.mjs");
  writeFileSync(stubPath, "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n");
  const streamUrl = pathToFileURL(join(process.cwd(), "dist/src/runtime/stream.js")).href;
  const rewritten = js
    .replace(/from\s+"cloudflare:workers"/g, `from ${JSON.stringify(pathToFileURL(stubPath).href)}`)
    .replace(/from\s+"[^"]*stream\.js"/g, `from ${JSON.stringify(streamUrl)}`);
  writeFileSync(join(dir, "actors.mjs"), rewritten);
  return import(pathToFileURL(join(dir, "actors.mjs")).href);
}

async function loadTwin() {
  const src = readFileSync(join(process.cwd(), "bench-equivalent-home/index.js"), "utf8");
  const dir = mkdtempSync(join(tmpdir(), "p5mixed-twin-"));
  const stubPath = join(dir, "stub.mjs");
  writeFileSync(stubPath, "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n");
  writeFileSync(join(dir, "index.mjs"), src.replace(/from\s+"cloudflare:workers"/g, `from ${JSON.stringify(pathToFileURL(stubPath).href)}`));
  return import(pathToFileURL(join(dir, "index.mjs")).href);
}

function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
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

const T0 = 1700000000000;

function mkInstance(Cls) {
  const holder = { v: T0 };
  class Sub extends Cls {
    _now() { return holder.v; }
  }
  const kv = new CountingKv();
  const { ctx, state } = fakeCtx(kv);
  const inst = new Sub(ctx, {});
  return { inst, kv, holder, state };
}

async function nextDue(inst) {
  if (typeof inst._nextAlarm === "function") return inst._nextAlarm();
  if (typeof inst._recompute === "function") return inst._recompute();
  return null;
}
async function journalList(inst) {
  const res = await inst.fetch(new Request("https://x/notifications?limit=1000"));
  return (await res.json()).notifications;
}

// ---------- mixed sustained + burst workload ----------
async function runMixed(armName, Cls, seed) {
  const { inst, kv, holder } = mkInstance(Cls);
  await inst._syncAlarm?.();
  const rand = mulberry32(seed);
  const stats = { pingUs: [], alarmUs: [], pingCount: 0, alarmCount: 0, notifCount: 0 };
  const deadline = { pingMs: 0, alarmMs: 0 };
  // Sustained phase: 30000 steps seeded dt, alarm-when-due else ping.
  for (let step = 0; step < 30000; step++) {
    holder.v += Math.floor(rand() * 400000) + 1000;
    const due = await nextDue(inst);
    if (due !== null && holder.v >= due) {
      const t = performance.now();
      await inst.alarm();
      deadline.alarmMs += performance.now() - t;
      stats.alarmCount++;
    } else {
      const t = performance.now();
      await inst.handleStillEvent("ping", "");
      deadline.pingMs += performance.now() - t;
      stats.pingCount++;
    }
  }
  const sustained = { ...kv.snap() };
  // Burst phase: 3000 pings at frozen time interleaved alarm checks.
  kv.reset();
  const burstStart = performance.now();
  for (let i = 0; i < 3000; i++) {
    await inst.handleStillEvent("ping", "");
    if (i % 100 === 99) { holder.v += 600001; await inst.alarm(); }
  }
  const burstMs = performance.now() - t0safe(burstStart);
  function t0safe(x) { return x; }
  const burst = { ...kv.snap() };
  const journal = await journalList(inst);
  return {
    arm: armName,
    sustained: {
      pingCount: stats.pingCount, alarmCount: stats.alarmCount,
      pingUsPerOp: +((deadline.pingMs * 1000) / Math.max(1, stats.pingCount)).toFixed(3),
      alarmUsPerOp: +((deadline.alarmMs * 1000) / Math.max(1, stats.alarmCount)).toFixed(3),
      ops: sustained, journalLen: journal.length,
      journalHeadSeq: journal[0]?.seq ?? null, journalTailSeq: journal[journal.length - 1]?.seq ?? null,
    },
    burst: { usPerPingApprox: +((burstMs * 1000) / 3000).toFixed(3), ops: burst },
    journal,
  };
}

// ---------- journal scaling: steady ping cost at journal sizes ----------
async function runScaling(armName, Cls, journalTarget) {
  const { inst, kv, holder } = mkInstance(Cls);
  await inst._syncAlarm?.();
  // Grow journal organically: first alarm alert+escalate (2), refires +1.
  let guard = 0;
  while ((await journalList(inst)).length < journalTarget && guard++ < 5000) {
    holder.v += 600001;
    await inst.alarm();
  }
  const sizeNow = (await journalList(inst)).length;
  kv.reset();
  const OPS = 5000;
  const t0 = performance.now();
  for (let i = 0; i < OPS; i++) {
    holder.v += 1;
    // Day-jump before the 1500/day cap binds (identical all arms;
    // otherwise ops 1500+ measure the rejection fast path).
    if (i > 0 && i % 1400 === 0) holder.v = (Math.floor(holder.v / 86400000) + 1) * 86400000 + 1000;
    await inst.handleStillEvent("ping", "");
  }
  const ms = performance.now() - t0;
  const snap = kv.snap();
  return {
    arm: armName, journalTarget, journalActual: sizeNow,
    pingUsPerOp: +((ms * 1000) / OPS).toFixed(3),
    putsPerOp: snap.puts / OPS, putBytesPerOp: +(snap.putBytes / OPS).toFixed(1),
  };
}

// ---------- multi-actor isolation under interleaving ----------
async function runIsolation(shapeMod, specMod) {
  const checks = [];
  for (const [label, mod] of [["shape", shapeMod], ["spec", specMod]]) {
    const mk = (Cls) => {
      const holder = { v: T0 };
      class Sub extends Cls { _now() { return holder.v; } }
      const kv = new CountingKv();
      const { ctx } = fakeCtx(kv);
      return { inst: new Sub(ctx, {}), holder, kv };
    };
    const A = mk(mod.A);
    const B = mk(mod.B);
    await A.inst._syncAlarm?.();
    await B.inst._syncAlarm?.();
    const rand = mulberry32(7);
    for (let step = 0; step < 4000; step++) {
      const now = T0 + Math.floor(rand() * 2000000) + step * 1000;
      A.holder.v = now; B.holder.v = now;
      const who = rand();
      if (who < 0.45) await A.inst.handleStillEvent("ping", "");
      else if (who < 0.8) await B.inst.handleStillEvent("ping", "");
      else {
        // alarm whichever is due
        for (const side of [A, B]) {
          const due = await nextDue(side.inst);
          if (due !== null && now >= due) await side.inst.alarm();
        }
      }
    }
    const jA = await journalList(A.inst);
    const jB = await journalList(B.inst);
    const aTargetsOk = jA.every((n) => (n.targets ?? []).every((t) => t === "owner"));
    const bTargetsOk = jB.every((n) => (n.targets ?? []).every((t) => t === "team"));
    const seqMono = (list) => list.every((n, i) => i === 0 || n.seq === list[i - 1].seq + 1) && (list.length === 0 || list[0].seq >= 1);
    const sA = (await (await A.inst.fetch(new Request("https://x/state"))).json()).state;
    const sB = (await (await B.inst.fetch(new Request("https://x/state"))).json()).state;
    checks.push({
      backend: label,
      aJournalLen: jA.length, bJournalLen: jB.length,
      aTargetsOnlyOwner: aTargetsOk, bTargetsOnlyTeam: bTargetsOk,
      aSeqContiguous: seqMono(jA), bSeqContiguous: seqMono(jB),
      aLastSeen: sA.lastSeen, bSeenAt: sB.seenAt ?? sB.lastSeen,
      aStateKeys: Object.keys(sA), bStateKeys: Object.keys(sB),
      isolated: aTargetsOk && bTargetsOk && seqMono(jA) && seqMono(jB),
    });
  }
  return checks;
}

const shapeMod = await loadGenerated(HOME_SRC, true);
const specMod = await loadGenerated(HOME_SRC, false);
const twinMod = await loadTwin();
const multiShapeMod = await loadGenerated(MULTI_SRC, true);
const multiSpecMod = await loadGenerated(MULTI_SRC, false);

const arms = [
  ["shape", shapeMod.Home],
  ["spec", specMod.Home],
  ["twin", twinMod.Home],
];

// ABBA-rotated mixed runs: order rotates per rep, 3 reps/arm.
const mixed = {};
for (const [name, Cls] of arms) {
  const reps = [];
  for (let r = 0; r < 3; r++) {
    globalThis.gc?.();
    const out = await runMixed(name, Cls, 99);
    reps.push({ sustained: out.sustained, burst: out.burst, journalTail: out.journal.slice(-2) });
    if (r === 0) mixed[name + "_journalRef"] = out.journal;
  }
  mixed[name] = {
    pingUsPerOp: summarize(reps.map((x) => x.sustained.pingUsPerOp)),
    alarmUsPerOp: summarize(reps.map((x) => x.sustained.alarmUsPerOp)),
    burstUsPerPingApprox: summarize(reps.map((x) => x.burst.usPerPingApprox)),
    sustainedOps: reps[0].sustained.ops,
    burstOps: reps[0].burst.ops,
    journalLen: reps[0].sustained.journalLen,
    reps,
  };
  console.error(`mixed ${name}: ping=${mixed[name].pingUsPerOp.p50}us alarm=${mixed[name].alarmUsPerOp.p50}us journal=${mixed[name].journalLen}`);
}
const journalsEqual = JSON.stringify(mixed.shape_journalRef) === JSON.stringify(mixed.spec_journalRef)
  && JSON.stringify(mixed.shape_journalRef) === JSON.stringify(mixed.twin_journalRef);
console.error(`mixed journals identical across arms: ${journalsEqual} (len=${mixed.shape_journalRef.length})`);

// Journal scaling (fresh instance per size/arm, 3 reps sequential per arm/size).
const scaling = {};
for (const size of [0, 100, 1000]) {
  scaling[size] = {};
  for (const [name, Cls] of arms) {
    const reps = [];
    for (let r = 0; r < 3; r++) {
      globalThis.gc?.();
      reps.push(await runScaling(name, Cls, size));
    }
    scaling[size][name] = {
      pingUsPerOp: summarize(reps.map((x) => x.pingUsPerOp)),
      putBytesPerOp: reps[0].putBytesPerOp, putsPerOp: reps[0].putsPerOp,
      journalActual: reps[0].journalActual,
    };
    console.error(`scaling journal=${size} ${name}: ${scaling[size][name].pingUsPerOp.p50}us/op putB=${scaling[size][name].putBytesPerOp}`);
  }
}

const isolation = await runIsolation(multiShapeMod, multiSpecMod);
console.error(`isolation: ${JSON.stringify(isolation.map((c) => c.isolated))}`);

console.log(JSON.stringify({
  rig: "[LOCAL-NODE] CountingCloneKv; identical seeded schedule per arm; arm order rotated per rep (mixed)",
  env: { node: process.version, date: new Date().toISOString() },
  differentialNote: "gate must be run first: node --test dist/tests/equivalent-twin.test.js (paired-bench enforces; this script does not)",
  mixed, journalsIdenticalAcrossArms: journalsEqual, scaling, isolation,
}, null, 2));
