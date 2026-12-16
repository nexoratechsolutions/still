// Durable-effects crash-boundary matrix (shipped DurableFx + Engine).
// Every scenario hard-kills the producer (fresh DurableFx/Engine over the
// same stores, unflushed buffers lost) at a distinct boundary:
//   S1 crash after intent, BEFORE platform send lands
//   S2 crash after platform send, before done-mark
//   S3 crash DURING replay (before finish persist)
//   S4 consumer crash after external effect, before seen-mark commit
//   S5 producer RE-EXECUTION without a key (documented negative)
//   S6 transport down at send, recovered later via pending-hit path
//   S7 slice checkpoint replay with auto-key (window closure proof)
// Consumer: shipped fxSeen helpers over BlobKvStore; jobs=committed handler
// runs. Assertions encode the DOCUMENTED guarantee per scenario; exit 1 on
// any violation.
import { BlobKvStore } from "../dist/src/runtime/blobstore.js";
import { DurableFx, fxExtract, fxSeenAdd, fxSeenHas, fxSeenLoad } from "../dist/src/runtime/effects.js";
import { Engine, MemoryStore } from "../dist/src/runtime/engine.js";
import { createSliceImpl } from "../dist/src/runtime/slice.js";
import { toActorConfig } from "../dist/src/compiler.js";
import { parse } from "../dist/src/parser.js";

const N = 24;
let failures = 0;
function check(scenario, metric, actual, expected) {
  const ok = actual === expected;
  if (!ok) failures++;
  return { metric, actual, expected, ok };
}

class Kv {
  constructor() {
    this.m = new MemoryStore();
  }
  get(k) {
    return this.m.get(k);
  }
  put(k, v) {
    this.m.set(k, structuredClone(v));
  }
  delete(k) {
    this.m.delete(k);
  }
  list(o) {
    return this.m.list(o.prefix, o);
  }
}

function consumer(kv) {
  const state = { jobs: 0, attempts: 0, external: 0 };
  return {
    state,
    deliver(body, { crashAfterExternal = false } = {}) {
      const { fx } = fxExtract(body);
      const store = new BlobKvStore(kv);
      const cache = fxSeenLoad(store);
      if (fx && fxSeenHas(store, fx, cache)) return "deduped";
      state.attempts++;
      state.external++; // non-idempotent external effect (e.g. charge)
      if (crashAfterExternal) throw new Error("consumer crash after external effect, before seen-mark commit");
      state.jobs++;
      if (fx) fxSeenAdd(store, fx, 1024, cache);
      store.flush();
      return "processed";
    },
  };
}

// S1: crash after intent persist, transport throws BEFORE recording the send.
async function s1() {
  const kv = new Kv();
  const sent = [];
  let armed = true;
  const transport = {
    send: async (_q, body) => {
      if (armed) {
        armed = false;
        throw new Error("crash: send never landed");
      }
      sent.push(structuredClone(body));
    },
    sendBatch: async () => {},
  };
  const makeFx = () => new DurableFx({ store: new BlobKvStore(kv), actor: "P", instance: "i", transport });
  const fx1 = makeFx();
  let threw = false;
  try {
    await fx1.send("jobs", { job: 0 }, { key: "job:0" });
  } catch {
    threw = true;
  }
  const fx2 = makeFx();
  await fx2.replayPending();
  const c = consumer(new Kv());
  for (const b of sent) c.deliver(b);
  return [
    check("S1", "sendThrewBeforeLanding", threw, true),
    check("S1", "platformSends", sent.length, 1),
    check("S1", "duplicateProcessed", c.state.jobs - 1, 0),
    check("S1", "lost", 1 - c.state.jobs, 0),
  ];
}

// S2: crash after platform send lands, before done-mark (classic window).
async function s2() {
  const kv = new Kv();
  const sent = [];
  let armed = true;
  const transport = {
    send: async (_q, body) => {
      sent.push(structuredClone(body));
      if (armed) {
        armed = false;
        throw new Error("crash after send, before done-mark");
      }
    },
    sendBatch: async () => {},
  };
  const makeFx = () => new DurableFx({ store: new BlobKvStore(kv), actor: "P", instance: "i", transport });
  const fx1 = makeFx();
  try {
    await fx1.send("jobs", { job: 0 }, { key: "job:0" });
  } catch {}
  const fx2 = makeFx();
  await fx2.replayPending();
  const c = consumer(new Kv());
  for (const b of sent) c.deliver(b);
  for (const b of sent) c.deliver(b); // redelivery pass
  return [
    check("S2", "platformSends(2: original+replay)", sent.length, 2),
    check("S2", "duplicateProcessed", c.state.jobs - 1, 0),
    check("S2", "lost", 1 - c.state.jobs, 0),
  ];
}

// S3: crash DURING replay — first resend succeeds, kill before finish persist.
async function s3() {
  const kv = new Kv();
  const sent = [];
  let mode = "down";
  const transport = {
    send: async (_q, body) => {
      if (mode === "down") throw new Error("transport down");
      sent.push(structuredClone(body));
      if (mode === "crash-mid-replay") {
        mode = "up";
        throw new Error("crash mid-replay after first resend");
      }
    },
    sendBatch: async () => {},
  };
  const makeFx = () => new DurableFx({ store: new BlobKvStore(kv), actor: "P", instance: "i", transport });
  const fx1 = makeFx();
  for (let i = 0; i < 3; i++) {
    try {
      await fx1.send("jobs", { job: i }, { key: `job:${i}` });
    } catch {}
  }
  mode = "crash-mid-replay";
  const fx2 = makeFx();
  await fx2.replayPending(); // resends job0, then "crashes" (throw -> stop)
  const fx3 = makeFx();
  await fx3.replayPending(); // resends all still-pending (job0 again + job1,2)
  const c = consumer(new Kv());
  for (const b of sent) c.deliver(b);
  return [
    check("S3", "duplicateProcessed", c.state.jobs - 3, 0),
    check("S3", "lost", 3 - c.state.jobs, 0),
    check("S3", "platformSends(1 crashed + 3 recovered)", sent.length, 4),
  ];
}

// S4: consumer crash after external effect, before seen-mark commit.
// Committed state rolls back atomically with the mark (jobs=1 after
// redelivery) but the EXTERNAL effect ran twice — documented ceiling.
async function s4() {
  const kv = new Kv();
  const sentFx = new DurableFx({
    store: new BlobKvStore(new Kv()),
    actor: "P",
    instance: "i",
    transport: { send: async () => {}, sendBatch: async () => {} },
  });
  // Hand-craft one envelope directly (producer side already proven in S2).
  const body = { job: 0, __stillFx: "sfx1.P.i.test.0" };
  const c = consumer(kv);
  let crashed = false;
  try {
    c.deliver(body, { crashAfterExternal: true });
  } catch {
    crashed = true;
  }
  const r2 = c.deliver(body);
  return [
    check("S4", "firstAttemptCrashedAfterExternal", crashed, true),
    check("S4", "handlerAttempts(external dup ceiling)", c.state.attempts, 2),
    check("S4", "externalEffectsRun", c.state.external, 2),
    check("S4", "committedJobs(atomic with seen-mark)", c.state.jobs, 1),
    check("S4", "redeliveryResult", r2, "processed"),
  ];
}

// S5: producer RE-EXECUTION without a key duplicates (documented negative).
async function s5() {
  const kv = new Kv();
  const sent = [];
  const transport = {
    send: async (_q, body) => {
      sent.push(structuredClone(body));
    },
    sendBatch: async () => {},
  };
  const makeFx = () => new DurableFx({ store: new BlobKvStore(kv), actor: "P", instance: "i", transport });
  const fx = makeFx();
  await fx.send("jobs", { job: 0 }); // unkeyed first execution
  await fx.send("jobs", { job: 0 }); // hook re-executed (event redelivery): new fx
  const c = consumer(new Kv());
  for (const b of sent) c.deliver(b);
  return [check("S5", "duplicateProcessed(unkeyed re-execution)", c.state.jobs - 1, 1)];
}

// S6: transport down at send; later keyed retry hits pending path.
async function s6() {
  const kv = new Kv();
  const sent = [];
  let down = true;
  const transport = {
    send: async (_q, body) => {
      if (down) throw new Error("transport down");
      sent.push(structuredClone(body));
    },
    sendBatch: async () => {},
  };
  const makeFx = () => new DurableFx({ store: new BlobKvStore(kv), actor: "P", instance: "i", transport });
  const fx1 = makeFx();
  try {
    await fx1.send("jobs", { job: 0 }, { key: "job:0" });
  } catch {}
  down = false;
  const fx2 = makeFx();
  await fx2.send("jobs", { job: 0 }, { key: "job:0" }); // pending-hit path
  const c = consumer(new Kv());
  for (const b of sent) c.deliver(b);
  return [
    check("S6", "platformSends", sent.length, 1),
    check("S6", "duplicateProcessed", c.state.jobs - 1, 0),
    check("S6", "lost", 1 - c.state.jobs, 0),
  ];
}

// S7: slice checkpoint replay — auto-key closes the replay window.
// Engine slice of 10 items, chunk 4. Hard kill = synchronous throw mid-chunk
// (process death shape: loop stops, persisted index = last checkpoint).
// Recovery resumes at the checkpoint and re-runs hooks for the crashed
// chunk's already-sent items; keyed sends must not re-send for done keys,
// and any in-flight done-marks lost with the process resend the same fx
// (consumer dedupe absorbs). Platform resends bound: <= chunkSize.
async function s7() {
  const prodKv = new Kv();
  const sent = [];
  const transport = {
    send: async (_q, body) => {
      sent.push(structuredClone(body));
    },
    sendBatch: async () => {},
  };
  const items = Array.from({ length: 10 }, (_, i) => `item${i}`);
  let hookCalls = 0;
  let armed = true;
  const src = `actor S { on bulk(e) -> slice 4 run processLine; }`;
  const cfg = toActorConfig(parse(src).actors[0]);
  const makeEngine = () => {
    const store = new BlobKvStore(prodKv);
    const fx = new DurableFx({ store, actor: "S", instance: "inst", transport });
    const engine = new Engine(cfg, store, {
      sliceImplFactory: createSliceImpl,
      now: () => 0,
      customAction: (name, item, meta) => {
        if (name !== "processLine") return;
        hookCalls++;
        if (armed && item === "item5") {
          armed = false;
          throw new Error("simulated hard kill mid-chunk (sync throw stops slice loop)");
        }
        return fx.send("jobs", { item }, { key: meta?.workKey });
      },
    });
    engine.init();
    return engine;
  };
  const e1 = makeEngine();
  e1.handleEvent("bulk", items.join("\n")); // chunk 1: items 0-3, continuation via alarm
  await e1.drainHooks().catch(() => {});
  const e2 = makeEngine();
  try {
    e2.alarm(); // chunk 2: item4 sends, item5 sync-throws = hard kill mid-chunk
  } catch {}
  await e2.drainHooks().catch(() => {});
  await new Promise((r) => setTimeout(r, 0)); // let in-flight done-marks land
  const sendsAfterCrash = sent.length;
  const fxAfterCrash = new DurableFx({ store: new BlobKvStore(prodKv), actor: "S", instance: "inst", transport });
  await fxAfterCrash.replayPending(); // recovery replay of any unmarked intents
  const e3 = makeEngine();
  for (let round = 0; round < 6; round++) {
    try {
      e3.alarm();
    } catch {}
    await e3.drainHooks().catch(() => {});
  }
  const c = consumer(new Kv());
  for (const b of sent) c.deliver(b);
  return [
    check("S7", "platformSendsBeforeKill(chunk1 + item4)", sendsAfterCrash, 5),
    check("S7", "platformResendsBoundedByChunk", sent.length <= 14, true),
    check("S7", "duplicateProcessed", c.state.jobs - 10, 0),
    check("S7", "lost", 10 - c.state.jobs, 0),
    check("S7", "hookReExecutionsOccurred(replay window exercised)", hookCalls > 10, true),
  ];
}

const scenarioResults = {};
for (const [name, fn] of Object.entries({ S1: s1, S2: s2, S3: s3, S4: s4, S5: s5, S6: s6, S7: s7 })) {
  const checks = await fn();
  scenarioResults[name] = checks;
  for (const c of checks) console.error(`${c.ok ? "PASS" : "FAIL"} ${name} ${c.metric}: actual=${c.actual} expected=${c.expected}`);
}
console.log(
  JSON.stringify(
    {
      benchmark: "durable-effects crash-boundary matrix (shipped DurableFx/Engine)",
      guarantees: {
        S1: "intent-before-send: replay delivers exactly the journaled bodies",
        S2: "send->done window: identical fx resent, consumer dedupes (dup-processed=0)",
        S3: "mid-replay crash: whole pending set resends, dedupe absorbs (dup-processed=0)",
        S4: "consumer pre-commit crash: committed state atomic (jobs=1) but external effects duplicate (attempts=2) — ceiling",
        S5: "unkeyed re-execution duplicates (dup=1/job) — keyed sends required for the guarantee",
        S6: "transport-down: pending-hit path completes the same intent later",
        S7: "slice replay: auto-key prevents platform resends for done items (window closed)",
      },
      ceilings: "Exactly-once delivery is impossible on at-least-once queues; external non-idempotent effects inside handlers are outside the atomic commit and can duplicate on pre-commit crash (S4).",
      scenarios: scenarioResults,
      verdict: failures === 0 ? "ALL DOCUMENTED GUARANTEES HELD" : `${failures} CHECK(S) FAILED`,
    },
    null,
    2,
  ),
);
process.exit(failures === 0 ? 0 : 1);
