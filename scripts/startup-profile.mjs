#!/usr/bin/env node
// Cold-start stage profile (local Node proxies — NOT workerd/edge numbers):
//  1. module load time per runtime/compiler module (fresh process each)
//  2. Engine construction
//  3. init() cold (empty store) vs warm (initialized store), store-op counts
//  4. first handleEvent after wake
//  5. bundle syntax-compile time (vm.Script) for generated-app bundles
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { toActorConfig } from "../dist/src/compiler.js";
import { Engine, MemoryStore } from "../dist/src/runtime/engine.js";
import { parse } from "../dist/src/parser.js";

function median(xs) { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; }

// 1. Module load (fresh node process importing the dist module).
const modules = [
  "dist/src/runtime/engine.js", "dist/src/runtime/blobstore.js", "dist/src/runtime/bindings.js",
  "dist/src/runtime/ai.js", "dist/src/runtime/area.js", "dist/src/runtime/phi.js",
  "dist/src/runtime/security.js", "dist/src/runtime/stream.js", "dist/src/runtime/workflowSlice.js",
  "dist/src/parser.js", "dist/src/compiler.js", "dist/src/checker.js",
];
const moduleLoad = {};
for (const m of modules) {
  const times = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const r = spawnSync("node", ["--input-type=module", "-e", `await import("./${m}")`], { encoding: "utf8" });
    times.push(performance.now() - t0);
    if (r.status !== 0) { moduleLoad[m] = { error: (r.stderr || "").slice(0, 120) }; break; }
  }
  if (!moduleLoad[m]) moduleLoad[m] = { medianMs: +median(times).toFixed(2) };
}
const bare = [];
for (let i = 0; i < 5; i++) {
  const t0 = performance.now();
  spawnSync("node", ["-e", ""], { encoding: "utf8" });
  bare.push(performance.now() - t0);
}

// 2-4. Engine stages with a counting store.
class CountingStore extends MemoryStore {
  gets = 0; sets = 0; lists = 0;
  get(k) { this.gets++; return super.get(k); }
  set(k, v) { this.sets++; super.set(k, v); }
  list(p, o) { this.lists++; return super.list(p, o); }
  reset() { this.gets = this.sets = this.lists = 0; }
  ops() { return { gets: this.gets, sets: this.sets, lists: this.lists }; }
}
const cfg = toActorConfig(parse(readFileSync("examples/sentinel.still", "utf8")).actors.find((a) => a.name === "Home"));
const now = Date.UTC(2026, 0, 1);
function timeit(fn, reps = 200) {
  const times = [];
  for (let i = 0; i < reps; i++) { const t0 = performance.now(); fn(i); times.push(performance.now() - t0); }
  return +median(times).toFixed(3);
}
const constructUs = timeit(() => new Engine(cfg, new MemoryStore(), { now: () => now }), 200) * 1000;

const coldStore = new CountingStore();
let t0 = performance.now();
new Engine(cfg, coldStore, { now: () => now }).init();
const coldInitMs = performance.now() - t0;
const coldInitOps = coldStore.ops();

const warmStore = new CountingStore();
new Engine(cfg, warmStore, { now: () => now }).init(); // first-ever init populates
warmStore.reset();
t0 = performance.now();
new Engine(cfg, warmStore, { now: () => now }).init();
const warmInitMs = performance.now() - t0;
const warmInitOps = warmStore.ops();

const firstEngine = new Engine(cfg, warmStore, { now: () => now });
firstEngine.init();
warmStore.reset();
t0 = performance.now();
firstEngine.handleEvent("ping");
const firstEventMs = performance.now() - t0;
const firstEventOps = warmStore.ops();

// 5. Bundle syntax-compile proxy (vm.Script compile == parse cost floor).
function bundleParse(path) {
  try {
    if (typeof vm.SourceTextModule !== "function") return { note: "run with --experimental-vm-modules for parse timing" };
    const code = readFileSync(path, "utf8");
    const times = [];
    for (let i = 0; i < 10; i++) {
      const s = performance.now();
      new vm.SourceTextModule(code, { identifier: path });
      times.push(performance.now() - s);
    }
    return { bytes: code.length, medianParseMs: +median(times).toFixed(2) };
  } catch (e) {
    return { error: String(e).slice(0, 120) };
  }
}

console.log(JSON.stringify({
  bareNodeProcessMs: +median(bare).toFixed(1),
  moduleLoadMs: moduleLoad,
  engineConstructUs: +constructUs.toFixed(2),
  coldInit: { ms: +coldInitMs.toFixed(3), ops: coldInitOps },
  warmInit: { ms: +warmInitMs.toFixed(3), ops: warmInitOps },
  firstEventAfterWake: { ms: +firstEventMs.toFixed(3), ops: firstEventOps },
  bundleParse: {
    stillDemoBundle: bundleParse("/tmp/bundle2.js"),
    defaultBundle: bundleParse("/tmp/default-bundle.js"),
  },
}, null, 2));
