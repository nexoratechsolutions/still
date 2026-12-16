// In-process CPU + heap comparison: per-shape generated class vs JS
// bench-default handler model, identical fake storage shapes.
// Shape side: generated class transpiled in-memory (same harness as
// tests/specialize.test.ts) over a sync FakeKv (DO kv semantics).
// JS side: bench-default fetch logic replicated over async Map storage.
// Run: node --expose-gc scripts/bench-shape-cpu.mjs
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { compile } from "../dist/src/compiler.js";
import { parse } from "../dist/src/parser.js";

const SRC = `
actor P {
  budget cpu 8ms;
  state n: Number = 0;
  on ping -> state.n = n + 1;
}`;

class FakeKv {
  constructor() {
    this.map = new Map();
  }
  get(k) {
    const v = this.map.get(k);
    return v === undefined ? undefined : structuredClone(v);
  }
  put(k, v) {
    this.map.set(k, structuredClone(v));
  }
  delete(k) {
    this.map.delete(k);
  }
  list(o) {
    let out = [...this.map.entries()].filter(([k]) => k.startsWith(o.prefix)).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    if (o.limit !== undefined) out = out.slice(0, o.limit);
    return out;
  }
}

const compiled = compile(parse(SRC), { specialize: true, specializeShape: true });
const js = ts.transpileModule(compiled.actorsTs, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const dir = mkdtempSync(join(tmpdir(), "still-shape-cpu-"));
writeFileSync(join(dir, "stub.mjs"), "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n");
const streamUrl = pathToFileURL(join(process.cwd(), "dist/src/runtime/stream.js")).href;
const rewritten = js
  .replace(/from\s+"cloudflare:workers"/, `from ${JSON.stringify(pathToFileURL(join(dir, "stub.mjs")).href)}`)
  .replace(/from\s+"[^"]*stream\.js"/, `from ${JSON.stringify(streamUrl)}`);
writeFileSync(join(dir, "actors.mjs"), rewritten);
const mod = await import(pathToFileURL(join(dir, "actors.mjs")).href);

function makeCtx(kv) {
  const state = { platformAt: null };
  return {
    id: { name: "inst" },
    storage: {
      kv,
      setAlarm: async (t) => {
        state.platformAt = t;
      },
      getAlarm: async () => state.platformAt,
      deleteAlarm: async () => {
        state.platformAt = null;
      },
    },
  };
}

async function bench(label, setup, step, ops = 20000) {
  const ctx = setup();
  for (let i = 0; i < 2000; i++) await step(ctx, i);
  global.gc?.();
  const heap0 = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  for (let i = 0; i < ops; i++) await step(ctx, i);
  const ms = performance.now() - t0;
  global.gc?.();
  const heap1 = process.memoryUsage().heapUsed;
  return { label, ops, usPerOp: +((ms * 1000) / ops).toFixed(3), heapDeltaPerOpB: +(((heap1 - heap0) / ops)).toFixed(1) };
}

const shape = await bench(
  "shape-generated-ping",
  () => {
    const kv = new FakeKv();
    const inst = new mod.P(makeCtx(kv), {});
    inst._now = () => 1700000000000;
    return { inst, kv };
  },
  async (c) => {
    await c.inst.handleStillEvent("ping", "");
  },
);

const jsModel = await bench(
  "js-model-put-setAlarm",
  () => ({ storage: new Map(), async put(k, v) { this.set(k, v); } }),
  async (c) => {
    const now = Date.now();
    c.storage.set("lastSeen", now);
    c.storage.set("__alarm", now + 2000);
  },
);

console.log(
  JSON.stringify(
    {
      rig: "node in-process, --expose-gc, heapUsed delta/op (comparative proxy); shape uses REAL generated class over sync FakeKv; JS model replicates bench-default two-put handler over Map",
      results: { shape, jsModel },
    },
    null,
    2,
  ),
);
