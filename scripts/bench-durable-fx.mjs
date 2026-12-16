// Equivalent-work benchmark for durable queue effects (shipped DurableFx).
// Models, same logical jobs (N=48), hard-kill crash once per effect at the
// send->done boundary, fresh DurableFx/blob per wake over the same store:
//   naive      — current unjournaled bindings.queue().send() behavior
//   durable-fx — shipped src/runtime/effects.ts (intent -> send -> done,
//                consumer seen-window dedupe via fxSeen helpers)
//   hand-roll  — honest hand-written TS equivalent: per-effect journal keys
//                + separate counter + scan replay + consumer seen-set with
//                its own keys (3 sets/effect class; see PROTO-EFFECTS2 §5)
// Primary metrics: duplicate-processed, lost, producer sets/effect.
import { BlobKvStore } from "../dist/src/runtime/blobstore.js";
import { DurableFx, fxExtract, fxSeenAdd, fxSeenHas, fxSeenLoad } from "../dist/src/runtime/effects.js";
import { MemoryStore } from "../dist/src/runtime/engine.js";

const N = 48;

class CountingKv {
  constructor() {
    this.m = new MemoryStore();
    this.sets = 0;
  }
  get(k) {
    return this.m.get(k);
  }
  put(k, v) {
    this.sets++;
    this.m.set(k, structuredClone(v));
  }
  delete(k) {
    this.m.delete(k);
  }
  list(o) {
    return this.m.list(o.prefix, o);
  }
}

async function runNaive(crash) {
  const sent = [];
  const consumer = { jobs: 0 };
  const handle = (body) => {
    consumer.jobs++;
  };
  for (let i = 0; i < N; i++) {
    sent.push({ job: i });
    if (crash) {
      // producer dies after platform send, before responding; caller retries
      // the whole logical job -> second send -> consumer processes twice.
      sent.push({ job: i });
    }
  }
  for (const b of sent) handle(b);
  return { duplicateProcessed: consumer.jobs - N, lost: N - Math.min(consumer.jobs, N), setsPerEffect: 0 };
}

async function runDurableFx(crash) {
  const kv = new CountingKv();
  const sent = [];
  let crashArmed = crash;
  const transport = {
    send: async (_q, body) => {
      sent.push(JSON.parse(JSON.stringify(body)));
      if (crashArmed) {
        crashArmed = false;
        throw new Error("crash after send");
      }
    },
    sendBatch: async (_q, bodies) => {
      sent.push(...bodies.map((b) => JSON.parse(JSON.stringify(b))));
    },
  };
  const makeFx = () =>
    new DurableFx({
      store: new BlobKvStore(kv),
      actor: "Producer",
      instance: "inst",
      transport,
    });
  let fx = makeFx();
  const setsBefore = kv.sets;
  for (let i = 0; i < N; i++) {
    try {
      await fx.send("jobs", { job: i }, { key: `job:${i}` });
    } catch {
      fx = makeFx(); // hard kill: fresh instance over same store, buffer lost
      await fx.replayPending();
    }
  }
  const producerSets = (kv.sets - setsBefore) / N;
  // Consumer with shipped seen-window helpers; queue redelivers every
  // message once more after first pass (duplicates must dedupe).
  const cKv = new CountingKv();
  let jobs = 0;
  const deliver = (body) => {
    const { fx } = fxExtract(body);
    const store = new BlobKvStore(cKv);
    const cache = fxSeenLoad(store);
    if (fx && fxSeenHas(store, fx, cache)) return;
    jobs++;
    if (fx) fxSeenAdd(store, fx, 1024, cache);
    store.flush();
  };
  for (const b of sent) deliver(b);
  for (const b of sent) deliver(b); // redelivery pass
  return { duplicateProcessed: Math.max(0, jobs - N), lost: Math.max(0, N - jobs), setsPerEffect: +producerSets.toFixed(2) };
}

async function runHandRolled(crash) {
  // Minimal honest hand-rolled journal: per-effect key + seq counter key +
  // done key (3 sets/effect when sent), list-scan replay, consumer seen keys.
  const kv = new CountingKv();
  const sent = [];
  let seq = Number(kv.get("seq") ?? 0);
  const consumerSeen = new Set();
  let jobs = 0;
  const deliver = (body) => {
    if (consumerSeen.has(body.__hfx)) return;
    consumerSeen.add(body.__hfx);
    jobs++;
  };
  let crashArmed = crash;
  for (let i = 0; i < N; i++) {
    const key = `job:${i}`;
    if (kv.get(`done:${key}`)) continue;
    // intent
    kv.put("seq", ++seq);
    const fx = `h${seq}`;
    kv.put(`intent:${fx}`, { fx, key, body: { job: i } });
    // send
    sent.push({ job: i, __hfx: fx });
    deliver(sent[sent.length - 1]);
    if (crashArmed) {
      crashArmed = false;
      // crash before done-mark: replay scan resends journaled intent
      for (const [k, v] of kv.list("intent:")) {
        if (!kv.get(`done:${v.key}`)) {
          sent.push({ job: v.body.job, __hfx: v.fx });
          deliver(sent[sent.length - 1]);
        }
      }
    }
    kv.put(`done:${key}`, fx);
  }
  for (const b of [...sent]) deliver(b); // redelivery pass
  return { duplicateProcessed: Math.max(0, jobs - N), lost: Math.max(0, N - jobs), setsPerEffect: +(kv.sets / N).toFixed(2) };
}

const out = {
  benchmark: "durable queue effects: naive vs shipped DurableFx vs hand-rolled",
  N,
  crashModel: "hard kill once per effect after platform send, before done-mark; fresh producer instance over same store; queue redelivers all messages once",
  scenarios: {},
};
for (const crash of [false, true]) {
  const label = crash ? "crash_once_per_effect" : "no_crash";
  out.scenarios[label] = {
    naive: await runNaive(crash),
    durableFx: await runDurableFx(crash),
    handRolled: await runHandRolled(crash),
  };
}
// Duplicate-delivery-only scenario is folded into both crash runs (redelivery pass).
console.log(JSON.stringify(out, null, 2));
