#!/usr/bin/env node
/**
 * Frontend + derived-evaluation microbench (LOCAL-NODE, deterministic).
 *
 * Measures the compiler front end on a synthetic 120-actor program
 * (tokenize / parse / analyze / compile, median of 7 runs) and the derived
 * evaluator through the engine (15-node chain, forced recompute per event).
 * Numbers are local in-process CPU floors; compare only within one machine
 * and one session.
 *
 * Usage: node scripts/bench-frontend.mjs
 */
import { tokenize } from "../dist/src/lexer.js";
import { parse } from "../dist/src/parser.js";
import { analyze } from "../dist/src/checker.js";
import { compile } from "../dist/src/compiler.js";
import { Engine, MemoryStore } from "../dist/src/runtime/engine.js";
import { createDerivedImpl } from "../dist/src/runtime/derived.js";
import { createAggEngineImpl } from "../dist/src/runtime/aggregate.js";

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
function bench(iters, runs, fn) {
  for (let i = 0; i < Math.min(iters, 20); i++) fn();
  const times = [];
  for (let r = 0; r < runs; r++) {
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) fn();
    times.push(performance.now() - t0);
  }
  const ms = median(times);
  return { usPerOp: +((ms * 1000) / iters).toFixed(2), opsPerSec: Math.round((iters / ms) * 1000) };
}

const parts = [];
for (let i = 0; i < 120; i++) {
  parts.push(
    `// actor ${i}\nactor A${i} {\n  budget cpu 8ms, writes 100000/day, requests 1500/day;\n  state lastSeen: Time = 0;\n  state count: Number = 0;\n  state price: Number = 10;\n  state qty: Number = 2;\n  derived total: Number = price * qty + count;\n  on ping -> state.lastSeen = now(); state.count += 1;\n  on tick -> state.price = 20; log "tick";\n  expect ping every 1m else suspect after 3m alert after 10m escalate [owner, neighbour];\n}\n`,
  );
}
const src = parts.join("\n");
const program = parse(src);

const out = {
  env: { node: process.version, platform: process.platform, arch: process.arch },
  source: { actors: 120, chars: src.length },
  frontend: {
    tokenize: bench(100, 7, () => tokenize(src)),
    parse: bench(100, 7, () => parse(src)),
    analyze: bench(100, 7, () => analyze(program)),
    compile: bench(30, 7, () => compile(program)),
    parsePlusAnalyze: bench(50, 7, () => analyze(parse(src))),
  },
};

// Derived evaluation: 15-node chain, every event invalidates then getState recomputes.
const derived = [];
for (let i = 0; i < 15; i++) {
  derived.push({
    name: `d${i}`,
    expr:
      i === 0
        ? { kind: "bin", op: "+", left: { kind: "bin", op: "*", left: { kind: "ref", name: "base" }, right: { kind: "ref", name: "mult" } }, right: { kind: "ref", name: "add" } }
        : { kind: "bin", op: "+", left: { kind: "bin", op: "*", left: { kind: "ref", name: `d${i - 1}` }, right: { kind: "ref", name: "mult" } }, right: { kind: "ref", name: "base" } },
  });
}
const cfg = {
  name: "Calc15",
  budget: { cpuMs: 8, writesPerDay: -1, requestsPerDay: -1, neuronsPerDay: -1 },
  states: [
    { name: "base", type: "Number", initial: 1 },
    { name: "mult", type: "Number", initial: 2 },
    { name: "add", type: "Number", initial: 1 },
  ],
  derived,
  handlers: [{ trigger: "ping", actions: [{ type: "setExpr", field: "base", expr: { kind: "bin", op: "+", left: { kind: "ref", name: "base" }, right: { kind: "number", value: 1 } } }] }],
  expectations: [],
};
let now = Date.UTC(2026, 0, 1);
const engine = new Engine(cfg, new MemoryStore(), {
  now: () => now,
  derivedImpl: createDerivedImpl(),
  aggImpl: createAggEngineImpl(),
});
engine.init();
engine.getState();
let sink = 0;
out.derived = {
  pingPlusGetStateRecompute15: bench(20_000, 7, () => {
    now += 1000;
    engine.handleEvent("ping");
    sink += engine.getState().d14;
  }),
  // cached getState with derived (no invalidation)
  getStateDerived15CacheHit: bench(50_000, 7, () => {
    sink += engine.getState().d14;
  }),
};
out.sink = sink;
console.log(JSON.stringify(out, null, 2));
