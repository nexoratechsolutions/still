// Crossover: engine-AST vs Wasm eval time by tree size (node count).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

import { Engine, MemoryStore } from "../dist/src/runtime/engine.js";

function combine(level, l, r) {
  return level % 2 === 0 ? `(${l} + ${r})` : `(${l} * ${r} * 0.001)`;
}
function tree(leaves, level = 0) {
  if (leaves.length === 1) return leaves[0];
  const next = [];
  for (let i = 0; i < leaves.length; i += 2) next.push(combine(level, leaves[i], leaves[i + 1]));
  return tree(next, level + 1);
}
function astTree(leaves, level = 0) {
  if (leaves.length === 1) return leaves[0];
  const next = [];
  for (let i = 0; i < leaves.length; i += 2) {
    const l = leaves[i], r = leaves[i + 1];
    next.push(level % 2 === 0
      ? { kind: "bin", op: "+", left: l, right: r }
      : { kind: "bin", op: "*", left: { kind: "bin", op: "*", left: l, right: r }, right: { kind: "number", value: 0.001 } });
  }
  return astTree(next, level + 1);
}
function median(xs) { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; }

for (const N of [16, 64, 256, 512]) {
  const values = Array.from({ length: N }, (_, i) => ((i * 37) % 101) / 10 + 1);
  const cfg = {
    name: "Bench",
    budget: { cpuMs: 10, writesPerDay: -1, requestsPerDay: -1, neuronsPerDay: -1 },
    states: values.map((v, i) => ({ name: `a${i}`, type: "Number", initial: v })),
    derived: [{ name: "total", expr: astTree(values.map((_, i) => ({ kind: "ref", name: `a${i}` }))) }],
    handlers: [], expectations: [],
  };
  const engine = new Engine(cfg, new MemoryStore(), { now: () => 0 });
  engine.init();
  const params = Array.from({ length: N }, (_, i) => `a${i}: f64`).join(", ");
  const asExpr = tree(Array.from({ length: N }, (_, i) => `a${i}`));
  writeFileSync(`bench-wasm/cross${N}.ts`, `export function compute(${params}): f64 { return ${asExpr}; }\n`);
  execFileSync("npx", ["asc", `bench-wasm/cross${N}.ts`, "--outFile", `bench-wasm/cross${N}.wasm`, "--optimize"], { stdio: "pipe" });
  const bytes = readFileSync(`bench-wasm/cross${N}.wasm`);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const wasm = instance.exports.compute;
  const REPS = 3000;
  const run = (label, fn) => {
    const times = [];
    for (let rep = 0; rep < REPS; rep++) {
      const t0 = performance.now();
      fn(rep);
      times.push(performance.now() - t0);
    }
    return +(median(times) * 1000).toFixed(3);
  };
  const e = run("engine", (rep) => { engine.setField("a0", values[0] + rep * 0.001); return engine.getDerived("total"); });
  const args = [...values.slice(1)];
  const w = run("wasm", (rep) => wasm(values[0] + rep * 0.001, ...args));
  console.log(`N=${N} nodes~${2 * N - 1} engineAST=${e}us wasm=${w}us ratio=${(e / w).toFixed(2)}x wasmBytes=${bytes.length}`);
}
