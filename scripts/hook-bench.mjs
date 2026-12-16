#!/usr/bin/env node
/**
 * Async-hook characterization bench for the drainHooks change
 * (engine.ts callCustom/pendingHooks/drainHooks, do-base.ts awaiting drain
 * before flush/response).
 *
 * Run `npm run build` first (imports dist/, like slice-bench.mjs).
 * Prints JSON only. Timings are local Node: Engine driven directly with a
 * fake clock for engine semantics + REAL timers/promises for hook latency.
 * Serialized-DO sections emulate the adapter contract in do-base.ts
 * handleStillEvent/alarm: handleEvent() then await drainHooks() then
 * flush/response, one unit of work at a time.
 */
import { parse } from "../dist/src/parser.js";
import { toActorConfig } from "../dist/src/compiler.js";
import { Engine, MemoryStore } from "../dist/src/runtime/engine.js";
import { BlobKvStore } from "../dist/src/runtime/blobstore.js";
import { createSliceImpl } from "../dist/src/runtime/slice.js";

const T0 = Date.UTC(2026, 0, 1);
const r3 = (x) => +x.toFixed(3);
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const cfgOf = (src) => toActorConfig(parse(src).actors[0]);

function stats(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const sum = xs.reduce((a, b) => a + b, 0);
  return {
    n: xs.length,
    meanMs: r3(sum / xs.length),
    medianMs: r3(s[Math.floor(s.length / 2)]),
    p90Ms: r3(s[Math.min(s.length - 1, Math.floor(s.length * 0.9))]),
    minMs: r3(s[0]),
    maxMs: r3(s[s.length - 1]),
  };
}

const out = {
  env: { node: process.version, platform: process.platform, arch: process.arch },
  methodology:
    "Engine direct (dist), fake clock for engine now() unless noted, real setTimeout/promises for hooks. " +
    "syncMs = handleEvent() return time (hooks launched, not awaited); totalMs = handleEvent()+drainHooks(). " +
    "HOL sections process a pre-submitted queue strictly serially, mirroring do-base handleStillEvent (await drain before flush/response).",
  runAction: {},
  multiHookDrain: {},
  slice: {},
  headOfLine: {},
  correctness: {},
  coldWake: {},
};

// ---------------------------------------------------------------------------
// 1. `run` action: no hook vs sync hook vs async hook (awaited via drainHooks)
// ---------------------------------------------------------------------------
const RUN_SRC = `actor A { state n: Number = 0; on ping -> run h; }`;
async function timedRunEvents(customAction, events) {
  const engine = new Engine(cfgOf(RUN_SRC), new MemoryStore(), { now: () => T0, customAction });
  engine.init();
  const syncMs = [];
  const totalMs = [];
  for (let i = 0; i < events; i++) {
    const t0 = performance.now();
    engine.handleEvent("ping");
    const tSync = performance.now();
    await engine.drainHooks();
    syncMs.push(tSync - t0);
    totalMs.push(performance.now() - t0);
  }
  return { syncMs: stats(syncMs), totalMs: stats(totalMs) };
}
{
  let hits = 0;
  const scenarios = {};
  scenarios.noHook = await timedRunEvents(undefined, 2000);
  scenarios.syncHook = await timedRunEvents(() => { hits++; }, 2000);
  scenarios.syncHook.hits = hits; hits = 0;
  scenarios.asyncImmediate = await timedRunEvents(async () => { await Promise.resolve(); hits++; }, 400);
  scenarios.asyncImmediate.hits = hits; hits = 0;
  for (const delay of [1, 5, 25]) {
    scenarios[`asyncSleep${delay}ms`] = await timedRunEvents(async () => { await sleep(delay); hits++; }, delay === 1 ? 60 : 36);
    scenarios[`asyncSleep${delay}ms`].hits = hits; hits = 0;
  }
  const base = scenarios.noHook.totalMs.medianMs;
  for (const [k, v] of Object.entries(scenarios)) v.addedMedianVsNoHookMs = r3(v.totalMs.medianMs - base);
  out.runAction = { eventsPerScenario: { noHook: 2000, syncHook: 2000, asyncImmediate: 400, asyncSleep1ms: 60, asyncSleep5ms: 36, asyncSleep25ms: 36 }, scenarios };
}

// ---------------------------------------------------------------------------
// 2. Multiple `run` hooks in one event: drainHooks waits in parallel (allSettled)
// ---------------------------------------------------------------------------
{
  const src = `actor A { state n: Number = 0; on ping -> run a; run b; run c; }`;
  let inFlight = 0, maxInFlight = 0, done = 0;
  const engine = new Engine(cfgOf(src), new MemoryStore(), {
    now: () => T0,
    customAction: async () => { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); await sleep(20); inFlight--; done++; },
  });
  engine.init();
  const syncMs = [], totalMs = [];
  for (let i = 0; i < 15; i++) {
    const t0 = performance.now();
    engine.handleEvent("ping");
    const tSync = performance.now();
    await engine.drainHooks();
    syncMs.push(tSync - t0); totalMs.push(performance.now() - t0);
  }
  out.multiHookDrain = {
    hooksPerEvent: 3, delayEachMs: 20,
    serialIfAwaitedInLoopMs: 60,
    syncReturn: stats(syncMs), drainedTotal: stats(totalMs),
    maxInFlightObserved: maxInFlight, hooksCompleted: done,
    note: "drainHooks (engine.ts:325-331) splices all pending promises and Promise.allSettled waits for the MAX, not the sum; hooks are launched concurrently by callCustom during the sync action loop.",
  };
}

// ---------------------------------------------------------------------------
// 3. Slice items: sync vs async hooks, concurrency inside a chunk, rejection drop
// ---------------------------------------------------------------------------
class CountingStore extends MemoryStore {
  constructor() { super(); this.sets = 0; this.sliceSets = 0; }
  set(k, v) { this.sets++; if (k.startsWith("slice:")) this.sliceSets++; super.set(k, v); }
}
async function sliceScenario(hook, itemCount = 1000, chunkSize = 100) {
  let now = T0;
  const store = new CountingStore();
  const src = `actor Bulk { on email(e) -> slice ${chunkSize} run processLine; }`;
  let inFlight = 0, maxInFlight = 0, hits = 0, syncInline = 0;
  const wrapped = async (name, item) => {
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      const r = hook(item);
      if (!r || typeof r.then !== "function") syncInline++; // sync hook body fully ran inline
      await r; hits++;
    } finally { inFlight--; }
  };
  const engine = new Engine(cfgOf(src), store, { now: () => now, customAction: wrapped, sliceImplFactory: createSliceImpl });
  engine.init();
  store.sets = 0; store.sliceSets = 0;
  const payload = Array.from({ length: itemCount }, (_, i) => `line-${i}`).join("\n");
  const t0 = performance.now();
  engine.handleEvent("email", payload);
  const syncMs = performance.now() - t0;
  const hitsAtSyncReturn = hits;
  const syncInlineAtSyncReturn = syncInline; // sync-hook bodies completed inline before sync return
  const launchedBeforeDrain = inFlight; // wrapper promises not yet settled at sync return
  await engine.drainHooks();
  const firstChunkMs = performance.now() - t0;
  const firstChunkHits = hits;
  let invocations = 1;
  while (engine.nextAlarmAt !== null) {
    now = engine.nextAlarmAt;
    engine.alarm();
    await engine.drainHooks();
    invocations++;
    if (invocations > 10000) throw new Error("slice did not terminate");
  }
  return {
    itemCount, chunkSize, invocations, hits,
    firstChunk: { syncReturnMs: r3(syncMs), drainedMs: r3(firstChunkMs), userHookCompletionsAtSyncReturn: hitsAtSyncReturn, syncHookBodiesCompletedInline: syncInlineAtSyncReturn, launchedAndStillInFlightAtSyncReturn: launchedBeforeDrain, hitsAfterFirstDrain: firstChunkHits },
    totalJobWallMs: r3(performance.now() - t0),
    maxInFlightObserved: maxInFlight,
    sliceStoreSets: store.sliceSets, totalStoreSets: store.sets,
    slicesCompleted: engine.stats.slicesCompleted,
  };
}
{
  const scenarios = {};
  await sliceScenario(() => {}, 20, 5); // JIT warmup (unrecorded)
  scenarios.syncHook = await sliceScenario((item) => { void item; });
  scenarios.asyncImmediate = await sliceScenario(async () => { await Promise.resolve(); });
  scenarios.asyncSleep1ms = await sliceScenario(async () => { await sleep(1); });
  scenarios.asyncSleep5msPerItem = await sliceScenario(async () => { await sleep(5); }, 200, 100);

  // Rejection: one item throws. Index was already advanced+checkpointed synchronously.
  const store = new MemoryStore();
  let now = T0, successes = 0;
  const engine = new Engine(cfgOf(`actor Bulk { on email(e) -> slice 100 run processLine; }`), store, {
    now: () => now,
    sliceImplFactory: createSliceImpl,
    customAction: async (_n, item) => {
      await Promise.resolve();
      if (item === "line-42") throw new Error("item 42 boom");
      successes++;
    },
  });
  engine.init();
  const payload = Array.from({ length: 100 }, (_, i) => `line-${i}`).join("\n");
  engine.handleEvent("email", payload);
  const persistedBeforeDrain = { ...store.get("slice:email:processLine") };
  let drainError = null;
  try { await engine.drainHooks(); } catch (e) { drainError = e.message; }
  const persistedAfterDrain = { ...store.get("slice:email:processLine") };
  scenarios.rejectionDropsItem = {
    failedItem: "line-42", itemCount: 100,
    persistedIndexBeforeDrain: persistedBeforeDrain.index,
    persistedIndexAfterFailedDrain: persistedAfterDrain.index,
    persistedDone: persistedAfterDrain.done,
    successfulHookCompletions: successes,
    failedItemsMarkedProcessed: persistedAfterDrain.index - successes,
    slicesCompletedStat: engine.stats.slicesCompleted,
    drainError,
    note: "stepSlice checkpoints index synchronously (engine.ts:792-805) before any hook settles; a rejected item is nevertheless counted processed and the slice reports complete.",
  };
  out.slice = { scenarios, note: "Slice hooks launch synchronously in a loop (engine.ts:790-797): no per-item await, no concurrency cap. AIMD chunk growth applies across invocations." };
}

// ---------------------------------------------------------------------------
// 4. Head-of-line: serialized DO queue, one slow async hook blocks the rest
// ---------------------------------------------------------------------------
async function serializedQueue(delaysMs) {
  const engine = new Engine(cfgOf(RUN_SRC), new MemoryStore(), {
    now: () => T0,
    customAction: async (_n, payload) => { await sleep(Number(payload) || 0); },
  });
  engine.init();
  const t0 = performance.now();
  const rows = [];
  for (let i = 0; i < delaysMs.length; i++) {
    const startMs = performance.now() - t0; // all events submitted at t0; start = queue wait
    engine.handleEvent("ping", String(delaysMs[i]));
    await engine.drainHooks(); // do-base.ts:164-176 order: handleEvent, drain, flush, respond
    rows.push({ i, hookDelayMs: delaysMs[i], queueWaitMs: r3(startMs), completionMs: r3(performance.now() - t0) });
  }
  return rows;
}
async function parallelReference(delaysMs) {
  // NOT DO-legal (separate engines concurrent): reference floor only.
  const t0 = performance.now();
  const ends = await Promise.all(delaysMs.map(async (d, i) => {
    const e = new Engine(cfgOf(RUN_SRC), new MemoryStore(), { now: () => T0, customAction: async () => { await sleep(d); } });
    e.init(); e.handleEvent("ping"); await e.drainHooks();
    return { i, hookDelayMs: d, completionMs: r3(performance.now() - t0) };
  }));
  return ends;
}
{
  const slowFirst = await serializedQueue([60, 0, 0, 0, 0]);
  const fastOnly = await serializedQueue([0, 0, 0, 0, 0]);
  const slowLast = await serializedQueue([0, 0, 0, 0, 60]);
  const slow250 = await serializedQueue([250, 0, 0]);
  const parallel = await parallelReference([60, 0, 0, 0, 0]);
  out.headOfLine = {
    serializedSlow60First: slowFirst,
    serializedFastOnly: fastOnly,
    serializedSlow60Last: slowLast,
    serializedSlow250First: slow250,
    parallelReferenceNotDoLegal: parallel,
    // Fast event queued behind a 60ms hook vs the same event with no slow hook ahead.
    holExtraMsFastBehind60msHook: r3(slowFirst[1].completionMs - fastOnly[1].completionMs),
    holExtraMsFastBehind250msHook: r3(slow250[1].completionMs - fastOnly[0].completionMs),
    note: "No hook timeout exists in drainHooks (engine.ts:325-331): queue wait grows linearly with the slowest hook ahead of you. CPU-budget/wall stats do not include drained time (see correctness.cpuBlindness).",
  };
}

// ---------------------------------------------------------------------------
// 5. Correctness probes (deterministic ordering / drain semantics / adapter shape)
// ---------------------------------------------------------------------------
{
  const c = {};
  // (a) Actions after `run` execute before the async hook resumes.
  {
    const order = [];
    const engine = new Engine(cfgOf(`actor A { state n: Number = 0; on ping -> run h; log "after-run"; }`), new MemoryStore(), {
      now: () => T0,
      onNotify: (n) => order.push(`notify:${n.message}`),
      customAction: async () => { order.push("hook-start"); await Promise.resolve(); order.push("hook-resumed"); },
    });
    engine.init();
    engine.handleEvent("ping");
    order.push("handleEvent-returned");
    await engine.drainHooks();
    order.push("after-drain");
    c.ordering = { order, actionAfterRunBeforeHookResume: order.indexOf("notify:after-run") < order.indexOf("hook-resumed") };
  }
  // (b) Hooks spawned DURING a drain are not in that drain's snapshot.
  {
    let innerDone = false, spawned = false;
    const engine = new Engine(cfgOf(RUN_SRC), new MemoryStore(), {
      now: () => T0,
      customAction: async () => {
        if (!spawned) { spawned = true; await sleep(5); engine.handleEvent("ping"); }
        else { await sleep(20); innerDone = true; }
      },
    });
    engine.init();
    engine.handleEvent("ping");
    await engine.drainHooks();
    const innerDoneAfterFirstDrain = innerDone;
    await engine.drainHooks();
    c.drainSnapshot = {
      innerDoneAfterFirstDrain, innerDoneAfterSecondDrain: innerDone,
      note: "drainHooks splices pendingHooks once (engine.ts:327); hooks launched by a draining hook while it awaits land in the fresh array and need a second drain.",
    };
  }
  // (c) Rejection: sync result already settled ok; mark already applied; drain throws.
  {
    const engine = new Engine(cfgOf(`actor A { state done: Bool = false; on ping -> run h; mark done; }`), new MemoryStore(), {
      now: () => T0,
      customAction: async () => { await Promise.resolve(); throw new Error("hook boom"); },
    });
    engine.init();
    const result = engine.handleEvent("ping");
    const doneBeforeDrain = engine.getState()["done"];
    let err = null;
    try { await engine.drainHooks(); } catch (e) { err = e.message; }
    c.rejection = { handleEventOk: result.ok, markAppliedBeforeDrain: doneBeforeDrain, drainError: err };
  }
  // (d) do-base.ts:47-49 wrapper replica: arrow calls subclass hook WITHOUT returning it.
  {
    let hits = 0;
    const subclassHook = async () => { await sleep(25); hits++; };
    const engine = new Engine(cfgOf(RUN_SRC), new MemoryStore(), {
      now: () => T0,
      customAction: (name, payload) => { subclassHook(name, payload); }, // verbatim shape of do-base.ts:47-49
    });
    engine.init();
    const t0 = performance.now();
    engine.handleEvent("ping");
    await engine.drainHooks();
    const drainedMs = performance.now() - t0;
    const hitsAtDrainReturn = hits;
    await sleep(40);
    c.doBaseWrapperReplica = {
      hookDelayMs: 25, drainReturnedAfterMs: r3(drainedMs), hitsAtDrainReturn, hitsAfterExtra40ms: hits,
      note: "Engine sees `undefined` (no thenable) from the do-base wrapper, so pendingHooks stays empty and drainHooks is a no-op in the real DO adapter; the promise floats fire-and-forget. Tests injecting customAction directly into Engine (tests/still.test.ts:732) bypass this wrapper.",
    };
    // (d2) Same wrapper + rejecting hook => unhandled rejection, drain cannot surface it.
    let captured = null;
    const onUnhandled = (reason) => { captured = reason instanceof Error ? reason.message : String(reason); };
    process.on("unhandledRejection", onUnhandled);
    const bad = new Engine(cfgOf(RUN_SRC), new MemoryStore(), {
      now: () => T0,
      customAction: (name, payload) => { (async () => { await sleep(5); throw new Error("adapter hook boom"); })(name, payload); },
    });
    bad.init();
    bad.handleEvent("ping");
    let drainErr = null;
    try { await bad.drainHooks(); } catch (e) { drainErr = e.message; }
    await sleep(30);
    process.removeListener("unhandledRejection", onUnhandled);
    c.doBaseWrapperReplicaRejection = { drainError: drainErr, unhandledRejectionCaptured: captured };
  }
  // (e) CPU guardrail blindness: elapsed/maxEventWallMs measured BEFORE drain (engine.ts:695-704).
  {
    const engine = new Engine(cfgOf(`actor A { budget cpu 8ms; state n: Number = 0; on ping -> run h; }`), new MemoryStore(), {
      now: () => Date.now(),
      customAction: async () => { await sleep(30); },
    });
    engine.init();
    const t0 = performance.now();
    const result = engine.handleEvent("ping");
    const syncWallMs = performance.now() - t0;
    await engine.drainHooks();
    c.cpuBlindness = {
      hookDelayMs: 30, syncReturnWallMs: r3(syncWallMs), drainedTotalWallMs: r3(performance.now() - t0),
      engineStatsMaxEventWallMs: r3(engine.stats.maxEventWallMs),
      cpuExceededNotificationsInResult: result.notifications.filter((n) => /cpu budget/.test(n.message ?? "")).length,
      budgetCpuMs: 8,
      note: "With a real clock the guardrail still only sees the synchronous slice (engine.ts:696-698 runs before drainHooks is ever called by the adapter).",
    };
  }
  out.correctness = c;
}

// ---------------------------------------------------------------------------
// 6. Cold wake: constructor sequence at Engine+BlobKvStore level (physical kv ops)
//    Mirrors do-base.ts:41-53: new BlobKvStore, new Engine, init(), flush().
//    (syncAlarm platform ops via ctx.storage.getAlarm/setAlarm/deleteAlarm are
//    async platform calls, not kv ops; their inputs are reported below.)
// ---------------------------------------------------------------------------
class CountingKv {
  constructor() { this.m = new Map(); this.reset(); }
  reset() { this.gets = 0; this.puts = 0; this.deletes = 0; this.lists = 0; this.listPrefixes = []; }
  snap() { return { gets: this.gets, puts: this.puts, deletes: this.deletes, lists: this.lists, listPrefixes: [...this.listPrefixes] }; }
  get(k) { this.gets++; return this.m.get(k); }
  put(k, v) { this.puts++; this.m.set(k, v); }
  delete(k) { this.deletes++; this.m.delete(k); }
  list(o) {
    this.lists++; this.listPrefixes.push(o.prefix);
    return [...this.m.entries()]
      .filter(([k]) => k.startsWith(o.prefix) && (o.startAfter === undefined || k > o.startAfter))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }
}
class CountingBlob extends BlobKvStore {
  constructor(kv) { super(kv); this.reset(); }
  reset() { this.logical = { gets: 0, sets: 0, deletes: 0, lists: 0 }; }
  get(k) { this.logical.gets++; return super.get(k); }
  set(k, v) { this.logical.sets++; return super.set(k, v); }
  delete(k) { this.logical.deletes++; return super.delete(k); }
  list(p, o) { this.logical.lists++; return super.list(p, o); }
}
function constructorSequence(kv, config, nowFn) {
  kv.reset();
  const blob = new CountingBlob(kv);
  const engine = new Engine(config, blob, { now: nowFn });
  engine.init();
  blob.flush();
  return { blob, engine, logical: { ...blob.logical }, physical: kv.snap() };
}
{
  const homeCfg = cfgOf(`actor Home { budget cpu 8ms, requests 1500/day; state lastSeen: Time = 0; on ping -> state.lastSeen = now(); expect ping every 1m else alert after 10m escalate [owner]; }`);
  const kv = new CountingKv();
  const fresh = constructorSequence(kv, homeCfg, () => T0);
  // One event + flush + alarm:next record, mirroring do-base event path (flush at :174, alarm:next set at :105):
  fresh.engine.handleEvent("ping");
  fresh.blob.flush();
  fresh.blob.set("alarm:next", fresh.engine.nextAlarmAt);
  fresh.blob.flush();

  const steady = constructorSequence(kv, homeCfg, () => T0);
  const steadyNext = steady.engine.nextAlarmAt;
  const steadyRecompute = steady.engine.recomputeNextAlarm();
  const steadyBlobAlarmNext = steady.blob.get("alarm:next");

  // Pending-slice cold wake.
  const bulkCfg = cfgOf(`actor Bulk { on email(e) -> slice 2 run processLine; }`);
  const kv2 = new CountingKv();
  const w1 = constructorSequence(kv2, bulkCfg, () => T0);
  let seen = 0;
  const w1e = new Engine(bulkCfg, w1.blob, { now: () => T0, customAction: () => { seen++; }, sliceImplFactory: createSliceImpl });
  w1e.handleEvent("email", "a\nb\nc\nd\ne");
  w1.blob.flush();
  w1.blob.set("alarm:next", w1e.nextAlarmAt);
  w1.blob.flush();
  const sliceSteady = constructorSequence(kv2, bulkCfg, () => T0);
  const sliceSteadyNext = sliceSteady.engine.nextAlarmAt;
  const sliceSteadyRecompute = sliceSteady.engine.recomputeNextAlarm();

  out.coldWake = {
    homeConfig: "1 state, 1 interval expectation (deadline = createdAt+600000)",
    freshWake: { logicalBlobOps: fresh.logical, physicalKvOps: fresh.physical, nextAlarmAt: fresh.engine.nextAlarmAt, expectedNextAlarmAt: T0 + 600_000 },
    steadyColdWake: {
      logicalBlobOps: steady.logical, physicalKvOps: steady.physical,
      nextAlarmAtAfterInit: steadyNext,
      recomputeNextAlarmAt: steadyRecompute,
      alarmNextRecordedInBlob: steadyBlobAlarmNext,
    },
    pendingSliceColdWake: {
      logicalBlobOps: sliceSteady.logical, physicalKvOps: sliceSteady.physical,
      nextAlarmAtAfterInit: sliceSteadyNext, recomputeNextAlarmAt: sliceSteadyRecompute,
      itemsProcessedBeforeWake: 2, itemsTotal: 5,
    },
    note: "Steady wake physical cost is 1 blob get IF authoritative. nextAlarmAtAfterInit is null on the initialized path (engine.ts:422-425 returns before recomputeNextAlarm at :438 which only runs on first init), so do-base syncAlarm fast paths (:90-95, all requiring next!==null or equality) miss and it falls through to ctx.storage.getAlarm() (:97) on EVERY cold wake — deleting the platform alarm at :99 when next===null and one exists. Recompute values above are what init should have produced.",
  };
}

console.log(JSON.stringify(out, null, 2));
