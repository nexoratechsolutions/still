// In-process CPU + allocation comparison: Still Engine ping vs a JS model
// of bench-default's handler (put + setAlarm per ping) over the same
// in-memory store shape. Run: node --expose-gc scripts/bench-phase3-cpu.mjs
// Allocation methodology: gc() forced, heapUsed delta over N ops / N.
// This measures heap RETAINED at the sample instant only — short-lived
// objects collected before sampling are invisible (Phase 4 E0 label
// fix; do not read as allocation rate). Comparative proxy, same rig.
import { Engine, MemoryStore } from "../dist/src/runtime/engine.js";
import { BlobKvStore } from "../dist/src/runtime/blobstore.js";
import { toActorConfig } from "../dist/src/compiler.js";
import { parse } from "../dist/src/parser.js";

const HOME_SRC = `
actor Home {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else alert after 10m escalate [owner, neighbour];
}`;

// Dual-interface (Store + KvLike) counting KV over MemoryStore.
class CountingStore {
  constructor() {
    this.m = new MemoryStore();
    this.ops = 0;
  }
  get(k) {
    this.ops++;
    return this.m.get(k);
  }
  set(k, v) {
    this.ops++;
    return this.m.set(k, v);
  }
  put(k, v) {
    this.ops++;
    return this.m.set(k, v);
  }
  delete(k) {
    this.ops++;
    return this.m.delete(k);
  }
  list(prefix, opts) {
    return this.m.list(prefix, opts);
  }
}

const results = {};
function loopBench(label, setup, step, ops = 20_000) {
  const ctx = setup();
  for (let i = 0; i < 2000; i++) step(ctx, i);
  global.gc?.();
  const heap0 = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  for (let i = 0; i < ops; i++) step(ctx, i);
  const ms = performance.now() - t0;
  global.gc?.();
  const heap1 = process.memoryUsage().heapUsed;
  return { label, ops, usPerOp: +((ms * 1000) / ops).toFixed(3), heapDeltaPerOpB: +((heap1 - heap0) / ops).toFixed(1), storeOps: ctx.store?.ops ?? null };
}

// Adapter shape: handleEvent + blob flush per event (as do-base does).
results.stillFinite = loopBench(
  "still-engine-ping-finite-blob-flush",
  () => {
    const kv = new CountingStore();
    const blob = new BlobKvStore(kv);
    // Finite code path, huge budgets so 20k ops never exhaust (1500/day would reject).
    const src = HOME_SRC.replace("requests 1500/day", "requests 100000000/day").replace("writes 100000/day", "writes 100000000/day");
    const engine = new Engine(toActorConfig(parse(src).actors[0]), blob, { now: () => 1_700_000_000_000 });
    engine.init();
    blob.flush();
    kv.ops = 0;
    return { engine, blob, store: kv };
  },
  (ctx) => {
    ctx.engine.handleEvent("ping");
    ctx.blob.flush();
  },
);

results.stillUnlimited = loopBench(
  "still-engine-ping-unlimited-blob-flush",
  () => {
    // Truly unlimited: drop the budget clause entirely (Phase 4 E0 fix —
    // this arm previously used the same huge finite budgets as the
    // finite arm, so the delta was noise, not a budget-cost measure).
    // CPU guard stays (cpu 8ms only) so the arm differs solely in
    // requests/writes accounting.
    const src = HOME_SRC.replace("budget cpu 8ms, writes 100000/day, requests 1500/day;", "budget cpu 8ms;");
    const kv = new CountingStore();
    const blob = new BlobKvStore(kv);
    const engine = new Engine(toActorConfig(parse(src).actors[0]), blob, { now: () => 1_700_000_000_000 });
    engine.init();
    blob.flush();
    kv.ops = 0;
    return { engine, blob, store: kv };
  },
  (ctx) => {
    ctx.engine.handleEvent("ping");
    ctx.blob.flush();
  },
);

// JS model of bench-default Home.fetch ping: put lastSeen + setAlarm(now+2000).
results.jsModel = loopBench(
  "js-model-put-setAlarm",
  () => {
    const storage = new CountingStore();
    return { storage, store: storage };
  },
  (ctx, i) => {
    const now = 1_700_000_000_000 + i;
    ctx.storage.set("lastSeen", now);
    ctx.storage.set("__alarm", now + 2000);
  },
);
results.jsModel.store = { ops: results.jsModel.storeOps };
delete results.jsModel.storeOps;
results.stillFinite.storeOps = results.stillFinite.storeOps;

console.log(JSON.stringify({ rig: "node in-process, --expose-gc, heapUsed delta/op (comparative proxy)", results }, null, 2));
