// JS vs Wasm (AssemblyScript) numeric kernel: recursive fib(28).
// Context: Rust Workers compile to Wasm like this; JS Workers run V8 JIT.
// For tiny event handlers the platform floor dominates (see latency
// compare); for sustained numeric kernels Wasm can win. Measure both.
import { readFileSync } from "node:fs";

function fibJS(n) {
  return n < 2 ? n : fibJS(n - 1) + fibJS(n - 2);
}
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

const bytes = readFileSync(new URL("./fib.wasm", import.meta.url));
const tInst0 = performance.now();
const { instance } = await WebAssembly.instantiate(bytes, {});
const instantiateMs = performance.now() - tInst0;
const fibWasm = instance.exports.fib;

for (const n of [20, 28]) {
  const jsTimes = [], wasmTimes = [];
  for (let i = 0; i < 5; i++) {
    let t0 = performance.now(); const a = fibJS(n); jsTimes.push(performance.now() - t0);
    t0 = performance.now(); const b = fibWasm(n); wasmTimes.push(performance.now() - t0);
    if (a !== b) throw new Error(`mismatch fib(${n}): js=${a} wasm=${b}`);
  }
  console.log(`fib(${n})=${fibJS(n)} JS median=${median(jsTimes).toFixed(2)}ms Wasm median=${median(wasmTimes).toFixed(2)}ms ratio=${(median(jsTimes) / median(wasmTimes)).toFixed(2)}x`);
}
console.log(`wasm bytes=${bytes.length} instantiateMs=${instantiateMs.toFixed(2)}`);
