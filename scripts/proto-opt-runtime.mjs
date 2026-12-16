#!/usr/bin/env node
/**
 * PROTO-OPT-RUNTIME: runtime/data-movement profiling of the Still DO adapter
 * hot path (candidates from the audit baseline, git HEAD).
 *
 * Measures, all in-process against dist/ unless noted:
 *  - engine.handleEvent("ping") on a sentinel-shaped actor (perf2 patterns);
 *  - SerialChain idle hop: HEAD baseline vs placeholder fast-path replica vs the
 *    dist SerialChain as built in this working tree (probed, labelled);
 *  - empty-await hops: drainHooks / replayPendingWebhooks-shaped async
 *    early-returns, plus a combined adapter simulation of
 *    handleStillEventInner's ping path (5 empty awaits in the HEAD shape);
 *  - hashPayload (FNV-1a replica of engine.ts) on 100KB/1MB payloads vs a
 *    length pre-check decision (unequal length => supersede, no scan);
 *  - Date.now()/this.now() cost and now() call counts per ping;
 *  - FastSerialChain semantics checks (order, rejection, sync throw,
 *    synchronous re-entrancy, synchronous start when idle).
 * Memory: retained structures computed/measured from a real engine +
 * BlobKvStore (blob bytes, notification journal cap, fxSeen window,
 * DurableFx done window, slice payload retention).
 *
 * Optional workerd A/B (--workerd): builds HEAD runtime into /tmp
 * (git archive, never touches this tree), copies the generated e2e app to
 * /tmp with HEAD runtime (base) vs working-tree dist runtime (patched),
 * boots both with wrangler dev --local, and reports medians of
 * 3 trials x 20 sequential curls, interleaved. --workerd-only skips the
 * in-process sections.
 *
 * Default:  node scripts/proto-opt-runtime.mjs [--quick]
 * Workerd:  node scripts/proto-opt-runtime.mjs --workerd-only
 * Prints ONLY JSON. Exit non-zero if a semantics check on the proposed
 * fast-path replica fails (or the workerd rig fails when requested).
 * The dist SerialChain re-entrancy probe is reported, not gated: it
 * describes whatever build is in dist/ right now.
 */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine, MemoryStore, SerialChain as DistSerialChain } from "../dist/src/runtime/engine.js";
import { BlobKvStore } from "../dist/src/runtime/blobstore.js";
import { fxSeenAdd as fxSeenAddToStore, FX_SEEN_WINDOW } from "../dist/src/runtime/effects.js";
import { createSliceImpl } from "../dist/src/runtime/slice.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(HERE, "..");
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const QUICK = has("--quick");
const SCALE = QUICK ? 0.25 : 1;
const int = (n) => Math.max(1, Math.round(n * SCALE));
let sink = 0;

// ---------------------------------------------------------------- helpers
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
const r3 = (x) => +x.toFixed(3);
function summarize(times, iterations) {
  const ms = median(times);
  return {
    iterationsPerRun: iterations,
    runs: times.length,
    medianMsPerRun: r3(ms),
    runMs: times.map((t) => r3(t)),
    usPerOp: r3((ms * 1000) / iterations),
  };
}
function benchSync(iterations, runs, fn, warmup = 0) {
  for (let i = 0; i < warmup; i++) fn(i);
  const times = [];
  for (let r = 0; r < runs; r++) {
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) fn(i);
    times.push(performance.now() - t0);
  }
  return summarize(times, iterations);
}
async function benchAsync(iterations, runs, fn, warmup = 0) {
  for (let i = 0; i < warmup; i++) await fn(i);
  const times = [];
  for (let r = 0; r < runs; r++) {
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) await fn(i);
    times.push(performance.now() - t0);
  }
  return summarize(times, iterations);
}
const jsonBytes = (v) => Buffer.byteLength(JSON.stringify(v ?? null));

// ------------------------------------------------------------- replicas
// HEAD SerialChain (engine.ts @HEAD): always defers through tail.then.
class BaselineSerialChain {
  constructor() { this.tail = Promise.resolve(); }
  run(fn) {
    const result = this.tail.then(fn, fn);
    this.tail = result.catch(() => {});
    return result;
  }
}
// Proposed idle fast-path (placeholder design, see docs/PROTO-OPT-RUNTIME.md):
// when idle (inFlight==0), install a placeholder tail BEFORE invoking fn
// (so a synchronous re-entrant run() during fn's sync prefix queues on the
// placeholder, preserving HEAD serialization), invoke fn synchronously,
// and let the done handler (registered before the caller's await, so it
// runs first) decrement inFlight and settle the placeholder. Queued runs
// replace tail with their own settling tracker; done() only nulls tail
// when the last unit drains (inFlight==0, so no queued unit can exist).
class PlaceholderFastSerialChain {
  constructor() { this.tail = Promise.resolve(); this.inFlight = 0; }
  run(fn) {
    if (this.inFlight === 0) {
      this.inFlight++;
      let settle;
      const placeholder = new Promise((r) => { settle = r; });
      this.tail = placeholder;
      let result;
      try { result = Promise.resolve(fn()); } catch (e) { result = Promise.reject(e); }
      const done = () => { this.inFlight--; settle(); if (this.inFlight === 0) this.tail = null; };
      const tracked = result.then(done, done);
      if (this.tail === placeholder) this.tail = tracked;
      return result;
    }
    this.inFlight++;
    const result = this.tail.then(fn, fn);
    const done = () => { this.inFlight--; if (this.inFlight === 0) this.tail = null; };
    this.tail = result.then(done, done);
    return result;
  }
}
// FNV-1a replica, byte-identical to engine.ts hashPayload.
function hashPayload(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}
// HEAD drainHooks shape: async fn, fast-returns when empty (still a hop).
function makeHeadDrainHooks(pendingHooks) {
  return async function drainHooks() {
    if (!pendingHooks.length) return;
    const pending = pendingHooks.splice(0);
    const settled = await Promise.allSettled(pending);
    const rejected = settled.find((s) => s.status === "rejected");
    if (rejected) throw rejected.reason;
  };
}

// ---------------------------------------------------------------- configs
const BUDGET_UNLIMITED = { cpuMs: 8, writesPerDay: -1, requestsPerDay: -1, neuronsPerDay: -1 };
const sentinelCfg = (budget) => ({
  name: "Home", budget: { ...budget },
  states: [{ name: "lastSeen", type: "Time", initial: 0 }],
  handlers: [{ trigger: "ping", actions: [{ type: "setNow", field: "lastSeen" }] }],
  expectations: [{ kind: "interval", name: "ping", event: "ping", everyMs: 60_000, afterMs: 600_000, escalateTo: ["owner", "neighbour"] }],
});
// Finite-but-huge budgets: takes the finite code path (dayKey/budgetCount/
// bumpBudgetKind) without exhausting mid-bench (sentinel's real 1500/day
// request cap would flip the bench to the early-reject path after 1500 ops).
const sentinelFiniteCfg = () => sentinelCfg({ cpuMs: 8, writesPerDay: 1e9, requestsPerDay: 1e9, neuronsPerDay: -1 });
const alertCfg = () => ({
  name: "Home", budget: { ...BUDGET_UNLIMITED },
  states: [{ name: "lastSeen", type: "Time", initial: 0 }],
  handlers: [{ trigger: "ping", actions: [{ type: "setNow", field: "lastSeen" }, { type: "alert", message: "silence: no 'ping' for 600001ms" }] }],
  expectations: [{ kind: "interval", name: "ping", event: "ping", everyMs: 60_000, afterMs: 600_000, escalateTo: ["owner", "neighbour"] }],
});
const sliceCfg = () => ({
  name: "Bulk", budget: { ...BUDGET_UNLIMITED },
  states: [],
  handlers: [{ trigger: "email", actions: [{ type: "slice", chunkSize: 100, name: "processLine" }] }],
  expectations: [],
});
const T0 = Date.UTC(2026, 0, 1);

class FakeKv {
  constructor() { this.m = new Map(); }
  get(k) { return this.m.get(k); }
  put(k, v) { this.m.set(k, v); }
  delete(k) { this.m.delete(k); }
  list(opts) {
    const out = [...this.m.entries()]
      .filter(([k]) => k.startsWith(opts.prefix) && (opts.startAfter === undefined || k > opts.startAfter))
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return opts.limit !== undefined ? out.slice(0, opts.limit) : out;
  }
}

// ------------------------------------------------------ semantics checks
async function chainSemantics(ChainClass) {
  const out = {};
  // order under a held gate
  {
    const ch = new ChainClass();
    const order = [];
    let release;
    const gateP = new Promise((r) => { release = r; });
    const p1 = ch.run(async () => { await gateP; order.push(1); });
    const p2 = ch.run(async () => { order.push(2); });
    const p3 = ch.run(async () => { order.push(3); });
    release();
    await Promise.all([p1, p2, p3]);
    out.orderPreservedUnderQueue = order.join(",") === "1,2,3";
  }
  // rejection does not poison the chain; per-run error surfaces to its caller
  {
    const ch = new ChainClass();
    let firstErr = null;
    try { await ch.run(async () => { throw new Error("boom"); }); } catch (e) { firstErr = e.message; }
    const second = await ch.run(async () => 42);
    out.rejectionIsolatedAndNextRunOk = firstErr === "boom" && second === 42;
  }
  // synchronous throw from fn becomes a rejected promise, chain survives
  {
    const ch = new ChainClass();
    let err = null;
    try { await ch.run(() => { throw new Error("sync"); }); } catch (e) { err = e.message; }
    const ok = await ch.run(() => 7);
    out.syncThrowBecomesRejection = err === "sync" && ok === 7;
  }
  // idle start: does fn begin synchronously inside run()?
  {
    const ch = new ChainClass();
    await ch.run(async () => {}); // drain to idle
    await Promise.resolve(); await Promise.resolve(); // let clears land
    let started = false;
    const p = ch.run(async () => { started = true; });
    const startedSyncWhenIdle = started;
    await p;
    out.startsSynchronouslyWhenIdle = startedSyncWhenIdle;
  }
  // synchronous re-entrancy: inner run enqueued during outer's sync prefix
  // must not execute until outer settles (HEAD semantics)
  {
    const ch = new ChainClass();
    const order = [];
    let innerP;
    const outerP = ch.run(async () => {
      order.push("outer-sync");
      innerP = ch.run(async () => { order.push("inner"); });
      order.push("outer-after-enqueue");
      await Promise.resolve();
      order.push("outer-after-await");
      await Promise.resolve();
      order.push("outer-end");
    });
    await outerP;
    await innerP;
    out.reentrancySerialized = order.join(",") === "outer-sync,outer-after-enqueue,outer-after-await,outer-end,inner";
    out.reentrancyOrder = order;
  }
  return out;
}

// ------------------------------------------------------------------ main
const results = {
  env: { node: process.version, platform: process.platform, arch: process.arch, quick: QUICK },
  benches: {}, checks: {}, memory: {},
};
let replicaChecksOk = true;
const noteCheck = (name, ok) => { results.checks[name] = ok; if (!ok) replicaChecksOk = false; };

if (!has("--workerd-only")) {
  // ---- engine ping (sentinel-shaped, perf2 homeCfg shape) ----
  {
    let now = T0;
    const e = new Engine(sentinelCfg(BUDGET_UNLIMITED), new MemoryStore(), { now: () => now++ });
    e.init();
    results.benches.pingHandleEventSyncUnlimited = benchSync(int(50_000), 5, () => { sink += e.handleEvent("ping").notifications.length; }, int(5_000));
    // now() call count per ping (steady state, unlimited budgets)
    const n0 = now;
    for (let i = 0; i < 10_000; i++) e.handleEvent("ping");
    results.benches.pingHandleEventSyncUnlimited.nowCallsPerPing = (now - n0) / 10_000;
  }
  {
    let now = T0;
    const e = new Engine(sentinelFiniteCfg(), new MemoryStore(), { now: () => now++ });
    e.init();
    for (let i = 0; i < 100; i++) e.handleEvent("ping"); // warm dayCache
    const n0 = now;
    for (let i = 0; i < 1_000; i++) e.handleEvent("ping");
    const nowCalls = (now - n0) / 1_000;
    results.benches.pingHandleEventSyncFiniteHuge = benchSync(int(20_000), 5, () => { sink += e.handleEvent("ping").notifications.length; }, int(2_000));
    results.benches.pingHandleEventSyncFiniteHuge.nowCallsPerPing = nowCalls;
    results.benches.pingHandleEventSyncFiniteHuge.note =
      "MemoryStore harness: finite budgets flush dirty counters via store.set per event (in the DO these are blob-buffered, 0 marginal rows). Timing includes that harness cost.";
  }

  // ---- SerialChain idle hop ----
  {
    const base = new BaselineSerialChain();
    const fast = new PlaceholderFastSerialChain();
    const dist = new DistSerialChain();
    const N = int(100_000);
    results.benches.serialChainIdleHop = {
      iterationsPerRun: N,
      directSyncNoop: benchSync(N, 5, () => { sink += 42; }, int(10_000)),
      directAsyncAwaited: await benchAsync(N, 5, async () => { sink += await (async () => 42)(); }, int(10_000)),
      baselineChainAwaitedSyncFn: await benchAsync(N, 5, async () => { sink += await base.run(() => 42); }, int(10_000)),
      baselineChainAwaitedAsyncFn: await benchAsync(N, 5, async () => { sink += await base.run(async () => 42); }, int(10_000)),
      placeholderChainAwaitedAsyncFn: await benchAsync(N, 5, async () => { sink += await fast.run(async () => 42); }, int(10_000)),
      distChainAwaitedAsyncFn: await benchAsync(N, 5, async () => { sink += await dist.run(async () => 42); }, int(10_000)),
      note: "Tight sequential-await loop: each run() is called from the previous run's await continuation. A macrotask-separated caller (real HTTP requests) additionally lets any deferred clear land; see adapter simulation + workerd A/B.",
    };
    results.benches.serialChainIdleHop.deltaPlaceholderVsBaselineUsPerOp =
      r3(results.benches.serialChainIdleHop.baselineChainAwaitedAsyncFn.usPerOp -
         results.benches.serialChainIdleHop.placeholderChainAwaitedAsyncFn.usPerOp);
    results.benches.serialChainIdleHop.deltaDistVsBaselineUsPerOp =
      r3(results.benches.serialChainIdleHop.baselineChainAwaitedAsyncFn.usPerOp -
         results.benches.serialChainIdleHop.distChainAwaitedAsyncFn.usPerOp);
  }
  {
    const baseSem = await chainSemantics(BaselineSerialChain);
    const fastSem = await chainSemantics(PlaceholderFastSerialChain);
    const distSem = await chainSemantics(DistSerialChain);
    results.checks.serialChainBaseline = baseSem;
    results.checks.serialChainPlaceholderReplica = fastSem;
    results.checks.serialChainDistAsBuilt = distSem;
    noteCheck("placeholder.orderPreservedUnderQueue", fastSem.orderPreservedUnderQueue);
    noteCheck("placeholder.rejectionIsolatedAndNextRunOk", fastSem.rejectionIsolatedAndNextRunOk);
    noteCheck("placeholder.syncThrowBecomesRejection", fastSem.syncThrowBecomesRejection);
    noteCheck("placeholder.startsSynchronouslyWhenIdle", fastSem.startsSynchronouslyWhenIdle);
    noteCheck("placeholder.reentrancySerialized", fastSem.reentrancySerialized);
    noteCheck("baseline.reentrancySerialized", baseSem.reentrancySerialized);
  }

  // ---- empty-await hops (HEAD shapes) ----
  {
    const N = int(100_000);
    const pendingHooks = [];
    const drainHead = makeHeadDrainHooks(pendingHooks);
    const replayWebhookHead = async () => { const url = undefined; if (!url) return; }; // HEAD early return, STILL_WEBHOOK_URL unset
    const replayFxHead = async () => { const fxEnabled = false; if (!fxEnabled) return; };
    const pushAggHead = async () => { const aggs = undefined; if (!aggs || aggs.length === 0) return; };
    const eReal = new Engine(sentinelCfg(BUDGET_UNLIMITED), new MemoryStore(), { now: () => 0 });
    eReal.init();
    const hasPending = typeof eReal.hasPendingHooks === "function" ? () => eReal.hasPendingHooks() : () => pendingHooks.length > 0;
    results.benches.emptyAwaitHops = {
      iterationsPerRun: N,
      awaitEmptyAsyncFn: await benchAsync(N, 5, async () => { await drainHead(); }, int(10_000)),
      awaitRealEngineDrainHooksEmpty: await benchAsync(N, 5, async () => { await eReal.drainHooks(); }, int(10_000)),
      skipViaSyncPredicate: await benchAsync(N, 5, async () => { if (hasPending()) await eReal.drainHooks(); }, int(10_000)),
      awaitReplayWebhookHeadShape: await benchAsync(N, 5, async () => { await replayWebhookHead(); }, int(10_000)),
      skipViaWebhookUrlCheck: await benchAsync(N, 5, async () => { const url = undefined; if (url !== undefined) await replayWebhookHead(); }, int(10_000)),
      awaitReplayFxHeadShape: await benchAsync(N, 5, async () => { await replayFxHead(); }, int(10_000)),
      awaitPushAggregatesHeadShape: await benchAsync(N, 5, async () => { await pushAggHead(); }, int(10_000)),
      syncNoopInsideAsync: await benchAsync(N, 5, async () => { sink += 1; }, int(10_000)),
      engineHasPendingHooksPredicatePresentInDist: typeof eReal.hasPendingHooks === "function",
    };
    const h = results.benches.emptyAwaitHops;
    h.deltaDrainRealVsSkipUsPerOp = r3(h.awaitRealEngineDrainHooksEmpty.usPerOp - h.skipViaSyncPredicate.usPerOp);
    h.deltaWebhookVsSkipUsPerOp = r3(h.awaitReplayWebhookHeadShape.usPerOp - h.skipViaWebhookUrlCheck.usPerOp);
  }

  // ---- combined adapter simulation (HEAD handleStillEventInner ping path) ----
  {
    let now = T0;
    const e = new Engine(sentinelCfg(BUDGET_UNLIMITED), new MemoryStore(), { now: () => now++ });
    e.init();
    const emptyAsync = async () => {};
    const baseChain = new BaselineSerialChain();
    const fastChain = new PlaceholderFastSerialChain();
    const distChain = new DistSerialChain();
    // HEAD ping path (e2e/lite config): replayFx(!fxEnabled), maybeAiParse
    // identity, handleEvent, drainHooks, pushPendingAggregates(no aggs),
    // replayPendingWebhooks(no URL) = 5 empty awaits around the sync engine call.
    async function innerHead() {
      await emptyAsync(); // replayFxBestEffort
      await emptyAsync(); // maybeAiParse (base identity)
      const r = e.handleEvent("ping");
      await e.drainHooks();
      await emptyAsync(); // pushPendingAggregates
      await emptyAsync(); // replayPendingWebhooks
      return r.notifications.length;
    }
    async function innerFast() {
      const r = e.handleEvent("ping");
      return r.notifications.length;
    }
    const N = int(50_000);
    results.benches.adapterSimPing = {
      iterationsPerRun: N,
      headShapeBaselineChainPlus5EmptyAwaits: await benchAsync(N, 5, async () => { sink += await baseChain.run(innerHead); }, int(5_000)),
      headInnerNoChain: await benchAsync(N, 5, async () => { sink += await innerHead(); }, int(5_000)),
      fastInnerDirect: await benchAsync(N, 5, async () => { sink += await innerFast(); }, int(5_000)),
      fastInnerPlaceholderChain: await benchAsync(N, 5, async () => { sink += await fastChain.run(innerFast); }, int(5_000)),
      fastInnerDistChain: await benchAsync(N, 5, async () => { sink += await distChain.run(innerFast); }, int(5_000)),
      note: "Empty awaits are async()=>{} (HEAD early-return bodies); drainHooks is the real dist engine method, empty.",
    };
    const a = results.benches.adapterSimPing;
    a.deltaHeadVsFastPlaceholderUsPerOp = r3(a.headShapeBaselineChainPlus5EmptyAwaits.usPerOp - a.fastInnerPlaceholderChain.usPerOp);
    a.deltaHeadVsFastPlaceholderPct = r3(100 * a.deltaHeadVsFastPlaceholderUsPerOp / a.headShapeBaselineChainPlus5EmptyAwaits.usPerOp);
  }

  // ---- hashPayload vs length pre-check ----
  {
    const mk = (chars) => {
      const line = "line-12345\n";
      const s = line.repeat(Math.ceil(chars / line.length)).slice(0, chars);
      // second, distinct string of identical length (for equality variants)
      const t = ("line-98765\n").repeat(Math.ceil(chars / 11)).slice(0, chars);
      return { s, t };
    };
    for (const chars of [100 * 1024, 1024 * 1024]) {
      const { s, t } = mk(chars);
      const iters = int(chars > 200_000 ? 200 : 2_000);
      const full = benchSync(iters, 5, () => { sink += hashPayload(s).length; }, int(20));
      const preDiff = benchSync(iters, 5, () => { sink += (s.length !== chars + 1) ? 1 : hashPayload(s).length; }, int(20));
      const preSame = benchSync(iters, 5, () => { sink += (s.length !== chars) ? 1 : hashPayload(s).length; }, int(20));
      const eqNative = benchSync(iters, 5, () => { sink += (s === t) ? 1 : 0; }, int(20));
      const key = chars >= 1024 * 1024 ? "hash1MB" : "hash100KB";
      results.benches[key] = {
        chars: s.length,
        fullHash: full,
        fullHashMBps: r3((s.length * full.iterationsPerRun * full.runs) / (full.medianMsPerRun * full.runs) / 1000),
        lengthPrecheckDifferentLengthDecisionOnly: preDiff,
        lengthPrecheckSameLengthMustHash: preSame,
        nativeStringEqualitySameLengthDifferentContent: eqNative,
        savingWhenLengthsDifferUsPerAcceptance: r3(full.usPerOp - preDiff.usPerOp),
      };
    }
    results.benches.hashNote =
      "stepSlice acceptance (HEAD): hash(es) the new payload, compare with existing hash to decide resume vs supersede. Unequal lengths prove different payloads, so the length decision alone suffices to supersede; equal lengths still need the hash (or an equality check). The split(\n) + payload persist that follow a supersession are O(n) either way and are not saved by this candidate.";
  }

  // ---- now() costs ----
  {
    results.benches.nowCosts = {
      dateNow: benchSync(int(1_000_000), 5, () => { sink += Date.now() % 7; }, int(100_000)),
      performanceNow: benchSync(int(1_000_000), 5, () => { sink += performance.now() % 7; }, int(100_000)),
      note: "Per-ping this.now() counts are on the ping benches above (unlimited: 2, finite: more; engine.ts dayKey() calls this.now() on every budgetCount/bumpBudgetKind even when dayCache is warm).",
    };
  }
}

// ---------------------------------------------------------------- memory
{
  const mem = results.memory;
  // Blob (BlobKvStore over fake KV, DO pattern: handleEvent + flush per ping)
  {
    const kv = new FakeKv();
    const blob = new BlobKvStore(kv);
    let now = T0;
    const e = new Engine(sentinelCfg(BUDGET_UNLIMITED), blob, { now: () => now++ });
    e.init(); blob.flush();
    const blobObj = () => Object.fromEntries(kv.get("blob:main") ?? new Map());
    const bytesAfterInit = jsonBytes(blobObj());
    for (let i = 0; i < 1_000; i++) { e.handleEvent("ping"); blob.flush(); }
    const obj = blobObj();
    const byPrefix = {};
    for (const k of Object.keys(obj)) { const p = k.split(":")[0] + ":"; byPrefix[p] = (byPrefix[p] ?? 0) + 1; }
    mem.blobMain = {
      serializedAsJsonEquivalentBytesAfterInit: bytesAfterInit,
      serializedAsJsonEquivalentBytesAfter1000Pings: jsonBytes(obj),
      keyCount: Object.keys(obj).length,
      keysByPrefix: byPrefix,
      note: "blob:main holds state:/exp:/meta:/alarm:/budget: keys only (blobstore.ts BLOB_PREFIXES). notif: journal rows are NOT blob keys (pass-through kv.put/delete). Steady-state ping adds no keys; growth is bounded by declared states+expectations, meta:fxSeen (<=1024 ids, below), and budget day-keys pruned to >2 days in flush() (blobstore.ts pruneOldBudgetKeys: at most ~3 UTC days x kinds present). JSON-equivalent bytes: workerd serializes the Map natively; JSON size is the portable proxy.",
    };
  }
  // Notification journal at cap
  {
    const store = new MemoryStore();
    let now = T0;
    const e = new Engine(alertCfg(), store, { now: () => now++ });
    e.init();
    for (let i = 0; i < 1_500; i++) e.handleEvent("ping");
    const entries = store.list("notif:");
    const vals = entries.map(([, v]) => v);
    mem.notifications = {
      capConstant: 1000,
      capSource: "engine.ts notify(): cap = opts.maxNotifications ?? 1000; delete(seq-cap) past cap",
      retainedAfter1500Alerts: entries.length,
      serializedJsonBytesAtCap: jsonBytes(vals),
      avgBytesPerRow: r3(jsonBytes(vals) / Math.max(1, vals.length)),
      sampleRowJsonBytes: jsonBytes(vals[vals.length - 1]),
      sampleRow: vals[vals.length - 1],
      blobMainBytesContribution: 0,
      note: "notif:<zero-padded seq> keys are non-blob (BlobKvStore pass-through): 1 put per notification + 1 delete per notification past cap. Journal bytes scale with message/targets content; row count is hard-capped.",
    };
  }
  // fxSeen window
  {
    const store = new MemoryStore();
    const cache = new Set();
    const inc = "0123456789abcdef".repeat(2); // 32 hex chars, effects.ts randomInc()
    for (let i = 0; i < 2_000; i++) {
      fxSeenAddToStore(store, `sfx1.Home.default.${inc}.${i}`, FX_SEEN_WINDOW, cache);
    }
    const raw = store.get("meta:fxSeen");
    const ids = raw?.ids ?? [];
    mem.fxSeen = {
      windowConstant: FX_SEEN_WINDOW,
      retainedIdsAfter2000Adds: ids.length,
      serializedJsonBytesAtWindow: jsonBytes(raw),
      avgBytesPerIdSerialized: r3(jsonBytes(raw) / Math.max(1, ids.length)),
      exampleId: ids[ids.length - 1],
      exampleIdChars: (ids[ids.length - 1] ?? "").length,
      note: "meta:fxSeen rides blob:main ({ids:[...]}), so these bytes are part of the one blob row flushed per event when fx events flow. FIFO eviction via Set insertion order (effects.ts fxSeenAdd). Id length depends on actor/instance names; formula at window W: ~W x (idChars+3) bytes JSON.",
    };
  }
  // DurableFx done window (fxintent:main row, non-blob)
  {
    const inc = "0123456789abcdef".repeat(2);
    const done = Array.from({ length: 1024 }, (_, i) => ({ fx: `sfx1.Home.default.${inc}.${i}`, logicalKey: `slice:abc123:${i}` }));
    const pendingExample = [{ fx: `sfx1.Home.default.${inc}.1024`, seq: 1024, queue: "JobsQ", body: { hello: "world" }, logicalKey: "notif:99" }];
    mem.durableFxRow = {
      doneWindowDefault: 1024,
      doneWindowSource: "effects.ts DurableFx window ?? 1024; finish() splices done[] to window",
      serializedJsonBytesDone1024WithLogicalKeys: jsonBytes({ v: 1, inc, nextSeq: 1024, pending: [], done }),
      serializedJsonBytesOnePendingExample: jsonBytes(pendingExample[0]),
      note: "fxintent:main is a non-blob row (immediate kv.put per persist). pending[] is unbounded by design until sent (each entry retains its full body); done[] is window-capped. Bytes scale with fx id + logicalKey lengths as shown.",
    };
  }
  // Slice payload retention
  {
    const runSlice = (payload, label) => {
      const store = new MemoryStore();
      const nowRef = { v: T0 };
      let processed = 0;
      const e = new Engine(sliceCfg(), store, { now: () => nowRef.v, customAction: () => { processed++; }, sliceImplFactory: createSliceImpl });
      e.init();
      e.handleEvent("email", payload);
      let guard = 0;
      while (e.nextAlarmAt !== null && guard++ < 100_000) { nowRef.v = e.nextAlarmAt; e.alarm(); }
      const payloadRow = store.get("slicepayload:email:processLine");
      const cursorRow = store.get("slice:email:processLine");
      return {
        label,
        payloadChars: payload.length,
        items: Array.isArray(payloadRow) ? payloadRow.length : null,
        itemsProcessed: processed,
        payloadRowRetainedAfterDone: Array.isArray(payloadRow),
        payloadRowSerializedJsonBytes: jsonBytes(payloadRow),
        cursorRowSerializedJsonBytes: jsonBytes(cursorRow),
        cursorRow,
        inMemorySliceCacheEntriesAfterDone: e.sliceCache ? e.sliceCache.size : null,
        note: "slicepayload:<trigger>:<name> row is written once per job (persistSlice) and never deleted on completion: one full payload retained per slice slot until the next job on that slot overwrites it. Cursor row (hash/index/done[/rawLen+nextChunk in patched builds]) is separate. stepSlice deletes the in-memory cache entry at completion, but the next alarm() re-loads the done state via getSliceState (alarm slice scan), so sliceCache again holds 1 entry referencing the items array (measured above) until eviction/next job. Payload bound: MAX_EVENT_BYTES = 8MiB at the adapter (security.ts).",
      };
    };
    const p10k = Array.from({ length: 10_000 }, (_, i) => `line-${i}`).join("\n");
    const mkSized = (targetChars) => {
      const lines = [];
      let len = 0;
      let i = 0;
      while (len < targetChars) { const l = `line-${i}-` + "x".repeat(40); lines.push(l); len += l.length + 1; i++; }
      return lines.join("\n");
    };
    mem.slicePayloads = [
      runSlice(p10k, "10k short lines (perf2 payload)"),
      runSlice(mkSized(100 * 1024), "~100KB payload"),
      runSlice(mkSized(1024 * 1024), "~1MB payload"),
    ];
  }
}

// ---------------------------------------------------------------- workerd
function medianMs20(timesMs) { return median(timesMs); }

async function workerdAB() {
  const stage = "/tmp/proto-opt-runtime";
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  // HEAD runtime: git archive into /tmp, build there (repo tree untouched)
  const headDir = join(stage, "head-src");
  mkdirSync(headDir, { recursive: true });
  const tarPath = join(stage, "head.tar");
  const arch = spawnSync("git", ["-C", ROOT, "archive", "-o", tarPath, "HEAD"], { encoding: "utf8" });
  if (arch.status !== 0) throw new Error(`git archive failed: ${arch.stderr}`);
  const untar = spawnSync("tar", ["-xf", tarPath, "-C", headDir], { encoding: "utf8" });
  if (untar.status !== 0) throw new Error(`tar failed: ${untar.stderr}`);
  spawnSync("ln", ["-s", join(ROOT, "node_modules"), join(headDir, "node_modules")]);
  const tsc = join(ROOT, "node_modules", ".bin", "tsc");
  const build = spawnSync(tsc, ["-p", join(headDir, "tsconfig.json")], { encoding: "utf8", timeout: 180_000 });
  if (build.status !== 0) throw new Error(`HEAD tsc failed: ${build.stdout} ${build.stderr}`);
  const headRuntime = join(headDir, "dist", "src", "runtime");
  const patchedRuntime = join(ROOT, "dist", "src", "runtime");
  const e2eApp = join(ROOT, "e2e-app");

  const mkApp = (label, runtimeDir) => {
    const dir = join(stage, label + "-app");
    mkdirSync(join(dir, "runtime"), { recursive: true });
    cpSync(join(e2eApp, "src"), join(dir, "src"), { recursive: true });
    cpSync(join(e2eApp, "wrangler.jsonc"), join(dir, "wrangler.jsonc"));
    for (const f of readdirSync(runtimeDir).filter((f) => f.endsWith(".js"))) {
      cpSync(join(runtimeDir, f), join(dir, "runtime", f));
    }
    return dir;
  };
  const baseDir = mkApp("base", headRuntime);
  const patchedDir = mkApp("patched", patchedRuntime);

  // runtime diff inventory (js only)
  const diffFiles = [];
  for (const f of readdirSync(headRuntime).filter((x) => x.endsWith(".js")).sort()) {
    const a = readFileSync(join(headRuntime, f), "utf8");
    const b = readFileSync(join(patchedRuntime, f), "utf8");
    if (a !== b) diffFiles.push(f);
  }

  const wrangler = join(ROOT, "node_modules", ".bin", "wrangler");
  const ports = { base: Number(process.env.PROTO_PORT_BASE ?? 8891), patched: Number(process.env.PROTO_PORT_PATCHED ?? 8892) };
  const procs = [];
  const boot = async (label, dir) => {
    const { appendFileSync } = await import("node:fs");
    void appendFileSync;
    const logFd = (await import("node:fs")).openSync(join(stage, label + ".log"), "w");
    const child = spawn(wrangler, ["dev", "--local", "--port", String(ports[label]), "--ip", "127.0.0.1"], {
      cwd: dir, stdio: ["ignore", logFd, logFd], detached: true,
    });
    procs.push(child);
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${ports[label]}/__health`);
        if (r.ok) return;
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`wrangler boot timeout for ${label} (see ${stage}/${label}.log)`);
  };
  const killAll = () => {
    for (const p of procs) {
      try { process.kill(-p.pid, "SIGTERM"); } catch { try { p.kill("SIGTERM"); } catch { /* gone */ } }
    }
  };
  const curlOnce = (label) => new Promise((resolve, reject) => {
    const c = spawn("curl", ["-s", "-o", "/dev/null", "-w", "%{time_total}", "-X", "POST",
      `http://127.0.0.1:${ports[label]}/home/default/event/ping`], { encoding: "utf8" });
    let out = "";
    c.stdout.on("data", (d) => { out += d; });
    c.on("error", reject);
    c.on("close", () => resolve(parseFloat(out) * 1000));
  });
  const curlTrial = async (label, n = 20) => {
    const xs = [];
    for (let i = 0; i < n; i++) xs.push(await curlOnce(label));
    return xs;
  };

  try {
    await boot("base", baseDir);
    await boot("patched", patchedDir);
    // sanity: both answer ok:true on ping, state readable
    const sanity = {};
    for (const label of ["base", "patched"]) {
      const r = await fetch(`http://127.0.0.1:${ports[label]}/home/default/event/ping`, { method: "POST" });
      const j = await r.json();
      const st = await (await fetch(`http://127.0.0.1:${ports[label]}/home/default/state`)).json();
      sanity[label] = { pingOk: j.ok === true, lastSeenPositive: Number(st.state?.lastSeen) > 0 };
    }
    // warmup (discarded)
    for (const label of ["base", "patched"]) for (let i = 0; i < 5; i++) await curlOnce(label);
    const trials = { base: [], patched: [] };
    for (let t = 0; t < 3; t++) {
      for (const label of ["base", "patched"]) { // interleaved: drift hits both
        const xs = await curlTrial(label, 20);
        trials[label].push({ medianMs: r3(medianMs20(xs)), minMs: r3(Math.min(...xs)), maxMs: r3(Math.max(...xs)), timesMs: xs.map(r3) });
      }
    }
    const med = (label) => median(trials[label].map((x) => x.medianMs));
    const baseMed = med("base"), patchedMed = med("patched");
    return {
      rig: `wrangler dev --local (workerd via wrangler ${"4.173.1"}), generated e2e app (examples/e2e.still) copied to ${stage}; runtime/*.js = HEAD build (base) vs working-tree dist build (patched); generated src/ + wrangler.jsonc identical in both. 20 sequential curls per trial (curl time_total), 3 trials interleaved base/patched, 5 warmup curls discarded per variant. Median = mean of 10th/11th sorted of 20.`,
      ports,
      runtimeFilesDiffering: diffFiles,
      sanity,
      trials,
      medianOfTrialMediansMs: { base: r3(baseMed), patched: r3(patchedMed) },
      spreadTrialMediansMs: {
        base: r3(Math.max(...trials.base.map((x) => x.medianMs)) - Math.min(...trials.base.map((x) => x.medianMs))),
        patched: r3(Math.max(...trials.patched.map((x) => x.medianMs)) - Math.min(...trials.patched.map((x) => x.medianMs))),
      },
      deltaPatchedMinusBaseMs: r3(patchedMed - baseMed),
      deltaPatchedMinusBasePct: r3(100 * (patchedMed - baseMed) / baseMed),
      stagingDir: stage,
    };
  } finally {
    killAll();
  }
}

if (has("--workerd") || has("--workerd-only")) {
  try {
    results.workerd = await workerdAB();
  } catch (e) {
    results.workerd = { error: String(e && e.message ? e.message : e), fallbackNote: "workerd A/B unavailable; in-process numbers only stand" };
    process.exitCode = 1;
  }
}

results.sink = sink;
if (!replicaChecksOk) process.exitCode = 1;
console.log(JSON.stringify(results, null, 2));
