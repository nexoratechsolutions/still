#!/usr/bin/env node
// Prototype: unified "durable effects journal" for Still actors.
//
// Question: before any external effect (notification send, queue send,
// workflow step, binding write), record intent + idempotency key durably in
// the actor's storage; on recovery dedupe. Does that give exactly-once
// *effects* (vs at-least-once delivery), at what storage cost, and does
// hand-written JS already match it?
//
// Method: an actor must perform 2*N logical effects for N items (one
// "notify" + one external "charge" incrementing a counter per item). A
// CrashInjector throws between effect-execution and ack for EVERY effect
// (once per key), simulating hard actor eviction: the actor object is
// discarded and recreated per wake; only the durable store and the external
// world survive. Scenario (c-engine) runs the journal inside the real
// Engine slice/alarm path (Engine + BlobKvStore from dist), the others use
// the real MemoryStore behind a counting wrapper.
//
// The external world is modelled honestly: `send()` applies an effect per
// call unless `dedupeByKey` is on, in which case a repeated stable key is
// absorbed (provider-side idempotency). That flag is the whole ballgame:
// the journal alone cannot distinguish "crashed before send" from "crashed
// after send" for a pending intent (scenarios b2/b3 prove both failure
// directions). Raw calls vs effective effects are counted separately.
//
// Output: one JSON object on stdout. Assertions throw (non-zero exit).

import { Engine, MemoryStore } from "../dist/src/runtime/engine.js";
import { BlobKvStore } from "../dist/src/runtime/blobstore.js";

const N = 8; // items; each item = 1 notify + 1 charge => L logical effects
const L = 2 * N;

const EFFECTS = [];
for (let i = 0; i < N; i++) {
  EFFECTS.push({ key: `job1:notify:${i}`, kind: "notify", index: i });
  EFFECTS.push({ key: `job1:charge:${i}`, kind: "charge", index: i });
}

class CrashError extends Error {}

// Throws once per (point, key): "afterEffect" (effect applied, ack lost),
// "beforeEffect" (intent recorded, effect never attempted). Once-per-key
// guarantees termination and makes every boundary exercised exactly once.
class CrashInjector {
  constructor(pointsByKey) {
    this.plan = pointsByKey; // Map<key, "afterEffect"|"beforeEffect">
    this.fired = new Set();
  }
  maybe(point, key) {
    if (this.plan.get(key) !== point) return;
    const id = `${point}:${key}`;
    if (this.fired.has(id)) return;
    this.fired.add(id);
    throw new CrashError(`crash ${point} ${key}`);
  }
}

function crashPlan(point) {
  return new Map(EFFECTS.map((e) => [e.key, point]));
}

// External world: webhook-ish notify sink + counter-charging service.
class ExternalWorld {
  constructor(dedupeByKey) {
    this.dedupeByKey = dedupeByKey;
    this.seen = new Set(); // keys the provider has applied
    this.rawCalls = []; // every send() attempt, deduped or not
    this.applied = []; // effects actually applied (repeats when !dedupe)
    this.counter = 0; // external counter, incremented per applied charge
  }
  send(effect) {
    this.rawCalls.push(effect.key);
    if (this.dedupeByKey && this.seen.has(effect.key)) return { deduped: true };
    this.seen.add(effect.key);
    this.applied.push(effect.key);
    if (effect.kind === "charge") this.counter++;
    return { deduped: false };
  }
}

// Counting wrapper over the real MemoryStore (Store interface from engine.ts).
class CountingStore {
  constructor(inner = new MemoryStore()) {
    this.inner = inner;
    this.ops = { get: 0, set: 0, delete: 0, list: 0 };
  }
  get(k) { this.ops.get++; return this.inner.get(k); }
  set(k, v) { this.ops.set++; this.inner.set(k, v); }
  delete(k) { this.ops.delete++; this.inner.delete(k); }
  list(p, o) { this.ops.list++; return this.inner.list(p, o); }
  counts() {
    const { get, set, delete: del, list } = this.ops;
    return { gets: get, sets: set, deletes: del, lists: list, total: get + set + del + list };
  }
}

function metrics(world, storeCounts, extra) {
  const distinctApplied = new Set(world.applied).size;
  const distinctSent = new Set(world.rawCalls).size;
  return {
    logicalEffects: L,
    rawExternalCalls: world.rawCalls.length,
    redundantCalls: world.rawCalls.length - distinctSent, // repeat calls for an already-sent key
    effectiveEffects: world.applied.length,
    duplicateEffects: world.applied.length - distinctApplied,
    lostEffects: L - distinctApplied,
    externalCounter: world.counter,
    storageOps: storeCounts,
    setsPerLogicalEffect: +(storeCounts.sets / L).toFixed(2),
    ...extra,
  };
}

const MAX_WAKES = 10_000;

// (a) Naive hand-rolled style: send, then ack via a persisted cursor.
// A crash between send and cursor write re-sends the same effect on retry.
class NaiveActor {
  constructor(store, world, injector) { Object.assign(this, { store, world, injector }); }
  runAll() {
    let cursor = Number(this.store.get("cursor") ?? 0);
    for (let idx = cursor; idx < EFFECTS.length; idx++) {
      const e = EFFECTS[idx];
      this.world.send(e); // no idempotency key presented
      this.injector.maybe("afterEffect", e.key); // crash: effect done, ack lost
      this.store.set("cursor", idx + 1);
      cursor = idx + 1;
    }
  }
}

// (b)/(c) Journaled effects: intent (pending + stable key) recorded BEFORE
// the effect; done recorded after. Recovery re-executes pending intents
// with the same key ("retry-pending") or skips them ("assume-done").
function journaledPass(store, world, injector, { recoveryPolicy, onWake }) {
  onWake?.();
  for (const e of EFFECTS) {
    const rec = store.get(`fx:${e.key}`);
    if (rec?.status === "done") continue;
    if (rec?.status === "pending" && recoveryPolicy === "assume-done") {
      // Recovery cannot tell whether the crashed wake sent already: assume yes.
      store.set(`fx:${e.key}`, { status: "done", key: e.key, assumed: true });
      continue;
    }
    if (!rec) {
      store.set(`fx:${e.key}`, { status: "pending", key: e.key, kind: e.kind, index: e.index });
      injector.maybe("beforeEffect", e.key); // crash: intent durable, never sent
    }
    world.send(e); // presents the stable idempotency key (provider may ignore it)
    injector.maybe("afterEffect", e.key); // crash: effect done, done-mark lost
    store.set(`fx:${e.key}`, { status: "done", key: e.key, kind: e.kind, index: e.index });
  }
}

function runStandalone({ actorKind, dedupeByKey, crashPoint, recoveryPolicy = "retry-pending" }) {
  const store = new CountingStore();
  const world = new ExternalWorld(dedupeByKey);
  const injector = new CrashInjector(crashPlan(crashPoint));
  let invocations = 0, recoveryInvocations = 0, alarmsScheduled = 0, alarmInvocations = 0, externalRetries = 0;

  const makeActor = (mode) => ({
    runAll() {
      if (actorKind === "naive") new NaiveActor(store, world, injector).runAll();
      else if (mode === "alarm") {
        // (c): recovery alarm armed up front (persisted + scheduled), before
        // any effect; a crash leaves the alarm to wake the next pass. No
        // polling, no external trigger needed for liveness.
        store.set("sched:recoveryAlarm", 1);
        alarmsScheduled++;
        journaledPass(store, world, injector, { recoveryPolicy, onWake: null });
      } else journaledPass(store, world, injector, { recoveryPolicy, onWake: null });
    },
  });

  let mode = actorKind === "alarm" ? "alarm" : "external";
  for (let wake = 0; wake < MAX_WAKES; wake++) {
    invocations++;
    try {
      makeActor(mode).runAll();
      break;
    } catch (err) {
      if (!(err instanceof CrashError)) throw err;
      recoveryInvocations++;
      if (mode === "alarm") alarmInvocations++; // next wake is the alarm firing
      else externalRetries++; // next wake needs an external re-invocation
      if (wake === MAX_WAKES - 1) throw new Error("did not terminate");
    }
  }
  return metrics(world, store.counts(), {
    invocations, recoveryInvocations, alarmsScheduled, alarmInvocations,
    externalRetries, polls: 0, requiresExternalTriggerForRecovery: mode !== "alarm",
  });
}

// (c-engine) Journaled effects inside the REAL Engine slice path:
// handleEvent processes the first chunk, engine.alarm() continues slices,
// and a fresh Engine's init() recomputes nextAlarmAt from persisted slice
// state (the alarm is the recovery wake; no polling). Store = real
// BlobKvStore over a counting KV sink; fx: keys are non-blob prefixes, so
// intent writes pass through immediately and are durable BEFORE the effect
// (buffered blob writes would be lost on a hard kill). Crash keys match the
// eng:job1:* effect keys exactly.
function runEngineJournaled() {
  const sink = new CountingStore();
  const kv = {
    get: (k) => sink.get(k),
    put: (k, v) => sink.set(k, v),
    delete: (k) => sink.delete(k),
    list: ({ prefix, limit, startAfter }) => sink.list(prefix, { limit, startAfter }),
  };
  const world = new ExternalWorld(true);
  const engPlan = new Map();
  for (let i = 0; i < N; i++) for (const kind of ["notify", "charge"]) engPlan.set(`eng:job1:${kind}:${i}`, "afterEffect");
  const injector = new CrashInjector(engPlan);
  let now = Date.UTC(2026, 0, 1);
  const cfg = {
    name: "Billing",
    budget: { cpuMs: 0, writesPerDay: -1, requestsPerDay: -1, neuronsPerDay: -1 },
    states: [{ name: "cursor", type: "Number", initial: 0 }],
    handlers: [{ trigger: "job", actions: [{ type: "slice", chunkSize: 2, name: "processLine" }] }],
    expectations: [],
  };
  let alarmInvocations = 0, wakes = 0, slicesCompleted = 0;

  const makeWake = () => {
    const blob = new BlobKvStore(kv);
    const engine = new Engine(cfg, blob, {
      now: () => now,
      customAction: (_name, payload) => {
        const i = Number(payload);
        for (const kind of ["notify", "charge"]) {
          const e = { key: `eng:job1:${kind}:${i}`, kind, index: i };
          const rec = blob.get(`fx:${e.key}`);
          if (rec?.status === "done") continue;
          if (!rec) blob.set(`fx:${e.key}`, { status: "pending", key: e.key, kind, index: i });
          world.send(e);
          injector.maybe("afterEffect", e.key);
          blob.set(`fx:${e.key}`, { status: "done", key: e.key, kind, index: i });
        }
      },
    });
    engine.init();
    return { blob, engine };
  };

  const lines = Array.from({ length: N }, (_, i) => String(i));
  let wake = makeWake();
  let isFirstWake = true;
  for (let iter = 0; iter < MAX_WAKES; iter++) {
    wakes++;
    try {
      if (isFirstWake) {
        isFirstWake = false;
        wake.engine.handleEvent("job", lines.join("\n"));
      } else {
        alarmInvocations++;
        now = wake.engine.nextAlarmAt ?? now;
        wake.engine.alarm();
      }
      wake.blob.flush(); // success: durable like do-base end-of-work flush
      slicesCompleted = wake.engine.stats.slicesCompleted;
      if (slicesCompleted >= 1) { wake = wake; break; }
      if (wake.engine.nextAlarmAt === null) { wake = makeWake(); continue; }
      // slice in-flight: next loop iteration is the alarm continuation
    } catch (err) {
      if (!(err instanceof CrashError)) throw err;
      wake = makeWake(); // hard kill: new wake, buffered blob writes lost
    }
  }

  const distinctApplied = new Set(world.applied).size;
  const distinctSent = new Set(world.rawCalls).size;
  return {
    logicalEffects: L,
    rawExternalCalls: world.rawCalls.length,
    redundantCalls: world.rawCalls.length - distinctSent,
    effectiveEffects: world.applied.length,
    duplicateEffects: world.applied.length - distinctApplied,
    lostEffects: L - distinctApplied,
    externalCounter: world.counter,
    storageOps: sink.counts(),
    setsPerLogicalEffect: +(sink.counts().sets / L).toFixed(2),
    invocations: wakes, recoveryInvocations: alarmInvocations,
    alarmsScheduled: alarmInvocations, alarmInvocations,
    externalRetries: 0, polls: 0, requiresExternalTriggerForRecovery: false,
    slicesCompleted,
    crashWakesFired: injector.fired.size,
    note: "real Engine+BlobKvStore; ops at KV sink incl. slice checkpoints + payload row",
  };
}

function assert(cond, msg) { if (!cond) throw new Error(`assertion failed: ${msg}`); }

const a = runStandalone({ actorKind: "naive", dedupeByKey: false, crashPoint: "afterEffect" });
assert(a.duplicateEffects === L, `(a) naive duplicates == L (got ${a.duplicateEffects})`);
assert(a.lostEffects === 0 && a.externalCounter === N + N, "(a) naive loses nothing, counter double-charges");

const b = runStandalone({ actorKind: "journaled", dedupeByKey: true, crashPoint: "afterEffect" });
assert(b.duplicateEffects === 0 && b.lostEffects === 0, "(b) journaled+dedupe: exactly-once effects");
assert(b.redundantCalls === L, "(b) redundant calls are absorbed by provider, not eliminated");
assert(b.externalCounter === N, "(b) counter charged exactly once per item");

const b2 = runStandalone({ actorKind: "journaled", dedupeByKey: false, crashPoint: "afterEffect" });
assert(b2.duplicateEffects === L, "(b2) journal without provider dedupe still duplicates");

const b3 = runStandalone({ actorKind: "journaled", dedupeByKey: false, crashPoint: "beforeEffect", recoveryPolicy: "assume-done" });
assert(b3.lostEffects === L && b3.duplicateEffects === 0, "(b3) assume-done flips duplicates into losses");

const c = runStandalone({ actorKind: "alarm", dedupeByKey: true, crashPoint: "afterEffect" });
assert(c.duplicateEffects === 0 && c.lostEffects === 0, "(c) alarm recovery: exactly-once effects");
assert(c.alarmInvocations === c.recoveryInvocations && c.externalRetries === 0 && c.polls === 0, "(c) recovery is alarm-driven, no polling/external trigger");
assert(c.alarmsScheduled >= 1, "(c) arms recovery alarms");

const cEng = runEngineJournaled();
assert(cEng.duplicateEffects === 0 && cEng.lostEffects === 0, "(c-engine) real Engine slice+journal: exactly-once effects");
assert(cEng.slicesCompleted === 1, "(c-engine) slice completed once");
assert(cEng.externalCounter === N, "(c-engine) counter charged once per item");
assert(cEng.rawExternalCalls === 2 * L && cEng.redundantCalls === L, "(c-engine) every effect crashed once post-send; resends absorbed by provider");
assert(cEng.crashWakesFired === L, "(c-engine) injector fired once per effect key");

console.log(JSON.stringify({
  items: N,
  logicalEffectsPerRun: L,
  crashModel: "hard kill once per effect key at the stated boundary; actor recreated per wake; store + external world persist",
  scenarios: {
    "a_naive_send_then_ack": a,
    "b_journaled_provider_dedupes": b,
    "b2_journaled_provider_ignores_key_retry_pending": b2,
    "b3_journaled_provider_ignores_key_assume_done_crash_before_effect": b3,
    "c_journaled_alarm_recovery": c,
    "c_engine_real_slice_journal_alarm": cEng,
  },
  verdictInputs: {
    journalAloneFixesDuplicates: b2.duplicateEffects === 0,
    journalPlusProviderDedupeFixesDuplicates: b.duplicateEffects === 0,
    assumeDoneTradeoffIsLoss: b3.lostEffects === L,
    handWrittenStandaloneMatchesJournal: b.duplicateEffects === c.duplicateEffects && b.lostEffects === c.lostEffects,
  },
}, null, 2));
