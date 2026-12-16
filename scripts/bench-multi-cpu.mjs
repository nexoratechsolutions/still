// Multi-actor shape ping CPU: loads generated classes from an app dir, pings A+B alternating.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const appDir = process.argv[2];
const label = process.argv[3] ?? appDir;
const src = readFileSync(join(appDir, "src/actors.ts"), "utf8");
const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const dir = mkdtempSync(join(tmpdir(), "e5cpu-"));
writeFileSync(join(dir, "stub.mjs"), "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n");
const streamUrl = pathToFileURL(join(process.cwd(), "dist/src/runtime/stream.js")).href;
const rewritten = js
  .replace(/from\s+"cloudflare:workers"/g, `from ${JSON.stringify(pathToFileURL(join(dir, "stub.mjs")).href)}`)
  .replace(/from\s+"[^"]*stream\.js"/g, `from ${JSON.stringify(streamUrl)}`);
writeFileSync(join(dir, "actors.mjs"), rewritten);
const mod = await import(pathToFileURL(join(dir, "actors.mjs")).href);

class FakeKv {
  constructor() { this.map = new Map(); }
  get(k) { const v = this.map.get(k); return v === undefined ? undefined : structuredClone(v); }
  put(k, v) { this.map.set(k, structuredClone(v)); }
  delete(k) { this.map.delete(k); }
  list(o) { let out = [...this.map.entries()].filter(([k]) => k.startsWith(o.prefix)).sort((a, b) => (a[0] < b[0] ? -1 : 1)); return out; }
}
function ctxFor(kv) {
  const st = { at: null };
  return { id: { name: "inst" }, storage: { kv, setAlarm: async (t) => { st.at = t; }, getAlarm: async () => st.at, deleteAlarm: async () => { st.at = null; } } };
}
const now = { v: 1700000000000 };
const mk = (Cls) => {
  class Sub extends Cls { _now() { return now.v; } }
  return new Sub(ctxFor(new FakeKv()), {});
};
const a = mk(mod.A);
const b = mk(mod.B);
const OPS = 20000;
for (let i = 0; i < 2000; i++) { now.v += 1; await a.handleStillEvent("ping", ""); await b.handleStillEvent("ping", ""); }
const per = [];
for (let rep = 0; rep < 5; rep++) {
  globalThis.gc?.();
  const t0 = performance.now();
  for (let i = 0; i < OPS; i++) { now.v += 1; await a.handleStillEvent("ping", ""); await b.handleStillEvent("ping", ""); }
  const ms = performance.now() - t0;
  per.push(+((ms * 1000) / (OPS * 2)).toFixed(3));
  console.log(`${label} rep${rep}: ${(ms * 1000 / (OPS * 2)).toFixed(3)} us/op (pair)`);
}
per.sort((x, y) => x - y);
console.log(`${label} median us/op(pair) = ${per[Math.floor(per.length / 2)]}`);
