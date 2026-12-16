// Realistic cross-actor aggregate workload: N=200 members, sparse changes.
// 2000 member events; each event changes the member's tempC with p=0.05
// (95% are no-change pings — dependencies exist, few changes per event).
// 200 dashboard queries interleaved. Three models, same semantics
// (mean over members):
//   still-incremental — shipped core (src/runtime/aggregate.ts): push per
//     changed write, seq-deduped companion apply, query = 1 companion read.
//   ts-fanout — optimized TS pattern: query fans out to all N members.
//   ts-push-handrolled — same push semantics hand-implemented in this file
//     (independent code path; line count reported) — the honest equivalent.
// Primary metrics: RPC invocations, storage puts, measured in-process CPU
// (µs/op for apply/query compute), modeled latency from the workerd rig
// constants measured in docs/PROTO-AGGREGATE.md §4.5 (single read RPC
// 0.24ms; fan-out-50 parallel 7.43ms; push+persist 2.41ms). Latency is
// labeled modeled; ops/CPU are measured in this process.
import { applyAggDelta, computeAggField, aggValue } from "../dist/src/runtime/aggregate.js";

const N_MEMBERS = 200;
const EVENTS = 2000;
const QUERIES = 200;
const CHANGE_P = 0.05;
const RIG = { singleReadMs: 0.24, fanout50ParallelMs: 7.43, pushPersistMs: 2.41 };

function mulberry32(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// One deterministic workload trace shared by all models.
function makeTrace() {
  const rnd = mulberry32(42);
  const members = Array.from({ length: N_MEMBERS }, (_, i) => ({ id: `m${i}`, temp: 200 + (i % 7) }));
  const trace = [];
  let queriesPlaced = 0;
  for (let e = 0; e < EVENTS; e++) {
    const m = members[Math.floor(rnd() * N_MEMBERS)];
    const changed = rnd() < CHANGE_P;
    if (changed) m.temp += rnd() < 0.5 ? 1 : -1;
    trace.push({ member: m.id, value: m.temp, changed });
    if ((e + 1) % (EVENTS / QUERIES) === 0) {
      trace.push({ query: true });
      queriesPlaced++;
    }
  }
  return trace;
}
const trace = makeTrace();

// ---- Model A: Still incremental (shipped core) ----
function runStill() {
  const members = {};
  const seqByMember = new Map();
  const vals = new Map();
  let rpcs = 0;
  let companionPuts = 0;
  let memberPuts = 0;
  let queries = 0;
  let result = null;
  const t0 = performance.now();
  // First-wake registration (engine.registerAggregates): every member pushes
  // its initial value once (seq 1) — companion membership = woken members.
  for (let i = 0; i < N_MEMBERS; i++) {
    rpcs += 1;
    seqByMember.set(`m${i}`, 1);
    if (applyAggDelta(members, `m${i}`, 1, 200 + (i % 7), 0)) companionPuts += 1;
  }
  for (const step of trace) {
    if (step.query) {
      rpcs += 1; // one companion read
      queries++;
      result = aggValue(computeAggField(members), "mean");
      continue;
    }
    memberPuts += 1; // blob coalesced write per event (all models)
    vals.set(step.member, step.value);
    if (step.changed) {
      const seq = (seqByMember.get(step.member) ?? 0) + 1;
      seqByMember.set(step.member, seq);
      rpcs += 1; // push RPC
      if (applyAggDelta(members, step.member, seq, step.value, 0)) companionPuts += 1;
    }
  }
  const cpuMs = performance.now() - t0;
  return { rpcs, companionPuts, memberPuts, queries, result, cpuMs };
}

// ---- Model B: TS fan-out per query ----
function runFanout() {
  const vals = new Map();
  let rpcs = 0;
  let memberPuts = 0;
  let queries = 0;
  let result = null;
  const t0 = performance.now();
  for (const step of trace) {
    if (step.query) {
      rpcs += N_MEMBERS; // fan-out reads
      queries++;
      let sum = 0;
      let n = 0;
      for (let i = 0; i < N_MEMBERS; i++) {
        const v = vals.get(`m${i}`);
        if (v !== undefined) {
          sum += v;
          n++;
        }
      }
      result = n ? sum / n : null;
      continue;
    }
    memberPuts += 1;
    vals.set(step.member, step.value);
  }
  const cpuMs = performance.now() - t0;
  return { rpcs, companionPuts: 0, memberPuts, queries, result, cpuMs };
}

// ---- Model C: TS push, hand-rolled in this file (independent code) ----
function runHandPush() {
  const seen = new Map(); // member -> {seq, value}
  const live = new Map();
  const seqByMember = new Map();
  let rpcs = 0;
  let companionPuts = 0;
  let memberPuts = 0;
  let queries = 0;
  let result = null;
  const t0 = performance.now();
  // First-wake registration (hand equivalent of Still's init push).
  for (let i = 0; i < N_MEMBERS; i++) {
    rpcs += 1;
    seqByMember.set(`m${i}`, 1);
    seen.set(`m${i}`, { seq: 1, value: 200 + (i % 7) });
    live.set(`m${i}`, 200 + (i % 7));
    companionPuts += 1;
  }
  for (const step of trace) {
    if (step.query) {
      rpcs += 1;
      queries++;
      let sum = 0;
      let n = 0;
      for (const v of live.values()) {
        sum += v;
        n++;
      }
      result = n ? sum / n : null;
      continue;
    }
    memberPuts += 1;
    if (step.changed) {
      const seq = (seqByMember.get(step.member) ?? 0) + 1;
      seqByMember.set(step.member, seq);
      rpcs += 1;
      const cur = seen.get(step.member);
      if (!cur || seq > cur.seq) {
        seen.set(step.member, { seq, value: step.value });
        live.set(step.member, step.value);
        companionPuts += 1;
      }
    }
  }
  const cpuMs = performance.now() - t0;
  return { rpcs, companionPuts, memberPuts, queries, result, cpuMs };
}

const still = runStill();
const fanout = runFanout();
const hand = runHandPush();

// Query-compute micromeasure (shipped core scan at N=200)
const members200 = {};
for (let i = 0; i < N_MEMBERS; i++) members200[`m${i}`] = { seq: 1, value: 200 + (i % 7), appliedAt: 0 };
{
  const t0 = performance.now();
  for (let i = 0; i < 1000; i++) computeAggField(members200);
  var computeUsPerQuery = (performance.now() - t0) / 1000 * 1000;
}

const changedEvents = trace.filter((s) => s.changed).length;
const modeled = {
  stillQueryLatencyMs: RIG.singleReadMs,
  fanoutQueryLatencyMs: RIG.fanout50ParallelMs * (N_MEMBERS / 50), // linear-in-N parallel wave model (labeled estimate)
  stillPushLatencyMs: RIG.pushPersistMs,
};
const out = {
  workload: { members: N_MEMBERS, events: EVENTS, queries: QUERIES, changeProbability: CHANGE_P, changedEvents },
  models: {
    stillIncremental: { ...still, cpuMsTotal: +still.cpuMs.toFixed(1) },
    tsFanout: { ...fanout, cpuMsTotal: +fanout.cpuMs.toFixed(1) },
    tsPushHandRolled: { ...hand, cpuMsTotal: +hand.cpuMs.toFixed(1), note: "same push semantics hand-implemented in bench script; ops identical by construction — difference is code ownership (~35 lines harness-local vs generated)" },
  },
  queryComputeUsPerQueryN200: +computeUsPerQuery.toFixed(2),
  modeledLatency: modeled,
  equivalence: {
    stillMean: still.result,
    fanoutMean: fanout.result,
    handMean: hand.result,
    allEqual: still.result === fanout.result && fanout.result === hand.result,
  },
  ratios: {
    rpcsFanoutOverStill: +(fanout.rpcs / still.rpcs).toFixed(2),
    queriesServed: QUERIES,
  },
};
console.log(JSON.stringify(out, null, 2));
if (!out.equivalence.allEqual) process.exit(1);
