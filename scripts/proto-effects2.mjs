#!/usr/bin/env node
// Prototype: compiler-generated DURABLE EFFECTS for Still queue sends.
//
// Question: generalize the shipped durable-WEBHOOK pattern
// (src/runtime/do-base.ts: journal seq + blob cursor + replayPendingWebhooks
// on ctor/event/alarm) to queue producer sends, and add automatic dedupe
// in generated queue CONSUMER actors, so handler *processing* is
// effectively-once within a bounded seen-window — at what row cost, and
// how much hand-written code does it save?
//
// Proposed design being measured (mirrored faithfully below):
//  Producer (inside `bindings.queue(name).send/sendBatch`, transparent —
//  no new language syntax; Still has no `send` action today, producers
//  already call this.bindings.queue("JOBS").send(...) from hooks):
//    1. load the single pass-through intent row `fxintent:main`
//       {v, inc, nextSeq, pending[], done[{fx,logicalKey}]} (1 get/wake,
//       cached; single writer = the DO's SerialChain),
//    2. allocate seq + append pending entry {fx, body, logicalKey} and
//       put the row — allocation AND intent record are the SAME durable
//       write (non-blob prefix => immediate put, survives hard kill),
//       fx = "sfx1.<actor>.<instance>.<incarnation>.<seq>",
//    3. transport.send(envelope) with fx embedded as `__stillFx`,
//    4. remove pending + append done-window entry, put the row again.
//  => exactly 2 sets/effect steady-state. Replay on wake (ctor/event/
//  alarm, chained like webhook replay) re-sends pending[] entries with
//  the same fx: cost O(pending), not O(history).
//  Consumer (generated Worker queue() -> new handleStillEventFx on the
//  DO): check fx against blob-persisted FIFO seen-set `meta:fxSeen`
//  (bounded, default proposed 1024; sim uses 128 / 8 for eviction test);
//  if seen, ack without running the handler. Otherwise run the handler
//  (state writes buffered in BlobKvStore), append fx to the seen-set in
//  the SAME blob epoch, flush once, then ack. Handler state + seen-mark
//  commit atomically in the one blob row, so a crash before flush loses
//  both and redelivery reprocesses cleanly; a crash after flush is
//  deduped. Marginal consumer cost: 0 extra rows when the handler
//  already writes state (the flush was already paid), else 1.
//
// Method: REAL Engine + BlobKvStore + MemoryStore from dist/. Producer
// logic runs inside Engine customAction hooks; every wake is a fresh
// Engine+BlobKvStore over the same counting sink (= hard kill + restart;
// unflushed blob buffer is lost exactly as in production). The fake KV
// sink structuredClones values to simulate DO storage serialization
// (no reference-aliasing across the crash boundary). CrashInjector
// fires once per effect at the stated boundary. The fake queue is an
// array the transport appends to; "redelivery" = delivering the same
// envelope again after ack (ack lost) — Cloudflare Queues is
// at-least-once, so duplicates are normal input, not edge cases.
//
// Honesty boundaries (also in docs/PROTO-EFFECTS2.md):
//  - "Processed" = handler commits to consumer state. handlerAttempts
//    (incl. crashed pre-flush attempts) is reported separately: a
//    handler that performs a NON-idempotent external effect mid-handler
//    can still duplicate that external effect on pre-flush redelivery.
//  - Producer replay safety for a *re-invoked* send of the same logical
//    work needs a caller-stable logicalKey (done-window check in the
//    intent row); slice-generated sends can use slice hash+index.
//  - After the seen-window slides, a redelivery is processed again:
//    documented at-least-once fallback, tested explicitly below.
//
// Output: one JSON object; assertions throw (non-zero exit) on failure.

import { Engine, MemoryStore } from "../dist/src/runtime/engine.js";
import { BlobKvStore } from "../dist/src/runtime/blobstore.js";

const N = 48; // logical effects per scenario (>= 32 required)
const WINDOW = 128; // sim consumer seen-window (proposed shipping default: 1024)
const DONE_CAP = 1024; // producer intent-row done-logicalKey window

const clone = (v) => (v === undefined ? v : structuredClone(v));
const round2 = (x) => Math.round(x * 100) / 100;
const round3 = (x) => Math.round(x * 1000) / 1000;
function assert(cond, msg) { if (!cond) throw new Error(`assertion failed: ${msg}`); }
function linesOf(fn) { return fn.toString().split("\n").filter((l) => l.trim().length > 0).length; }

class CrashError extends Error {}
class CrashInjector {
  constructor(plan) { this.plan = plan; this.fired = new Set(); }
  maybe(point, key) {
    if (this.plan.get(key) !== point) return;
    const id = `${point}:${key}`;
    if (this.fired.has(id)) return;
    this.fired.add(id);
    throw new CrashError(`crash ${point} ${key}`);
  }
}

// Counting store over the real MemoryStore, cloning like DO serialization.
class CountingStore {
  constructor(inner = new MemoryStore()) { this.inner = inner; this.ops = { get: 0, set: 0, delete: 0, list: 0 }; }
  get(k) { this.ops.get++; return clone(this.inner.get(k)); }
  set(k, v) { this.ops.set++; this.inner.set(k, clone(v)); }
  delete(k) { this.ops.delete++; this.inner.delete(k); }
  list(p, o) { this.ops.list++; return this.inner.list(p, o).map(([k, v]) => [k, clone(v)]); }
  snap() { return { ...this.ops }; }
  delta(s) {
    return {
      get: this.ops.get - s.get, set: this.ops.set - s.set,
      delete: this.ops.delete - s.delete, list: this.ops.list - s.list,
    };
  }
}
function makeKv(counting) {
  return {
    get: (k) => counting.get(k),
    put: (k, v) => counting.set(k, v),
    delete: (k) => counting.delete(k),
    list: (o) => counting.list(o.prefix, { limit: o.limit, startAfter: o.startAfter }),
  };
}

const fxOf = (i) => `sfx1.Worker.prod1.inc1.${i}`;
function fxEnvelope(body, fx) {
  if (body && typeof body === "object" && !Array.isArray(body)) return { ...body, __stillFx: fx };
  return { body, __stillFx: fx };
}
function envId(env) { return env.__stillFx ?? env.__fx ?? `job:${env.job}`; }
function crashPlanFor(point, keyOf) {
  const m = new Map();
  for (let i = 0; i < N; i++) m.set(keyOf(i), point);
  return m;
}

// ---------------------------------------------------------------------------
// DurableFx: the proposed shipped runtime core (src/runtime/effects.ts
// mirror). Producer journal + replay-on-wake. Counted for lines below.
// ---------------------------------------------------------------------------
const FX_INTENT_KEY = "fxintent:main"; // pass-through prefix: NOT a blob key
class DurableFx {
  constructor(store, ident) {
    this.store = store;
    this.ident = ident; // {actor, instance, inc}
    this.row = null;
  }
  load() {
    if (!this.row) {
      this.row = this.store.get(FX_INTENT_KEY) ?? {
        v: 1, inc: this.ident.inc, nextSeq: 0, pending: [], done: [],
      };
    }
    return this.row;
  }
  markDone(row, fx, logicalKey) {
    row.pending = row.pending.filter((p) => p.fx !== fx);
    if (logicalKey !== undefined) {
      row.done.push({ fx, logicalKey });
      while (row.done.length > DONE_CAP) row.done.shift();
    }
    this.store.set(FX_INTENT_KEY, row);
  }
  async send({ body, logicalKey }, transport, hooks = {}) {
    const row = this.load();
    if (logicalKey !== undefined) {
      const doneHit = row.done.find((d) => d.logicalKey === logicalKey);
      if (doneHit) return doneHit.fx;
      const pend = row.pending.find((p) => p.logicalKey === logicalKey);
      if (pend) {
        await transport.send(fxEnvelope(pend.body, pend.fx));
        hooks.afterSend?.(pend.fx, pend);
        this.markDone(row, pend.fx, logicalKey);
        return pend.fx;
      }
    }
    const seq = row.nextSeq++;
    const fx = `sfx1.${this.ident.actor}.${this.ident.instance}.${row.inc}.${seq}`;
    const entry = { fx, seq, body: clone(body), logicalKey };
    row.pending.push(entry);
    this.store.set(FX_INTENT_KEY, row); // SET 1: allocate + record intent, durable BEFORE send
    hooks.afterIntent?.(fx, entry);
    await transport.send(fxEnvelope(body, fx));
    hooks.afterSend?.(fx, entry); // CRASH WINDOW: sent, done-mark not yet written
    this.markDone(row, fx, logicalKey); // SET 2
    return fx;
  }
  async replayPending(transport, hooks = {}) {
    const row = this.load();
    let replayed = 0;
    for (const p of [...row.pending]) {
      await transport.send(fxEnvelope(p.body, p.fx));
      replayed++;
      hooks.afterSend?.(p.fx, p);
      this.markDone(row, p.fx, p.logicalKey);
    }
    return replayed;
  }
  pendingCount() { return this.load().pending.length; }
}

const unlimited = { cpuMs: 0, writesPerDay: -1, requestsPerDay: -1, neuronsPerDay: -1 };
const PROD_CFG = {
  name: "Producer", budget: unlimited, states: [],
  handlers: [{ trigger: "produce", actions: [{ type: "run", name: "emit" }] }],
  expectations: [],
};
const CONS_CFG = {
  name: "Worker", budget: unlimited,
  states: [{ name: "jobs", type: "Number", initial: 0 }],
  handlers: [{ trigger: "queue", actions: [{ type: "run", name: "process" }] }],
  expectations: [],
};

// Producer actor: real Engine per wake; replay-on-wake before new work
// (mirrors do-base ctor replayPendingWebhooks, but chained before events).
class DurableProducer {
  constructor(sink, transport, hooks, useLogicalKey = true) {
    this.blob = new BlobKvStore(makeKv(sink));
    this.transport = transport;
    this.hooks = hooks;
    this.fx = new DurableFx(this.blob, { actor: "Worker", instance: "prod1", inc: "inc1" });
    this.engine = new Engine(PROD_CFG, this.blob, {
      customAction: (_name, payload) => {
        const i = Number(payload);
        // Keyed path: stable caller logical identity (load-bearing when
        // producer logic re-invokes send after a crash). Unkeyed path
        // (transparent default) only protects the in-call crash window.
        return this.fx.send({ body: { job: i }, logicalKey: useLogicalKey ? `job:${i}` : undefined }, this.transport, this.hooks);
      },
    });
    this.engine.init();
  }
  async wake(jobIndex) {
    const replayed = await this.fx.replayPending(this.transport, this.hooks);
    this.lastReplayed = replayed;
    if (jobIndex === null) { this.blob.flush(); return replayed; }
    this.engine.handleEvent("produce", String(jobIndex));
    await this.engine.drainHooks(); // async hook errors (crash window) surface here
    this.blob.flush();
    return replayed;
  }
}

// Naive producer = current Still: bindings.queue().send(raw) + cursor
// state write (blob-buffered, flushed at end of wake by the adapter).
class NaiveProducer {
  constructor(sink, transport, hooks) {
    this.blob = new BlobKvStore(makeKv(sink));
    this.transport = transport;
    this.hooks = hooks;
    this.engine = new Engine(
      { ...PROD_CFG, states: [{ name: "cursor", type: "Number", initial: 0 }] },
      this.blob,
      {
        customAction: (_name, payload) => {
          const i = Number(payload);
          this.transport.send({ job: i }); // no fx, no journal
          this.hooks.afterSend?.(`job:${i}`);
          this.engine.setField("cursor", i + 1);
        },
      },
    );
    this.engine.init();
  }
  wakeOnce() {
    const cursor = Number(this.engine.getState().cursor ?? 0);
    if (cursor >= N) return cursor;
    this.engine.handleEvent("produce", String(cursor));
    this.blob.flush();
    return Number(this.engine.getState().cursor ?? 0);
  }
}

// Consumer actor: real Engine per instance lifetime; fresh instance over
// the same sink = restart. Dedupe wrapper mirrors proposed
// handleStillEventFx in do-base (check seen -> handler -> insert seen in
// same blob epoch -> flush -> ack).
class EngineConsumer {
  constructor(sink, { dedupe = true, window = WINDOW, crashFx = null, stats }) {
    this.blob = new BlobKvStore(makeKv(sink));
    this.dedupe = dedupe;
    this.window = window;
    this.crashFx = crashFx;
    this.stats = stats;
    this.inflightFx = null;
    this.engine = new Engine(CONS_CFG, this.blob, {
      customAction: (_name, payload) => {
        const p = JSON.parse(payload);
        this.stats.attempts.push(`job:${p.job}`);
        this.engine.setField("jobs", Number(this.engine.getState().jobs ?? 0) + 1);
      },
    });
    this.engine.init();
  }
  jobsNow() { return Number(this.engine.getState().jobs ?? 0); }
  async deliver(env) {
    const fx = env.__stillFx ?? null;
    const payload = { ...env };
    delete payload.__stillFx; // generated Worker strips fx before payload stringify
    this.inflightFx = fx;
    const seen = this.dedupe && fx ? (this.blob.get("meta:fxSeen") ?? { ids: [] }) : null;
    if (seen && seen.ids.includes(fx)) return { ok: true, deduped: true };
    const res = this.engine.handleEvent("queue", JSON.stringify(payload));
    if (!res.ok) return res;
    await this.engine.drainHooks();
    if (seen) {
      seen.ids.push(fx);
      while (seen.ids.length > this.window) seen.ids.shift();
      this.blob.set("meta:fxSeen", seen); // same blob epoch as handler state writes
    }
    if (fx !== null && this.crashFx === fx) { this.crashFx = null; throw new CrashError(`consumer crash before flush ${fx}`); }
    this.blob.flush(); // atomic commit: handler state + seen-mark in ONE blob row
    this.stats.committed.push(`job:${payload.job}`);
    return { ok: true };
  }
}

// ---------------------------------------------------------------------------
// Hand-written equivalent (what an app author writes today, per app):
// per-effect keys + separate seq counter + scan replay; consumer single
// state row {jobs, seen[]}. No Engine (hand code talks to storage
// directly) — counted for lines below. Wake/alarm wiring lines a real
// app also needs (ctor replay call, alarm arming) are NOT counted here,
// which understates the hand-written total (conservative).
// ---------------------------------------------------------------------------
class HandFx {
  constructor(store, transport, hooks) { this.store = store; this.transport = transport; this.hooks = hooks || {}; }
  async replayPending() {
    for (const [key, rec] of this.store.list("hfx:")) {
      if (!rec || rec.status !== "pending") continue;
      await this.transport.send({ ...rec.body, __fx: rec.fx });
      this.hooks.afterSend?.(rec.fx);
      this.store.set(key, { ...rec, status: "done" });
    }
  }
  async sendJob(job) {
    await this.replayPending();
    const existing = this.store.list("hfx:").map(([, r]) => r).find((r) => r.body.job === job);
    if (existing) return existing.fx;
    const seq = Number(this.store.get("hfxseq") ?? 0);
    this.store.set("hfxseq", seq + 1);
    const fx = `hw1.${seq}`;
    const rec = { fx, seq, body: { job }, status: "pending" };
    this.store.set(`hfx:${fx}`, rec);
    this.hooks.afterIntent?.(fx, rec);
    await this.transport.send({ ...rec.body, __fx: fx });
    this.hooks.afterSend?.(fx);
    this.store.set(`hfx:${fx}`, { ...rec, status: "done" });
    return fx;
  }
}
class HandConsumer {
  constructor(store, stats) { this.store = store; this.stats = stats; }
  deliver(env) {
    this.stats.deliveries++;
    const fx = env.__fx ?? null;
    const st = this.store.get("hwstate") ?? { jobs: 0, seen: [] };
    if (fx && st.seen.includes(fx)) { this.stats.dedupedDeliveries++; return { ok: true, deduped: true }; }
    this.stats.attempts.push(`job:${env.job}`);
    st.jobs++;
    if (fx) {
      st.seen.push(fx);
      while (st.seen.length > WINDOW) st.seen.shift();
    }
    this.store.set("hwstate", st);
    this.stats.committed.push(`job:${env.job}`);
    return { ok: true };
  }
}

function buildMetrics({ queue, stats, pDelta, cDelta, extra }) {
  const distinctEn = new Set(queue.map(envId)).size;
  const distinctCommitted = new Set(stats.committed).size;
  const attemptsByJob = new Map();
  for (const a of stats.attempts) attemptsByJob.set(a, (attemptsByJob.get(a) ?? 0) + 1);
  return {
    logicalEffects: N,
    rawProducerSends: queue.length,
    redundantProducerSends: queue.length - distinctEn,
    queueDeliveries: stats.deliveries,
    handlerAttempts: stats.attempts.length,
    handlerAttemptsMaxPerLogical: attemptsByJob.size ? Math.max(...attemptsByJob.values()) : 0,
    processedCommittedTotal: stats.committed.length,
    processedDistinct: distinctCommitted,
    duplicateProcessed: stats.committed.length - distinctCommitted,
    lostEffects: N - distinctCommitted,
    dedupedDeliveries: stats.dedupedDeliveries,
    producerSets: pDelta.set,
    producerSetsPerEffect: round2(pDelta.set / N),
    producerGets: pDelta.get,
    producerLists: pDelta.list,
    consumerSets: cDelta.set,
    consumerGets: cDelta.get,
    consumerLists: cDelta.list,
    consumerSetsPerDelivery: stats.deliveries ? round3(cDelta.set / stats.deliveries) : 0,
    consumerSetsPerProcessed: stats.committed.length ? round3(cDelta.set / stats.committed.length) : 0,
    ...extra,
  };
}

async function runDurable(o = {}) {
  const pSink = new CountingStore();
  const cSink = new CountingStore();
  const queue = [];
  const transport = { send(env) { queue.push(clone(env)); } };
  // Crash plan keyed by LOGICAL job (once per logical effect at the point),
  // not by fx: an unkeyed re-invocation allocates a fresh fx for the same
  // job and must not re-arm the injector.
  const injector = new CrashInjector(o.crashPoint ? crashPlanFor(o.crashPoint, (i) => `job:${i}`) : new Map());
  const hooks = {
    afterIntent: (_fx, entry) => injector.maybe("afterIntent", `job:${entry.body.job}`),
    afterSend: (_fx, entry) => injector.maybe("afterSend", `job:${entry.body.job}`),
  };
  let producerWakes = 0;
  const makeProducer = () => { producerWakes++; return new DurableProducer(pSink, transport, hooks, !o.unkeyed); };
  const pSnap = pSink.snap();
  let pureWakeReplayed = 0, wakeReplayTotal = 0;
  if (o.pureReplayWake) {
    // One crashed wake leaves job0 pending; a pure wake (init/alarm only,
    // NO work event) must drain it. Remaining jobs then run clean.
    // (In the per-send flow pending-at-wake is normally the single
    // in-flight effect, because each send is awaited before the next.)
    try { await makeProducer().wake(0); } catch (e) { if (!(e instanceof CrashError)) throw e; }
    pureWakeReplayed = await makeProducer().wake(null);
    wakeReplayTotal = pureWakeReplayed;
    for (let i = 1; i < N; i++) {
      for (let attempt = 0; attempt < 20; attempt++) {
        try { await makeProducer().wake(i); break; }
        catch (e) { if (!(e instanceof CrashError)) throw e; if (attempt === 19) throw new Error("producer did not converge"); }
      }
    }
  } else {
    for (let i = 0; i < N; i++) {
      for (let attempt = 0; attempt < 20; attempt++) {
        try { wakeReplayTotal += await makeProducer().wake(i); break; }
        catch (e) { if (!(e instanceof CrashError)) throw e; if (attempt === 19) throw new Error("producer did not converge"); }
      }
    }
  }
  const pDelta = pSink.delta(pSnap);

  const stats = { attempts: [], committed: [], dedupedDeliveries: 0, deliveries: 0 };
  let consumerRestarts = 0;
  const window = o.window ?? WINDOW;
  const makeConsumer = (crashFx) => new EngineConsumer(cSink, { dedupe: true, window, crashFx, stats });
  let consumer = makeConsumer(o.consumerCrashFx ?? null);
  const cSnap = cSink.snap();
  async function deliverWithRecovery(env) {
    for (let tries = 0; tries < 3; tries++) {
      stats.deliveries++;
      try {
        const r = await consumer.deliver(env);
        if (r.deduped) stats.dedupedDeliveries++;
        return r;
      } catch (e) {
        if (!(e instanceof CrashError)) throw e;
        consumerRestarts++;
        consumer = makeConsumer(null); // hard kill: fresh Engine+Blob over same sink, buffer lost
      }
    }
    throw new Error("consumer did not converge");
  }
  const inbox = [...queue];
  if (o.restartRedeliverFirstHalf) {
    const half = Math.ceil(inbox.length / 2);
    for (const env of inbox.slice(0, half)) await deliverWithRecovery(env);
    consumerRestarts++; consumer = makeConsumer(null);
    for (const env of inbox.slice(0, half)) await deliverWithRecovery(env);
    for (const env of inbox.slice(half)) await deliverWithRecovery(env);
  } else if (o.duplicateEach) {
    for (const env of inbox) { await deliverWithRecovery(env); await deliverWithRecovery(env); }
  } else {
    for (const env of inbox) await deliverWithRecovery(env);
  }
  if (o.evictionProbe) {
    await deliverWithRecovery(inbox[0]); // evicted fx0: processed again (documented fallback)
    await deliverWithRecovery(inbox[N - 1]); // freshest fx: still in window, deduped
  }
  const cDelta = cSink.delta(cSnap);
  return buildMetrics({
    queue, stats, pDelta, cDelta,
    extra: {
      model: "durable-proposed",
      transport: o.transportKind ?? "queue",
      crashPoint: o.crashPoint ?? "none",
      producerWakes, consumerRestarts, wakeReplayTotal, pureWakeReplayed,
      consumerJobsNow: consumer.jobsNow(),
      injectorFired: injector.fired.size,
    },
  });
}

async function runNaive(o = {}) {
  const pSink = new CountingStore();
  const cSink = new CountingStore();
  const queue = [];
  const transport = { send(env) { queue.push(clone(env)); } };
  const injector = new CrashInjector(o.crash ? crashPlanFor("afterSend", (i) => `job:${i}`) : new Map());
  const hooks = { afterSend: (k) => injector.maybe("afterSend", k) };
  let producerWakes = 0;
  const pSnap = pSink.snap();
  for (let iter = 0; iter < 10000; iter++) {
    producerWakes++;
    const prod = new NaiveProducer(pSink, transport, hooks);
    let cursor;
    try { cursor = prod.wakeOnce(); } catch (e) { if (!(e instanceof CrashError)) throw e; continue; }
    if (cursor >= N) break;
  }
  const pDelta = pSink.delta(pSnap);
  const stats = { attempts: [], committed: [], dedupedDeliveries: 0, deliveries: 0 };
  const consumer = new EngineConsumer(cSink, { dedupe: false, stats });
  const cSnap = cSink.snap();
  for (const env of [...queue]) {
    stats.deliveries++;
    await consumer.deliver(env);
    if (o.duplicateEach) { stats.deliveries++; await consumer.deliver(env); }
  }
  const cDelta = cSink.delta(cSnap);
  return buildMetrics({
    queue, stats, pDelta, cDelta,
    extra: { model: "naive-current-still", crash: !!o.crash, duplicateEach: !!o.duplicateEach, producerWakes, consumerJobsNow: consumer.jobsNow() },
  });
}

async function runHand(o = {}) {
  const pStore = new CountingStore();
  const cStore = new CountingStore();
  const queue = [];
  const transport = { send(env) { queue.push(clone(env)); } };
  const injector = new CrashInjector(o.crash ? crashPlanFor("afterSend", (i) => `hw1.${i}`) : new Map());
  const hooks = { afterSend: (fx) => injector.maybe("afterSend", fx) };
  const pSnap = pStore.snap();
  for (let i = 0; i < N; i++) {
    for (let attempt = 0; attempt < 20; attempt++) {
      try { await new HandFx(pStore, transport, hooks).sendJob(i); break; }
      catch (e) { if (!(e instanceof CrashError)) throw e; if (attempt === 19) throw new Error("hand producer did not converge"); }
    }
  }
  const pDelta = pStore.delta(pSnap);
  const stats = { attempts: [], committed: [], dedupedDeliveries: 0, deliveries: 0 };
  const consumer = new HandConsumer(cStore, stats);
  const cSnap = cStore.snap();
  for (const env of [...queue]) {
    consumer.deliver(env);
    if (o.duplicateEach) consumer.deliver(env);
  }
  const cDelta = cStore.delta(cSnap);
  return buildMetrics({
    queue, stats, pDelta, cDelta,
    extra: { model: "hand-written-equivalent", crash: !!o.crash, duplicateEach: !!o.duplicateEach },
  });
}

const durableNoCrash = await runDurable();
const durableCrashAfterSend = await runDurable({ crashPoint: "afterSend" });
const durableCrashAfterIntent = await runDurable({ crashPoint: "afterIntent" });
const durablePureWake = await runDurable({ crashPoint: "afterSend", pureReplayWake: true });
const durableDuplicate = await runDurable({ duplicateEach: true });
const durableConsumerRestart = await runDurable({ restartRedeliverFirstHalf: true });
const durableConsumerCrash = await runDurable({ consumerCrashFx: fxOf(7) });
const durableEviction = await runDurable({ window: 8, evictionProbe: true });
const serviceDuplicate = await runDurable({ duplicateEach: true, transportKind: "service-binding" });
const naiveNoCrash = await runNaive();
const naiveCrash = await runNaive({ crash: true });
const naiveDuplicate = await runNaive({ duplicateEach: true });
const handCrashDuplicate = await runHand({ crash: true, duplicateEach: true });
const durableUnkeyedReinvoke = await runDurable({ crashPoint: "afterSend", unkeyed: true });

const handAppLines = linesOf(HandFx) + linesOf(HandConsumer);
const durableCoreLines = linesOf(DurableFx);
const consumerWrapperLines = linesOf(EngineConsumer.prototype.deliver);

// --- Assertions: win-bar gates for the durable model (within window) ---
for (const [name, s] of Object.entries({
  durableNoCrash, durableCrashAfterSend, durableCrashAfterIntent, durablePureWake,
  durableDuplicate, durableConsumerRestart, durableConsumerCrash, serviceDuplicate,
})) {
  assert(s.duplicateProcessed === 0, `${name}: duplicateProcessed==0 (got ${s.duplicateProcessed})`);
  assert(s.lostEffects === 0, `${name}: lost==0 (got ${s.lostEffects})`);
  assert(s.producerSetsPerEffect <= 2.5, `${name}: producerSetsPerEffect<=2.5 (got ${s.producerSetsPerEffect})`);
  assert(s.consumerSetsPerDelivery <= 1, `${name}: consumerSetsPerDelivery<=1 (got ${s.consumerSetsPerDelivery})`);
}
assert(durableCrashAfterSend.injectorFired === N, "crash-after-send fired once per effect");
assert(durableCrashAfterIntent.injectorFired === N, "crash-after-intent fired once per effect");
assert(durableCrashAfterSend.rawProducerSends === 2 * N, "crash-after-send: replay resends every effect once (absorbed by fx dedupe)");
assert(durablePureWake.pureWakeReplayed === 1, "pure wake (no work event) replayed the pending intent");
assert(durableCrashAfterSend.wakeReplayTotal === N, "interleaved crash scenario: replay-on-wake drained one pending per retry wake, N total");
assert(durableDuplicate.dedupedDeliveries === N, "duplicate delivery: every second copy deduped");
assert(durableConsumerCrash.handlerAttempts === N + 1 && durableConsumerCrash.processedDistinct === N,
  "consumer pre-flush crash: attempts=N+1 but committed-distinct=N (blob atomicity)");
assert(durableEviction.duplicateProcessed === 1 && durableEviction.lostEffects === 0,
  "window eviction: evicted fx0 redelivery reprocesses exactly once (documented fallback)");
assert(naiveCrash.duplicateProcessed === N && naiveCrash.lostEffects === 0, "naive crash: every effect processed twice");
assert(naiveDuplicate.duplicateProcessed === N, "naive duplicate delivery: every effect processed twice");
assert(naiveNoCrash.duplicateProcessed === 0 && naiveNoCrash.lostEffects === 0, "naive no-crash control is clean");
assert(handCrashDuplicate.duplicateProcessed === 0 && handCrashDuplicate.lostEffects === 0, "hand-written equivalent is also correct (capability parity)");
assert(handCrashDuplicate.producerSetsPerEffect > durableCrashAfterSend.producerSetsPerEffect,
  `hand-written producer rows/effect (${handCrashDuplicate.producerSetsPerEffect}) > durable (${durableCrashAfterSend.producerSetsPerEffect})`);
assert(handAppLines >= 40, `hand-written per-app logic is materially sized (got ${handAppLines} lines)`);
assert(durableUnkeyedReinvoke.duplicateProcessed === N && durableUnkeyedReinvoke.lostEffects === 0,
  "unkeyed re-invocation after replay allocates a NEW fx: duplicate processed (logicalKey is load-bearing for re-execution safety)");

console.log(JSON.stringify({
  prototype: "proto-effects2",
  question: "generalize webhook journal+cursor replay into compiler-generated durable queue effects + automatic consumer dedupe; effectively-once processing within window?",
  N, simWindow: WINDOW, proposedShippingWindow: 1024,
  crashModel: "hard kill once per effect at stated boundary; fresh Engine+BlobKvStore per wake over same sink (blob buffer lost); fake KV clones values (DO serialization); queue redelivery = same envelope delivered again",
  scenarios: {
    durable_no_crash: durableNoCrash,
    durable_crash_after_send_before_done: durableCrashAfterSend,
    durable_crash_after_intent_before_send: durableCrashAfterIntent,
    durable_producer_restart_pure_replay_wake: durablePureWake,
    durable_duplicate_delivery: durableDuplicate,
    durable_consumer_restart_seen_persists: durableConsumerRestart,
    durable_consumer_crash_before_flush: durableConsumerCrash,
    durable_window_eviction_fallback: durableEviction,
    service_transport_duplicate_delivery: serviceDuplicate,
    naive_no_crash: naiveNoCrash,
    naive_crash_after_send: naiveCrash,
    naive_duplicate_delivery: naiveDuplicate,
    hand_written_crash_and_duplicate: handCrashDuplicate,
    durable_unkeyed_reinvoke_after_crash: durableUnkeyedReinvoke,
  },
  handWrittenComparison: {
    handAppLinesCounted: handAppLines,
    handCountsWhat: "HandFx + HandConsumer class bodies in this script (executed code, non-blank lines). Excludes ctor/alarm wake wiring a real app needs, so it understates hand-written total.",
    durableCoreLinesCounted: durableCoreLines,
    durableCoreCountsWhat: "DurableFx class body in this script (producer journal+replay core that would ship once in src/runtime/effects.ts).",
    consumerWrapperLinesCounted: consumerWrapperLines,
    consumerWrapperCountsWhat: "EngineConsumer.deliver method (sim mirror of proposed do-base handleStillEventFx glue, shipped once).",
    generatedUserAppNewLines: 0,
    generatedUserAppNote: "Existing this.bindings.queue(name).send(...) calls and on queue(...) handlers unchanged; transparency is the win. One-time shipped runtime lines are the same order as one app's hand-written lines (algorithm is identical) — amortization across every app/actor is the saving, not a smaller algorithm.",
    note: "Hand-written model uses per-effect keys + separate seq counter + scan replay (the straightforward transcription). A hand author CAN optimize to the single-row trick in the doc; Still's claim is default correctness + amortization, not impossibility.",
  },
  verdictInputs: {
    durableCrashDup0Lost0: durableCrashAfterSend.duplicateProcessed === 0 && durableCrashAfterSend.lostEffects === 0,
    durableProducerSetsPerEffectSteady: durableNoCrash.producerSetsPerEffect,
    durableProducerSetsPerEffectCrashEveryEffect: durableCrashAfterSend.producerSetsPerEffect,
    consumerSetsPerDeliveryMaxDurable: Math.max(...Object.values({ durableNoCrash, durableCrashAfterSend, durableCrashAfterIntent, durablePureWake, durableDuplicate, durableConsumerRestart, durableConsumerCrash }).map((s) => s.consumerSetsPerDelivery)),
    handProducerSetsPerEffect: handCrashDuplicate.producerSetsPerEffect,
    naiveCrashDuplicateProcessed: naiveCrash.duplicateProcessed,
    winBarMet: [durableCrashAfterSend, durableCrashAfterIntent, durablePureWake, durableDuplicate, durableConsumerRestart, durableConsumerCrash]
      .every((s) => s.duplicateProcessed === 0 && s.lostEffects === 0 && s.producerSetsPerEffect <= 2.5 && s.consumerSetsPerDelivery <= 1)
      && handAppLines >= 40,
  },
}, null, 2));
