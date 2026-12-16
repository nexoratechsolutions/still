// Break-even experiment: large derived-expression evaluation ×3 ways.
//  1. Engine AST interpreter (current): recursive evalExpr over RuntimeExpr tree
//  2. Direct JS codegen: same tree compiled to a straight-line JS function
//  3. Wasm kernel: same tree compiled to AssemblyScript -> Wasm (64 f64 params)
// 64 state inputs, 63 binary ops. Values cycle deterministically per rep.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

import { Engine, MemoryStore } from "../dist/src/runtime/engine.js";

const N = 64;
const values = Array.from({ length: N }, (_, i) => ((i * 37) % 101) / 10 + 1);

// Build the reduction tree once, three representations at different levels.
function combine(level, l, r) {
  return level % 2 === 0 ? `(${l} + ${r})` : `(${l} * ${r} * 0.001)`;
}
function treeString(leaves) {
  let level = 0;
  let cur = leaves;
  while (cur.length > 1) {
    const next = [];
    for (let i = 0; i < cur.length; i += 2) next.push(combine(level, cur[i], cur[i + 1]));
    cur = next;
    level++;
  }
  return cur[0];
}
const jsExpr = treeString(Array.from({ length: N }, (_, i) => `s.a${i}`));
const asExpr = treeString(Array.from({ length: N }, (_, i) => `a${i}`));

// --- 1. Engine AST interpreter ---
function astTree(leaves, level = 0) {
  if (leaves.length === 1) return leaves[0];
  const next = [];
  for (let i = 0; i < leaves.length; i += 2) {
    const l = leaves[i], r = leaves[i + 1];
    next.push(
      level % 2 === 0
        ? { kind: "bin", op: "+", left: l, right: r }
        : { kind: "bin", op: "*", left: { kind: "bin", op: "*", left: l, right: r }, right: { kind: "number", value: 0.001 } },
    );
  }
  return astTree(next, level + 1);
}
const cfg = {
  name: "Bench",
  budget: { cpuMs: 10, writesPerDay: -1, requestsPerDay: -1, neuronsPerDay: -1 },
  states: values.map((v, i) => ({ name: `a${i}`, type: "Number", initial: v })),
  derived: [
    {
      name: "total",
      expr: astTree(values.map((_, i) => ({ kind: "ref", name: `a${i}` }))),
    },
  ],
  handlers: [],
  expectations: [],
};
const engine = new Engine(cfg, new MemoryStore(), { now: () => 0 });
engine.init();

// --- 2. Direct JS ---
const direct = new Function("s", `return ${jsExpr};`);

// --- 3. Wasm (AssemblyScript) ---
const params = Array.from({ length: N }, (_, i) => `a${i}: f64`).join(", ");
writeFileSync("bench-wasm/derived64.ts", `export function compute(${params}): f64 { return ${asExpr}; }\n`);
execFileSync("npx", ["asc", "bench-wasm/derived64.ts", "--outFile", "bench-wasm/derived64.wasm", "--optimize"], { stdio: "pipe" });
const wasmBytes = readFileSync("bench-wasm/derived64.wasm");
const tInst = performance.now();
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const instantiateMs = performance.now() - tInst;
const wasmCompute = instance.exports.compute;

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
const REPS = 2000;
const results = {};
// sanity: all three agree (values mutate a0 per rep but all read same state)
{
  const state = Object.fromEntries(values.map((v, i) => [`a${i}`, v]));
  const viaEngine = engine.getDerived("total");
  const viaDirect = direct(state);
  const viaWasm = wasmCompute(...values);
  results.agreement = { engine: +viaEngine.toPrecision(12), direct: +viaDirect.toPrecision(12), wasm: +viaWasm.toPrecision(12) };
}
for (const [name, fn] of [
  ["engineAST", (rep) => { engine.setField("a0", values[0] + rep * 0.001); return engine.getDerived("total"); }],
  ["directJS", (rep) => { const s = {}; for (let i = 0; i < N; i++) s[`a${i}`] = i === 0 ? values[0] + rep * 0.001 : values[i]; return direct(s); }],
  ["wasm", (rep) => wasmCompute(values[0] + rep * 0.001, ...values.slice(1))],
]) {
  const times = [];
  for (let rep = 0; rep < REPS; rep++) {
    const t0 = performance.now();
    fn(rep);
    times.push(performance.now() - t0);
  }
  results[name] = { usPerEval: +(median(times) * 1000).toFixed(3) };
}
// Cached derived read (no invalidation) for reference.
{
  const times = [];
  for (let rep = 0; rep < REPS; rep++) {
    const t0 = performance.now();
    engine.getDerived("total");
    times.push(performance.now() - t0);
  }
  results.engineCached = { usPerEval: +(median(times) * 1000).toFixed(3) };
}
results.wasmBytes = wasmBytes.length;
results.wasmInstantiateMs = +instantiateMs.toFixed(2);
console.log(JSON.stringify(results, null, 2));
