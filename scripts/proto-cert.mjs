#!/usr/bin/env node
/**
 * proto-cert.mjs — Still COST CERTIFICATE prototype.
 *
 * Static analyzer over the real parser AST (dist/src/index.js: parse, analyze,
 * toActorConfig) + runtime validation: the real Engine (+ real BlobKvStore over
 * a counting KV) is driven for a simulated 30 days under a fake clock with
 * adversarial-but-legal event streams, and every emitted per-day bound is
 * checked to upper-bound the measured per-day maxima.
 *
 * Precondition: `npm run build` has produced dist/. Run: node scripts/proto-cert.mjs
 * Output: single JSON document on stdout. Exit 0 on successful run (verdicts are
 * fields inside the JSON, not the exit code).
 *
 * Platform-row model (see docs/PROTO-CERT.md for citations):
 *  - 1 accepted event = 1 Worker request + 1 DO request; 1 alarm firing = 1 DO request.
 *  - Production DO storage = BlobKvStore: state/exp/meta/alarm/budget keys coalesce
 *    into ONE blob row per unit of work (event/alarm) at flush; notification rows,
 *    slice payload/cursor rows and AI-cache rows are direct puts (1 row written each);
 *    deletes count as rows written; each setAlarm()/deleteAlarm() = 1 row written.
 *  - Cold wake (new Engine+BlobKvStore per unit in the sim) reads the blob row once
 *    (1 row read / unit) plus direct gets for slice payload/cursor and AI cache.
 */
import { parse, analyze, toActorConfig, costReportFor, Engine, MemoryStore, BlobKvStore, estimateNeuronsDefault, MAX_EVENT_BYTES, phiAccrual, phiThresholds, parseDueText, createSliceImpl } from "../dist/src/index.js";
import { aiFallbackPayload } from "../dist/src/runtime/ai.js";
import { applyParsedImpl } from "../dist/src/runtime/parseDue.js";
import { createDerivedImpl } from "../dist/src/runtime/derived.js";
import { createAggEngineImpl } from "../dist/src/runtime/aggregate.js";

const DAY = 86_400_000;
// Start at today's UTC midnight: BlobKvStore.pruneOldBudgetKeys() compares
// budget day-keys against the REAL wall clock (Date.now()-2d), so a fake start
// far in the past would prune the sim's budget keys (probe-found artifact;
// production engine clock == wall clock, so this is sim-only). See failure F3.
const T0 = Math.floor(Date.now() / DAY) * DAY;
const HORIZON = T0 + 30 * DAY;
const SLICE_ASSUMED_MAX_ITEMS = 10_000; // scenario parameter (declared in cert)
const QUEUE_MAX_RETRIES = 3; // platform default (no max_retries emitted by compiler); see queues pricing doc
const INSTANCES = { Sentinel: 10, Counter: 1, Slicer: 1, QueueWorker: 1, Invoice: 5, PhiWatch: 1 };

const PROGRAM_SRC = `
actor Sentinel {
  budget cpu 8ms, writes 2000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else suspect after 3m alert after 10m escalate [owner];
}
actor Counter {
  budget cpu 8ms, requests 100000/day, writes 100000/day;
  state count: Number = 0;
  derived double: Number = count * 2;
  on ping -> state.count = count + 1;
  expect ping every 1s else alert after 10s escalate [owner];
}
actor Slicer {
  budget cpu 8ms, requests 100/day, writes 100000/day;
  on bulk(e) -> slice 100 run processLine;
}
actor QueueWorker {
  budget cpu 8ms, requests 5000/day, writes 5000/day;
  uses queue JOBS dlq JOBS_DLQ;
  state jobs: Number = 0;
  on queue(JOBS) -> state.jobs = jobs + 1;
}
actor Invoice {
  budget cpu 8ms, neurons 200, writes 60/day, requests 100/day;
  state amount: Number = 0;
  state due: Time = 0;
  state paid: Bool = false;
  on email(e) -> parse-due;
  expect paid by due else remind [due-3d, due, due+7d] until proof(receipt matches amount);
}
actor PhiWatch {
  budget cpu 8ms, requests 200000/day, writes 200000/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else suspect phi 2.0 alert phi 4.0 escalate [owner];
}
`;

// Cloudflare plan limits, verified against primary docs on 2026-12-12 (see PROTO-CERT.md).
const PLAN_LIMITS = {
  asOf: "2026-12-12",
  free: {
    workersRequestsPerDay: 100_000,
    doRequestsPerDay: 100_000, // includes alarm invocations
    doRowsReadPerDay: 5_000_000,
    doRowsWrittenPerDay: 100_000, // each setAlarm() = 1 row written; deletes count
    queueOpsPerDay: 10_000, // 1 op per 64KB written/read/deleted; ~3 ops per delivered message
    neuronsPerDay: 10_000, // free allocation; exceeding fails on Free plan
    workflowsStepsPerDay: 3_000,
  },
  paidMonthlyIncluded: {
    workersRequests: 10_000_000, pricePerMillionBeyond: 0.3,
    doRequests: 1_000_000, doRequestPricePerMillion: 0.15,
    doRowsRead: 25_000_000_000, doRowsReadPricePerMillion: 0.001,
    doRowsWritten: 50_000_000, doRowsWrittenPricePerMillion: 1.0,
    queueOps: 1_000_000, queueOpsPricePerMillion: 0.4,
    neuronsPerDayFreeAlloc: 10_000, neuronsPricePer1000Beyond: 0.011,
  },
  sources: [
    "https://developers.cloudflare.com/durable-objects/platform/pricing/",
    "https://developers.cloudflare.com/workers/platform/pricing/",
    "https://developers.cloudflare.com/queues/platform/pricing/",
    "https://developers.cloudflare.com/workers-ai/platform/pricing/",
  ],
};

// ---------------------------------------------------------------------------
// Engine AIMD slice chunking, replicated statically (engine.ts stepSlice):
// want = min(nextChunk ?? chunk, 4*chunk); nextChunk = clamp(floor(done*1.25), chunk, 4*chunk)
// ---------------------------------------------------------------------------
function aimdChunks(nItems, chunk) {
  if (nItems <= 0) return 1; // empty payload completes in the accepting invocation
  let idx = 0, chunks = 0, nextChunk = null;
  while (idx < nItems) {
    const want = Math.min(nextChunk ?? chunk, chunk * 4);
    const take = Math.min(want, nItems - idx);
    idx += take; chunks++;
    nextChunk = Math.max(chunk, Math.min(chunk * 4, Math.floor(take * 1.25) || chunk));
  }
  return chunks;
}
function ceilDiv(a, b) { return Math.floor((a + b - 1) / b); }

// ---------------------------------------------------------------------------
// Static certificate
// ---------------------------------------------------------------------------
function certifyActor(actor, config) {
  const B = actor.budget;
  const reqBound = B.requestsPerDay ?? null;
  const writesBound = B.writesPerDay ?? null;
  const neuronsBound = B.neuronsPerDay ?? null;
  const stateNames = new Set(actor.states.map((s) => s.name));
  const hasAmount = stateNames.has("amount"), hasDue = stateNames.has("due");

  // Per-handler action census from the AST. maxWrites counts data-dependent
  // parse-due writes at their branch maximum; minWrites counts only writes
  // guaranteed on every successful event (set/mark always execute; parse-due
  // can legitimately write 0 on mismatch/no-parse).
  let maxWritesPerEvent = 0, minWritesPerEvent = Infinity, maxNotifActionsPerEvent = 0;
  let hasParseDue = false, hasRunHook = false;
  const sliceActions = [];
  const queueHandlers = [];
  for (const h of actor.handlers) {
    let wMax = 0, wMin = 0, n = 0;
    for (const a of h.actions) {
      if (a.kind === "set" || a.kind === "setNow" || a.kind === "mark") { wMax++; wMin++; }
      else if (a.kind === "parseDue") {
        hasParseDue = true;
        const deadline = actor.expectations.find((e) => e.kind === "deadline");
        const paidField = deadline ? deadline.conditionField : stateNames.has("paid") ? "paid" : undefined;
        // applyParsed branches: proof=1 write; first-set=(amount)+(due?); mismatch=0
        wMax += paidField && hasAmount ? (hasDue ? 2 : 1) : (hasAmount ? 1 : 0) + (hasDue ? 1 : 0);
      } else if (a.kind === "alert" || a.kind === "log") n++;
      else if (a.kind === "run") hasRunHook = true;
      else if (a.kind === "slice") sliceActions.push({ trigger: h.trigger, name: a.name, chunkSize: a.chunkSize, via: a.via ?? null });
    }
    maxWritesPerEvent = Math.max(maxWritesPerEvent, wMax);
    minWritesPerEvent = Math.min(minWritesPerEvent, wMin);
    maxNotifActionsPerEvent = Math.max(maxNotifActionsPerEvent, n);
    if (h.trigger === "queue") queueHandlers.push({ binding: h.arg ?? null });
  }
  if (!isFinite(minWritesPerEvent)) minWritesPerEvent = 0;

  // Accepted events/day: requests budget if finite; else writes budget / min writes per event.
  let acceptedBound = null;
  const acceptCandidates = [];
  if (reqBound !== null) acceptCandidates.push(reqBound);
  if (writesBound !== null && minWritesPerEvent > 0) acceptCandidates.push(Math.floor(writesBound / minWritesPerEvent));
  if (acceptCandidates.length) acceptedBound = Math.min(...acceptCandidates);

  const intervalExps = actor.expectations.filter((e) => e.kind === "interval");
  const deadlineExps = actor.expectations.filter((e) => e.kind === "deadline");

  // Expected (healthy-cadence) events/day from expectation cadences.
  let expectedEvents = null;
  {
    const seenTriggers = new Set();
    let sum = 0, any = false;
    for (const e of intervalExps) {
      if (seenTriggers.has(e.event)) continue;
      seenTriggers.add(e.event);
      sum += DAY / e.everyMs; any = true;
    }
    if (any) expectedEvents = sum;
  }

  // Interval alarm bound. Two independent sound arguments; take the min:
  //  (a) per-base generation: each distinct base (creation + each fed event) generates
  //      at most `stages` non-refire firings (its suspect deadline fires useless XOR
  //      suspect stage fires; alert only after suspect — see PROTO-CERT.md §3).
  //      Refires are time-bounded: <= DAY/afterMs + 1. Slack +4 for day-boundary carryover.
  //  (b) two-gap (fixed thresholds only): any two consecutive inter-firing gaps sum to
  //      >= g = min(suspect, after-suspect, after), because a useless firing is followed
  //      by a deadline computed from a base newer than the previous firing's base.
  //      Hence firings/day <= 2*DAY/g + 4.
  let intervalAlarmBound = 0, intervalAlarmBoundMethod = [];
  let expectedAlarms = null;
  for (const e of intervalExps) {
    const stages = e.suspectAfterMs !== undefined || e.phi ? 2 : 1;
    const refires = Math.floor(DAY / e.afterMs) + 1;
    const perBase = acceptedBound !== null ? stages * (acceptedBound + 1) + refires + 4 : null;
    let twoGap = null;
    if (!e.phi) {
      const gaps = [e.afterMs];
      if (e.suspectAfterMs !== undefined) gaps.push(e.suspectAfterMs, e.afterMs - e.suspectAfterMs);
      const g = Math.min(...gaps);
      twoGap = Math.floor((2 * DAY) / g) + 4;
    }
    const bound = perBase !== null && twoGap !== null ? Math.min(perBase, twoGap) : perBase ?? twoGap;
    intervalAlarmBoundMethod.push({ event: e.event, stages, perBaseBound: perBase, twoGapBound: twoGap, chosen: bound, afterMs: e.afterMs, suspectAfterMs: e.suspectAfterMs ?? null, phi: e.phi ?? null });
    intervalAlarmBound = bound === null ? null : intervalAlarmBound + bound;
    // Healthy-cadence expected alarms (regular pings): platform keep-early spacing ~ minStage-every.
    if (!e.phi && expectedAlarms === null) {
      const minStage = e.suspectAfterMs ?? e.afterMs;
      const spacing = minStage > e.everyMs ? minStage - e.everyMs : e.everyMs;
      expectedAlarms = Math.round(DAY / spacing);
    }
  }

  // Deadline alarm bound.
  let deadlineAlarmBound = 0; const deadlineInfo = [];
  for (const e of deadlineExps) {
    const R = e.reminders.length;
    // Who can write the by-field (due)?
    let genericWriter = false, parseDueWriter = false;
    for (const h of actor.handlers) {
      for (const a of h.actions) {
        if ((a.kind === "set" || a.kind === "setNow" || a.kind === "mark") && a.field === e.byField) genericWriter = true;
        if (a.kind === "parseDue") parseDueWriter = true;
        if (a.kind === "run" || a.kind === "slice") genericWriter = true; // hook could setField(byField)
      }
    }
    let bound, method;
    if (parseDueWriter && !genericWriter) {
      // due is set only by parse-due: day-granular dates (ISO/DD/MM/YYYY/month-name),
      // firedOffsets never reset (engine alarm()), so useful firings <= R per instance
      // lifetime and <= R/day; useless later-chain spacings >= 1 day => <= 2/day + slack.
      bound = R + 3; method = "parse-due-only by-field: <=R useful/day + <=2 useless/day (day-granular dues) +1 slack";
    } else {
      bound = acceptedBound !== null ? (R + 1) * (acceptedBound + 1) : null;
      method = "generic by-field writers: <=(R+1) firings per due-setting event (loose)";
    }
    deadlineInfo.push({ conditionField: e.conditionField, byField: e.byField, reminders: R, boundPerDay: bound, method });
    deadlineAlarmBound = bound === null ? null : deadlineAlarmBound + bound;
  }

  // Slice bounds.
  const sliceInfo = sliceActions.map((s) => {
    const chunksAssumed = aimdChunks(SLICE_ASSUMED_MAX_ITEMS, s.chunkSize);
    const chunksNoGrowth = ceilDiv(SLICE_ASSUMED_MAX_ITEMS, s.chunkSize);
    const chunksAbsolute = aimdChunks(MAX_EVENT_BYTES, s.chunkSize); // max items in an 8MiB payload (1 byte/item lines)
    return {
      ...s, assumedMaxItemsPerJob: SLICE_ASSUMED_MAX_ITEMS,
      chunksPerJobAimdBound: chunksAssumed, chunksPerJobNoGrowthBound: chunksNoGrowth,
      chunksPerJobAbsoluteMaxItems: chunksAbsolute,
      continuationsPerJob: Math.max(0, chunksAssumed - 1),
    };
  });
  const jobsBound = acceptedBound; // each slice job starts with 1 accepted event
  let sliceAlarmBound = null;
  if (sliceInfo.length && jobsBound !== null) {
    sliceAlarmBound = sliceInfo.reduce((sum, s) => sum + jobsBound * s.continuationsPerJob, 0);
  }

  let alarmsBound = null;
  if (intervalAlarmBound !== null && deadlineAlarmBound !== null && (sliceInfo.length === 0 || sliceAlarmBound !== null)) {
    alarmsBound = intervalAlarmBound + deadlineAlarmBound + (sliceAlarmBound ?? 0) + 2; // +2 boundary slack
  }

  // Notifications/day.
  const escalateCopies = intervalExps.some((e) => e.escalateTo.length > 0) ? 1 : 0;
  let notifBound = null;
  {
    const parts = {};
    // Interval notifications: min(alarm-based, per-base generation bounds).
    // Per base: <=1 suspect + <=(1+escalate) first-alert notifications; refires
    // are time-bounded (<= DAY/afterMs + 1 per expectation, 1 notification each).
    let intervalNotifPerBase = null;
    if (acceptedBound !== null) {
      intervalNotifPerBase = 0;
      for (const e of intervalExps) {
        const stages = e.suspectAfterMs !== undefined || e.phi ? 2 : 1;
        const esc = e.escalateTo.length > 0 ? 1 : 0;
        intervalNotifPerBase += (acceptedBound + 1) * ((stages === 2 ? 1 : 0) + 1 + esc) + Math.floor(DAY / e.afterMs) + 1;
      }
    }
    const intervalNotifByAlarms = intervalAlarmBound !== null ? intervalAlarmBound * (1 + escalateCopies) : null;
    parts.interval = intervalNotifByAlarms !== null && intervalNotifPerBase !== null ? Math.min(intervalNotifByAlarms, intervalNotifPerBase)
      : intervalNotifByAlarms ?? intervalNotifPerBase;
    parts.deadline = deadlineExps.length ? deadlineExps.reduce((s, e) => s + e.reminders.length, 0) * (deadlineInfo.every((d) => d.method.startsWith("parse-due-only")) ? 1 : (acceptedBound ?? 0) + 1) : 0;
    parts.handlerActions = acceptedBound !== null ? acceptedBound * maxNotifActionsPerEvent : null;
    parts.sliceCompletionAndSupersede = sliceInfo.length && jobsBound !== null ? jobsBound * 2 : sliceInfo.length ? null : 0;
    const vals = Object.values(parts);
    notifBound = vals.every((v) => v !== null) ? vals.reduce((a, b) => a + b, 0) : null;
    var notifParts = parts;
  }

  // AI attempts bounded by neuron budget / min per-call charge of the default estimator.
  const minNeuronEstimate = estimateNeuronsDefault("");
  const aiAttemptsBound = hasParseDue ? (neuronsBound !== null ? Math.floor(neuronsBound / minNeuronEstimate) : acceptedBound) : 0;

  // Rows written/day (steady state; one-time init/migration reported separately).
  let rowsWrittenBound = null;
  const unitsBound = acceptedBound !== null && alarmsBound !== null ? acceptedBound + alarmsBound : null;
  {
    const blobRows = unitsBound;
    // setAlarm rows: <=1 per alarm firing (resync after consumed alarm) + 1 per slice job
    // (first-chunk sync) + 1 per due-changing event for generic deadline writers; +2 slack.
    const genericDeadline = deadlineInfo.some((d) => !d.method.startsWith("parse-due-only"));
    const setAlarmRows = alarmsBound !== null ? alarmsBound + (sliceInfo.length && jobsBound !== null ? jobsBound : 0) + (genericDeadline && acceptedBound !== null ? acceptedBound : 0) + 2 : null;
    const notifRows = notifBound !== null ? 2 * notifBound : null; // put + retention-evict delete (worst case)
    let sliceRows = 0;
    if (sliceInfo.length && jobsBound !== null) {
      sliceRows = sliceInfo.reduce((sum, s) => sum + jobsBound * (1 + Math.ceil(SLICE_ASSUMED_MAX_ITEMS / 16) + s.chunksPerJobAimdBound + 1), 0);
    }
    const aiCacheRows = aiAttemptsBound ?? null;
    const parts = { blob: blobRows, setAlarm: setAlarmRows, notificationsPutPlusEvictDelete: notifRows, slicePayloadAndCursor: sliceInfo.length ? sliceRows : 0, aiCachePuts: aiCacheRows };
    rowsWrittenBound = Object.values(parts).every((v) => v !== null) ? Object.values(parts).reduce((a, b) => a + b, 0) : null;
    var rowsParts = parts;
  }

  // Rows read/day (cold wake per unit of work — the worst case; warm wakes read less).
  let rowsReadBound = null;
  {
    // Per slice job: accepting event may load prior slice row (cursor+payload gets),
    // each continuation loads cursor+payload, and the completing alarm reloads both
    // after stepSlice evicts the in-memory payload (engine.ts sliceCache.delete).
    const sliceGetsPerJob = sliceInfo.length ? sliceInfo.reduce((s, x) => s + (2 * x.chunksPerJobAimdBound + 2), 0) : 0;
    const parts = {
      blobPerColdUnit: unitsBound,
      sliceCursorAndPayloadGets: sliceInfo.length && jobsBound !== null ? jobsBound * sliceGetsPerJob : 0,
      aiCacheGets: aiAttemptsBound,
    };
    rowsReadBound = Object.values(parts).every((v) => v !== null) ? Object.values(parts).reduce((a, b) => a + b, 0) : null;
    var rowsReadParts = parts;
  }

  const logicalWritesBound = acceptedBound !== null ? Math.min(acceptedBound * maxWritesPerEvent + (hasRunHook || sliceInfo.length ? 0 : 0), writesBound ?? Infinity) : null;

  const queue = queueHandlers.length ? {
    handlers: queueHandlers,
    opsPerAcceptedMessage: 3, // write+read+delete per 64KB chunk (docs formula)
    opsPerRejectedMessage: 3 + QUEUE_MAX_RETRIES + 1, // +retry reads + DLQ write
    maxRetriesAssumed: QUEUE_MAX_RETRIES,
    boundAtOfferedEqualsAcceptedBound: acceptedBound !== null ? 3 * acceptedBound : null,
    boundPerDayFormula: "3*min(offered,acceptedBound) + 7*max(0,offered-acceptedBound); offered is an external parameter (unbounded under flood)",
  } : null;

  const oneTimeRowsWritten = 2 * (actor.states.length + actor.expectations.length) + 2;

  return {
    actor: actor.name,
    budget: { requestsPerDay: reqBound, writesPerDay: writesBound, neuronsPerDay: neuronsBound, cpuMs: B.cpuMs ?? null },
    acceptedEventsPerDayBound: acceptedBound,
    expectedEventsPerDay: expectedEvents,
    alarmsPerDayBound: alarmsBound,
    expectedAlarmsPerDay: expectedAlarms,
    doInvocationsPerDayBound: unitsBound,
    workerRequestsPerDayBound: acceptedBound,
    notificationsPerDayBound: notifBound,
    logicalWritesPerDayBound: logicalWritesBound === Infinity ? null : logicalWritesBound,
    rowsWrittenPerDayBound: rowsWrittenBound,
    rowsReadPerDayBound: rowsReadBound,
    neuronsPerDayBound: hasParseDue ? neuronsBound : 0,
    queueOps: queue,
    oneTimeRowsWrittenBoundPerInstance: oneTimeRowsWritten,
    boundsDetail: {
      intervalAlarm: intervalAlarmBoundMethod,
      deadlineAlarm: deadlineInfo,
      slice: sliceInfo,
      sliceJobsPerDayBound: sliceInfo.length ? jobsBound : null,
      notificationsParts: notifParts,
      rowsWrittenParts: rowsParts,
      rowsReadParts: rowsReadParts,
      maxWritesPerEvent: maxWritesPerEvent,
      maxNotifActionsPerEvent: maxNotifActionsPerEvent,
      aiAttemptsPerDayBound: aiAttemptsBound,
      minNeuronEstimateDefault: minNeuronEstimate,
      offeredAttemptsAdjustment: "rows bounds are evaluated at offered=acceptedBound; each additional offered (rejected) attempt adds <=1 row read and <=1 row written (cold wake + possible alarm sync) — see validation atActualOffered",
    },
    conditions: [
      ...(sliceInfo.length ? ["slice chunk bound assumes every chunk invocation completes its AIMD want without throwing (see failure F1)"] : []),
      ...(hasParseDue ? ["neuron bound caps the ESTIMATED charge (pre-call gate); true billed neurons can exceed the estimate (see failure F2)"] : []),
      ...(hasRunHook ? ["run hooks present: hook writes are uncertifiable statically beyond the writes budget enforced via engine.setField"] : []),
      "bounds cover ADMITTED load only (accepted events <= budget); rejected/flood attempts still bill platform invocations (failure F4)",
      "cpu-exceeded log notifications (<=1/event with slow hooks) excluded from notification bound (failure F8)",
    ],
  };
}

// ---------------------------------------------------------------------------
// Runtime simulator: real Engine + real BlobKvStore over a counting KV,
// cold Engine per unit of work (worst-case reads), platform alarm model
// replicating do-base syncAlarm keep-early quantization.
// ---------------------------------------------------------------------------
class CountingKv {
  constructor() { this.map = new Map(); this.reads = 0; this.writes = 0; this.deletes = 0; }
  get(k) { const v = this.map.get(k); if (v !== undefined) this.reads++; return v; }
  put(k, v) { this.writes++; this.map.set(k, v); }
  delete(k) { this.writes++; this.deletes++; this.map.delete(k); }
  list({ prefix, startAfter, limit }) {
    let out = [...this.map.entries()].filter(([k]) => k.startsWith(prefix) && (startAfter === undefined || k > startAfter)).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    if (limit !== undefined) out = out.slice(0, limit);
    this.reads += out.length;
    return out;
  }
}
function emptyBucket() {
  return { offered: 0, accepted: 0, rejected: 0, alarms: 0, notifications: 0, rowsWritten: 0, rowsRead: 0, setAlarmRows: 0, sliceHookCalls: 0, sliceChunks: 0, neuronsCharged: 0, aiModelCalls: 0, queueOpsModeled: 0 };
}
class Sim {
  constructor(config, { hook = null } = {}) {
    this.config = config; this.kv = new CountingKv(); this.now = T0;
    this.platformAlarm = null; this.platformSet = false;
    this.buckets = Array.from({ length: 30 }, emptyBucket);
    this.hookImpl = hook; this.hookCallsUnit = 0;
    this.fresh(); this.syncAlarm(); this.blob.flush();
    // attribute init rows to day 0
    this.buckets[0].rowsWritten += this.kv.writes; this.buckets[0].rowsRead += this.kv.reads;
    this._snapReads = this.kv.reads; this._snapWrites = this.kv.writes;
  }
  dayIdx(t) { const d = Math.floor((t - T0) / DAY); return d < 0 ? 0 : d > 29 ? 29 : d; }
  bucketAt(t) { return this.buckets[this.dayIdx(t)]; }
  fresh() {
    this.blob = new BlobKvStore(this.kv);
    this.engine = new Engine(this.config, this.blob, {
      phiImpl: { phiAccrual, phiThresholds },
      parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(),
      sliceImplFactory: createSliceImpl,
      now: () => this.now,
      customAction: (name, payload) => { this.hookCallsUnit++; if (this.hookImpl) return this.hookImpl(name, payload); },
    });
    this.engine.init(); this.blob.flush();
  }
  syncAlarm() {
    const next = this.engine.nextAlarmAt;
    if (this.platformSet && this.platformAlarm === next) return;
    if (next !== null && this.platformSet && this.platformAlarm !== null && this.platformAlarm <= next) return; // keep-early (do-base)
    if (next === null && this.platformSet && this.platformAlarm === null) return;
    this.kv.writes++; // modeled setAlarm/deleteAlarm row
    this._setAlarmUnit = (this._setAlarmUnit ?? 0) + 1;
    this.platformAlarm = next; this.platformSet = true;
    if (next !== null) this.blob.set("alarm:next", next);
  }
  _snapshot() { this._snapReads = this.kv.reads; this._snapWrites = this.kv.writes; this._setAlarmUnit = 0; this.hookCallsUnit = 0; }
  _record(t, extra = {}) {
    const b = this.bucketAt(t);
    b.rowsRead += this.kv.reads - this._snapReads;
    b.rowsWritten += this.kv.writes - this._snapWrites;
    b.setAlarmRows += this._setAlarmUnit ?? 0;
    b.sliceHookCalls += this.hookCallsUnit;
    if (this.hookCallsUnit > 0 && extra.sliceChunkUnit) b.sliceChunks += 1;
    for (const k of ["offered", "accepted", "rejected", "alarms", "notifications", "neuronsCharged", "aiModelCalls"]) if (extra[k]) b[k] += extra[k];
  }
  fireAlarms(upto, inclusive = true) {
    let guard = 0;
    while (this.platformSet && this.platformAlarm !== null && (this.platformAlarm < upto || (inclusive && this.platformAlarm === upto))) {
      if (++guard > 4_000_000) throw new Error(`alarm loop guard tripped at ${this.platformAlarm} (actor ${this.config.name})`);
      const ft = this.platformAlarm;
      this.now = ft; this._snapshot();
      this.fresh();
      this.platformAlarm = null; // consumed by firing
      const fired = this.engine.alarm();
      this.blob.flush(); this.syncAlarm(); this.blob.flush();
      this._record(ft, { alarms: 1, notifications: fired.length, sliceChunkUnit: this.hookCallsUnit > 0 });
    }
  }
  event(trigger, payload, t) {
    this.fireAlarms(t, true);
    this.now = t; this._snapshot();
    this.fresh();
    const r = this.engine.handleEvent(trigger, payload);
    this.blob.flush(); this.syncAlarm(); this.blob.flush();
    this._record(t, { offered: 1, accepted: r.ok ? 1 : 0, rejected: r.ok ? 0 : 1, notifications: r.notifications.length, sliceChunkUnit: this.hookCallsUnit > 0 });
    this.fireAlarms(t, true);
    return r;
  }
  async aiEvent(text, t, runModel) {
    this.fireAlarms(t, true);
    this.now = t; this._snapshot();
    this.fresh();
    let spent = 0, calls = 0;
    const deps = {
      runModel: async (p) => { calls++; return runModel(p); },
      spendNeurons: (n) => { this.engine.spendNeurons(n); spent += n; },
      getCached: (k) => this.blob.get(k),
      putCached: (k, v) => this.blob.set(k, v),
    };
    let payload2;
    try {
      payload2 = await aiFallbackPayload(text, deps);
    } catch (e) {
      this.blob.flush(); this.syncAlarm(); this.blob.flush();
      if (/neurons budget/.test(e.message)) {
        this._record(t, { offered: 1, rejected: 1, neuronsCharged: spent, aiModelCalls: calls });
        return { ok: false, error: e.message };
      }
      throw e;
    }
    const r = this.engine.handleEvent("email", payload2);
    this.blob.flush(); this.syncAlarm(); this.blob.flush();
    this._record(t, { offered: 1, accepted: r.ok ? 1 : 0, rejected: r.ok ? 0 : 1, notifications: r.notifications.length, neuronsCharged: spent, aiModelCalls: calls });
    this.fireAlarms(t, true);
    return r;
  }
  finish() { this.fireAlarms(HORIZON, false); }
}
function maxBucket(buckets, key) {
  let best = -1, bestDay = -1;
  buckets.forEach((b, i) => { if (b[key] > best) { best = b[key]; bestDay = i; } });
  return { value: best, day: bestDay };
}

// ---------------------------------------------------------------------------
// Adversarial-but-legal timelines (per actor; budgets cap accepted counts)
// ---------------------------------------------------------------------------
function sentinelTimeline() {
  const ev = [];
  const ping = (t) => ev.push({ t, trigger: "ping", payload: "" });
  for (let t = T0; t < T0 + 3 * DAY; t += 60_000) ping(t); // days0-2 healthy 1/min
  const d6 = T0 + 6 * DAY; // day6 grid: ping every suspect/2 (90s) -> min-spacing useless firings
  for (let t = d6 + 45_000; t < d6 + DAY; t += 90_000) ping(t);
  let t = T0 + 7 * DAY; // day7 cycles: ping, ping+1ms, silence past alert
  while (t + 700_000 < T0 + 8 * DAY) { ping(t); ping(t + 1); t += 601_000; ev.push({ alarmTo: t }); }
  const d8 = T0 + 8 * DAY; // day8 burst to requests budget
  for (let i = 0; i < 1500; i++) ping(d8 + i);
  for (let d = 9; d < 30; d++) ping(T0 + d * DAY + 43_200_000); // sparse noon ping
  return ev;
}
function counterTimeline() {
  const ev = [];
  const ping = (t) => ev.push({ t, trigger: "ping", payload: "" });
  for (let t = T0; t < T0 + 3 * DAY; t += 1000) ping(t); // days0-2 healthy 1/s
  const d4 = T0 + 4 * DAY; // day4 grid every after/2 (5s)
  for (let t = d4 + 2500; t < d4 + DAY; t += 5000) ping(t);
  const d5 = T0 + 5 * DAY; // day5 burst to requests+writes budgets (100k in 100s)
  for (let i = 0; i < 100_000; i++) ping(d5 + i);
  return ev; // days3,6-29 silent (refire storm bucketed)
}
function slicerTimeline(payload10k) {
  const ev = [];
  ev.push({ t: T0 + 60_000, trigger: "bulk", payload: payload10k }); // day0: 1 job
  const d1 = T0 + DAY;
  for (let j = 0; j < 100; j++) ev.push({ t: d1 + j * 600_000, trigger: "bulk", payload: payload10k }); // day1: 100 jobs (requests cap)
  const small = Array.from({ length: 250 }, (_, i) => "s" + i).join("\n");
  ev.push({ t: T0 + 2 * DAY + 60_000, trigger: "bulk", payload: small });
  ev.push({ t: T0 + 3 * DAY + 60_000, trigger: "bulk", payload: "" }); // empty job
  const med = Array.from({ length: 1000 }, (_, i) => "m" + i).join("\n");
  for (let d = 4; d < 30; d++) ev.push({ t: T0 + d * DAY + 60_000, trigger: "bulk", payload: med });
  return ev;
}
function queueTimeline() {
  const ev = [];
  const msg = (t, i) => ev.push({ t, trigger: "queue", payload: JSON.stringify({ instance: "default", body: "job" + i }) });
  for (let i = 0; i < 3000; i++) msg(T0 + i * 10, i); // day0
  const d1 = T0 + DAY;
  for (let i = 0; i < 6000; i++) msg(d1 + i, i); // day1: 5000 accepted + 1000 rejected (retry+DLQ modeled)
  for (let d = 2; d < 30; d++) for (let i = 0; i < 100; i++) msg(T0 + d * DAY + i * 800_000, i);
  return ev;
}
function phiTimeline() {
  const ev = [];
  const ping = (t) => ev.push({ t, trigger: "ping", payload: "" });
  let seed = 42; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  let t = T0;
  for (let i = 0; i < 4320; i++) { ping(Math.round(t)); t += 60_000 + (rnd() - 0.5) * 20_000; } // days0-2 jittered 1/min
  const d3 = T0 + 3 * DAY; // day3: 1ms grid to 200k requests budget (uniform intervals -> tiny phi thresholds)
  for (let i = 0; i < 200_000; i++) ping(d3 + i);
  let tc = T0 + 4 * DAY; // day4: pair cycles (ping,ping+1ms,wait past thresholds)
  for (let c = 0; c < 5000; c++) { ping(tc); ping(tc + 1); tc += 13; ev.push({ alarmTo: tc }); }
  // day5: adaptive retrain-gated cycles maximizing stage firings/notifications.
  // Train 25 pings at 1ms (uniform tiny intervals -> tiny phi thresholds), then
  // repeat: ping, wait just past the CURRENT alert threshold (recomputed from
  // the last-20 interval history exactly as the engine does), ping, ... until
  // the required wait drifts large, then retrain. Each cycle yields a suspect
  // and an alert (+escalate) firing per single ping.
  {
    const d5 = T0 + 5 * DAY, d5end = d5 + DAY;
    let intervals = [], last = null, t5 = d5, count = 0;
    const pp = (tt) => { if (last !== null && tt > last) { intervals.push(tt - last); intervals = intervals.slice(-20); } last = tt; ping(tt); count++; };
    const train = () => { for (let i = 0; i < 21 && count < 199_000 && t5 < d5end - 1000; i++) { pp(t5); t5 += 1; } };
    train();
    while (count < 199_000 && t5 < d5end - 2000) {
      if (intervals.length < 3) { pp(t5); t5 += 1; continue; }
      const th = phiThresholds(intervals, 2, 4);
      const wait = Math.ceil(th.alertMs) + 1;
      if (wait > 50) { train(); continue; }
      t5 += wait; pp(t5);
    }
  }
  for (let d = 6; d < 30; d++) ping(T0 + d * DAY + 43_200_000);
  return ev;
}
async function runInvoiceTimeline(sim) {
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  const det = (t, text) => sim.event("email", text, t);
  det(T0 + 3600_000, `Invoice Total $42.50 due ${iso(T0 + 2 * DAY)}`);
  det(T0 + DAY + 3600_000, `Invoice Total $99.00 due ${iso(T0 + 3 * DAY)}`); // mismatch: no-op
  let modelCalls = 0;
  const runModel = async () => { modelCalls++; return JSON.stringify({ amount: 99.95, due: iso(T0 + 20 * DAY) }); };
  for (let burstDay = 10; burstDay <= 11; burstDay++) {
    for (let i = 0; i < 150; i++) {
      const text = `weird invoice format totalled only in words, no digits anywhere zzz${burstDay}x${i}`;
      await sim.aiEvent(text, T0 + burstDay * DAY + i * 1000, runModel);
    }
  }
  det(T0 + 12 * DAY + 3600_000, `Receipt Total $42.50 due ${iso(T0 + 2 * DAY)}`); // proof: paid=true
  // $0-amount due-change attempts after proof (deadline closed; still exercises writer paths)
  for (let i = 0; i < 20; i++) det(T0 + 13 * DAY + i * 3600_000, `Total $0 due ${iso(T0 + (14 + i) * DAY)}`);
  sim.finish();
  return { modelCalls, buckets: sim.buckets };
}

// ---------------------------------------------------------------------------
// Failure probes (quantified, kept out of the 30-day buckets)
// ---------------------------------------------------------------------------
function probeThrowingSliceHook() {
  const cfg = slicerConfig;
  const store = new MemoryStore();
  let now = T0, calls = 0;
  const engine = new Engine(cfg, store, { now: () => now, customAction: () => { calls++; throw new Error("hook boom"); } });
  engine.init();
  const payload = Array.from({ length: 1000 }, (_, i) => "l" + i).join("\n");
  let eventThrew = false;
  try { engine.handleEvent("bulk", payload); } catch { eventThrew = true; }
  const callsAfterEvent = calls;
  let alarmThrew = 0;
  for (let i = 0; i < 100; i++) { try { engine.alarm(); } catch { alarmThrew++; } }
  const sliceRow = store.get("slice:bulk:processLine");
  return { hookCallsOnAcceptingEvent: callsAfterEvent, eventThrew, alarmAttemptsThatThrew: alarmThrew, hookCallsAfter100Alarms: calls, persistedIndexAfterAllAttempts: sliceRow ? sliceRow.index : null, note: "index never advances: a repeatedly-throwing slice hook generates unbounded alarm invocations; AIMD bound is conditional on chunk completion" };
}
function probeVerboseNeuronOutput(shortText) {
  const charged = estimateNeuronsDefault(shortText);
  const estInTokens = Math.ceil(shortText.length / 4 + 80);
  const actualInNeurons = (estInTokens * 4119) / 1_000_000;
  const actualOutTokens = 2000; // verbose non-compliant model reply (~8000 chars of prose), no output cap enforced by ai.ts
  const actualOutNeurons = (actualOutTokens * 34868) / 1_000_000;
  const actual = Math.ceil(actualInNeurons + actualOutNeurons);
  return { textLengthChars: shortText.length, chargedNeuronsEstimate: charged, assumedActualInputTokens: estInTokens, assumedActualOutputTokens: actualOutTokens, assumedActualNeurons: actual, ratioActualToCharged: Math.round((actual / charged) * 100) / 100, note: "gate charges the ESTIMATE before the call; platform bills ACTUAL tokens at the same per-token rates, so true neuron spend can exceed the charged bound when the model is verbose" };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const program = parse(PROGRAM_SRC);
const diagnostics = analyze(program);
const configByName = {};
for (const a of program.actors) configByName[a.name] = toActorConfig(a);
const slicerConfig = configByName.Slicer;
const certs = program.actors.map((a) => certifyActor(a, configByName[a.name]));
const certByName = Object.fromEntries(certs.map((c) => [c.actor, c]));
const legacy = costReportFor(program);

// --- simulations ---
const simulations = {};
function runTimeline(name, events, opts = {}) {
  const sim = new Sim(configByName[name], opts);
  for (const e of events) {
    if (e.alarmTo !== undefined) { sim.fireAlarms(e.alarmTo, true); continue; }
    const r = sim.event(e.trigger, e.payload, e.t);
    if (name === "QueueWorker") {
      sim.bucketAt(e.t).queueOpsModeled += r.ok ? 3 : 3 + QUEUE_MAX_RETRIES + 1;
    }
  }
  sim.finish();
  simulations[name] = sim.buckets;
  return sim;
}
runTimeline("Sentinel", sentinelTimeline());
runTimeline("Counter", counterTimeline());
const payload10k = Array.from({ length: 10_000 }, (_, i) => "line" + i).join("\n");
runTimeline("Slicer", slicerTimeline(payload10k));
runTimeline("QueueWorker", queueTimeline());
runTimeline("PhiWatch", phiTimeline());
const invoiceResult = await runInvoiceTimeline(new Sim(configByName.Invoice));
const invoiceModelCalls = invoiceResult.modelCalls;
simulations.Invoice = invoiceResult.buckets;

// Validation vs bounds
function actorValidation(name) {
  const cert = certByName[name];
  const buckets = simulations[name];
  const rows = [];
  const check = (metric, bound, actualKey) => {
    const { value, day } = maxBucket(buckets, actualKey);
    rows.push({
      metric, boundPerDay: bound, actualMaxPerDay: value, actualWorstDayIndex: day,
      sound: bound === null ? null : value <= bound,
      ratioBoundOverActual: bound === null || value === 0 ? null : Math.round((bound / value) * 10000) / 10000,
    });
  };
  check("acceptedEvents", cert.acceptedEventsPerDayBound, "accepted");
  check("alarms", cert.alarmsPerDayBound, "alarms");
  // DO invocations actual = accepted + alarms per day (bucketwise max of sum)
  {
    let best = -1, bestDay = -1;
    buckets.forEach((b, i) => { const v = b.accepted + b.alarms; if (v > best) { best = v; bestDay = i; } });
    rows.push({ metric: "doInvocations(accepted+alarms)", boundPerDay: cert.doInvocationsPerDayBound, actualMaxPerDay: best, actualWorstDayIndex: bestDay, sound: cert.doInvocationsPerDayBound === null ? null : best <= cert.doInvocationsPerDayBound, ratioBoundOverActual: cert.doInvocationsPerDayBound === null || best === 0 ? null : Math.round((cert.doInvocationsPerDayBound / best) * 10000) / 10000 });
  }
  check("rowsWritten", cert.rowsWrittenPerDayBound, "rowsWritten");
  check("rowsRead", cert.rowsReadPerDayBound, "rowsRead");
  check("notifications", cert.notificationsPerDayBound, "notifications");
  if (name === "Invoice") {
    check("neuronsCharged", cert.neuronsPerDayBound, "neuronsCharged");
    check("aiModelCalls", cert.boundsDetail.aiAttemptsPerDayBound, "aiModelCalls");
  }
  if (name === "QueueWorker") {
    check("queueOpsModeled", cert.queueOps.boundAtOfferedEqualsAcceptedBound, "queueOpsModeled");
    const qrow = rows[rows.length - 1];
    const offMax = maxBucket(buckets, "offered").value;
    const accB = cert.acceptedEventsPerDayBound ?? 0;
    qrow.boundAtActualOfferedPerDay = 3 * Math.min(offMax, accB) + 7 * Math.max(0, offMax - accB);
    qrow.sound = qrow.actualMaxPerDay <= qrow.boundAtActualOfferedPerDay;
    qrow.ratioBoundOverActualAtActualOffered = qrow.actualMaxPerDay === 0 ? null : Math.round((qrow.boundAtActualOfferedPerDay / qrow.actualMaxPerDay) * 10000) / 10000;
    qrow.note = "headline bound evaluated at offered=accepted bound; sim day1 offered 6000 modeled 22000 ops vs formula 3*5000+7*1000=22000 (see failure F4)";
  }
  if (name === "Slicer") {
    check("sliceChunksPerDay(chain invocations incl. first chunk)", (cert.boundsDetail.slice[0] ? cert.boundsDetail.sliceJobsPerDayBound * cert.boundsDetail.slice[0].chunksPerJobAimdBound : null), "sliceChunks");
  }
  // Rows bounds are formulas in offered attempts (rejected attempts still wake
  // the DO: cold blob read, possible sync row). Re-evaluate rows checks at the
  // maximum offered/day actually simulated.
  const offeredMax = maxBucket(buckets, "offered").value;
  for (const row of rows) {
    if ((row.metric === "rowsRead" || row.metric === "rowsWritten") && row.boundPerDay !== null) {
      const extra = Math.max(0, offeredMax - (cert.acceptedEventsPerDayBound ?? offeredMax));
      row.boundAtActualOfferedPerDay = row.boundPerDay + extra;
      row.sound = row.actualMaxPerDay <= row.boundAtActualOfferedPerDay;
      row.ratioBoundOverActualAtActualOffered = row.actualMaxPerDay === 0 ? null : Math.round((row.boundAtActualOfferedPerDay / row.actualMaxPerDay) * 10000) / 10000;
      row.note = `headline bound at offered=acceptedBound; +${extra} for offered attempts beyond accepted bound (sim max offered/day=${offeredMax})`;
    }
  }
  const healthy = buckets[0];
  return {
    actor: name, checks: rows,
    soundAll: rows.every((r) => r.sound !== false),
    timerRatios: Object.fromEntries(rows.filter((r) => ["alarms", "doInvocations(accepted+alarms)"].includes(r.metric)).map((r) => [r.metric, r.ratioBoundOverActual])),
    measuredHealthyDay0: { accepted: healthy.accepted, alarms: healthy.alarms, rowsWritten: healthy.rowsWritten, rowsRead: healthy.rowsRead, notifications: healthy.notifications, neuronsCharged: healthy.neuronsCharged, queueOpsModeled: healthy.queueOpsModeled },
    measuredWorstDays: Object.fromEntries(["accepted", "alarms", "rowsWritten", "rowsRead", "notifications", "neuronsCharged", "queueOpsModeled", "sliceChunks"].map((k) => [k, maxBucket(buckets, k)])),
  };
}

const validations = program.actors.map((a) => actorValidation(a.name));

// App totals at bound (parameterized by INSTANCES)
function appTotals() {
  const sum = (fn) => certs.reduce((s, c) => s + (fn(c) ?? 0) * (INSTANCES[c.actor] ?? 1), 0);
  const anyNull = (fn) => certs.some((c) => fn(c) === null);
  const bound = {
    workerRequestsPerDay: anyNull((c) => c.workerRequestsPerDayBound) ? null : sum((c) => c.workerRequestsPerDayBound),
    doRequestsPerDay: anyNull((c) => c.doInvocationsPerDayBound) ? null : sum((c) => c.doInvocationsPerDayBound),
    doRowsWrittenPerDay: anyNull((c) => c.rowsWrittenPerDayBound) ? null : sum((c) => c.rowsWrittenPerDayBound),
    doRowsReadPerDay: anyNull((c) => c.rowsReadPerDayBound) ? null : sum((c) => c.rowsReadPerDayBound),
    queueOpsPerDayAtOfferedEqualsBound: sum((c) => c.queueOps?.boundAtOfferedEqualsAcceptedBound ?? 0),
    neuronsPerDay: sum((c) => c.neuronsPerDayBound ?? 0),
  };
  const freeFit = {
    workersRequests: { bound: bound.workerRequestsPerDay, limitPerDay: PLAN_LIMITS.free.workersRequestsPerDay, fits: bound.workerRequestsPerDay !== null && bound.workerRequestsPerDay <= PLAN_LIMITS.free.workersRequestsPerDay },
    doRequests: { bound: bound.doRequestsPerDay, limitPerDay: PLAN_LIMITS.free.doRequestsPerDay, fits: bound.doRequestsPerDay !== null && bound.doRequestsPerDay <= PLAN_LIMITS.free.doRequestsPerDay },
    doRowsWritten: { bound: bound.doRowsWrittenPerDay, limitPerDay: PLAN_LIMITS.free.doRowsWrittenPerDay, fits: bound.doRowsWrittenPerDay !== null && bound.doRowsWrittenPerDay <= PLAN_LIMITS.free.doRowsWrittenPerDay },
    doRowsRead: { bound: bound.doRowsReadPerDay, limitPerDay: PLAN_LIMITS.free.doRowsReadPerDay, fits: bound.doRowsReadPerDay !== null && bound.doRowsReadPerDay <= PLAN_LIMITS.free.doRowsReadPerDay },
    queueOps: { bound: bound.queueOpsPerDayAtOfferedEqualsBound, limitPerDay: PLAN_LIMITS.free.queueOpsPerDay, fits: bound.queueOpsPerDayAtOfferedEqualsBound <= PLAN_LIMITS.free.queueOpsPerDay },
    neurons: { bound: bound.neuronsPerDay, limitPerDay: PLAN_LIMITS.free.neuronsPerDay, fits: bound.neuronsPerDay <= PLAN_LIMITS.free.neuronsPerDay },
  };
  const P = PLAN_LIMITS.paidMonthlyIncluded;
  const perDayIncluded = (monthly) => monthly / 30;
  const usd = (boundVal, includedMonthly, perMillion) => boundVal === null ? null : Math.max(0, boundVal - perDayIncluded(includedMonthly)) / 1_000_000 * perMillion;
  const paidUsdPerDayAtBound = {
    workersRequests: usd(bound.workerRequestsPerDay, P.workersRequests, P.pricePerMillionBeyond),
    doRequests: usd(bound.doRequestsPerDay, P.doRequests, P.doRequestPricePerMillion),
    doRowsRead: usd(bound.doRowsReadPerDay, P.doRowsRead, P.doRowsReadPricePerMillion),
    doRowsWritten: usd(bound.doRowsWrittenPerDay, P.doRowsWritten, P.doRowsWrittenPricePerMillion),
    queueOps: usd(bound.queueOpsPerDayAtOfferedEqualsBound, P.queueOps, P.queueOpsPricePerMillion),
    neuronsBeyondFreeDailyAlloc: Math.max(0, bound.neuronsPerDay - P.neuronsPerDayFreeAlloc) / 1000 * P.neuronsPricePer1000Beyond,
  };
  paidUsdPerDayAtBound.totalExcludingSubscriptionAndDuration = Math.round(Object.values(paidUsdPerDayAtBound).reduce((a, b) => a + b, 0) * 1e6) / 1e6;
  // Measured healthy-day (day0) app rates from sims, instances-scaled (empirical, not a bound)
  const healthyRate = (key) => certs.reduce((s, c) => s + ((validations.find((v) => v.actor === c.actor)?.measuredHealthyDay0[key]) ?? 0) * (INSTANCES[c.actor] ?? 1), 0);
  const measuredHealthyDay = {
    acceptedEventsPerDay: healthyRate("accepted"), alarmsPerDay: healthyRate("alarms"),
    rowsWrittenPerDay: healthyRate("rowsWritten"), rowsReadPerDay: healthyRate("rowsRead"),
    queueOpsModeledPerDay: healthyRate("queueOpsModeled"), neuronsChargedPerDay: healthyRate("neuronsCharged"),
  };
  return { instancesAssumed: INSTANCES, boundPerDay: bound, freePlanFitAtBound: freeFit, paidUsdPerDayAtBoundExclSubscriptionDuration: paidUsdPerDayAtBound, measuredHealthyDay0Rates: measuredHealthyDay };
}

const soundAll = validations.every((v) => v.soundAll);
const timerActors = ["Sentinel", "Counter", "PhiWatch", "Slicer"];
const timerRatios = {};
for (const v of validations) if (timerActors.includes(v.actor)) timerRatios[v.actor] = v.timerRatios;

const out = {
  tool: "still-proto-cert",
  certificateSemantics: "Per actor-instance per UTC day, admitted load only (accepted events <= declared budgets). App totals scale by instancesAssumed. Slice bound parameterized by assumedMaxItemsPerJob; absolute-max-items bound also emitted.",
  planLimits: PLAN_LIMITS,
  diagnostics,
  actors: certs.map((c) => ({ ...c, legacyCostReportEstimate: legacy.actors.find((l) => l.actor === c.actor) ?? null })),
  appTotals: appTotals(),
  validation: {
    method: "Real Engine + real BlobKvStore over counting KV; cold Engine per unit; fake clock; 30 simulated days per actor; adversarial-but-legal streams (max-rate within budgets, grid/cycle/burst patterns targeting alarm generation). Platform alarm keep-early quantization modeled after do-base syncAlarm. Queue ops and setAlarm rows are modeled from primary pricing docs (flagged per-metric).",
    perActor: validations,
    invoiceAiModelCallsTotalSim: invoiceModelCalls,
    soundOnAllSimulatedStreams: soundAll,
    timerAlarmInvocationRatiosBoundOverActualMax: timerRatios,
    failureProbes: {
      F1_throwingSliceHook: probeThrowingSliceHook(),
      F2_verboseNeuronOutput: probeVerboseNeuronOutput("weird invoice format totalled only in words, no digits anywhere zzz"),
    },
  },
  failureCases: [
    "F1: Slice AIMD bound is CONDITIONAL on chunk completion. A hook that throws on the same item forever makes zero progress (probe: index stuck at 0 after 100 alarm attempts) generating unbounded alarm invocations via adapter rearm. No finite bound exists without a hook-progress assumption; certificate flags this condition. CPU-kill replays add <=15 reprocessed items per kill (16-item checkpoints) but repeated kills are likewise unbounded.",
    "F2: Neuron bound caps the pre-call ESTIMATE charge, not true billed neurons. A verbose model reply burns actual neurons at published in/out rates far above the estimate (probe quantifies ~35x for a 2000-token reply vs a 2-neuron charge on a short text). True-billing bound requires an output-token cap the adapter does not enforce.",
    "F3 (sim artifact, fixed): BlobKvStore budget-key pruning uses the real wall clock; a fake-clock sim starting far from wall-clock 'today' pruned its own budget day-keys and budgets appeared unenforced across cold wakes. Production engine clock and prune clock are both Date.now() so they agree; sim starts at today's UTC midnight. Lesson: budget exactness across wakes depends on flush-per-unit + consistent clocks (validated after fix: neuron gate caps at exactly 200/day cold).",
    "F4: Budgets cap ADMITTED work, not billed invocations. Flood/rejected attempts still cost Worker+DO requests (and queue ops: sim day1 offered 6000, 1000 rejected messages still incur modeled retry+DLQ ops). A free-plan proof from a Still certificate therefore covers admitted load only; upstream auth/rate-limiting must bound offered load. Queue ops bound is a formula in offered load, evaluated at offered=bound for the numeric headline.",
    "F5: Not certifiable statically: run-hook writes beyond engine.setField budget accounting; webhook replay reads (notificationsAfter scans when STILL_WEBHOOK_URL set); GET /state and /notifications reads; multi-binding platform ops inside hooks (KV/R2/D1/Vectorize/...); duration/CPU charges on Paid.",
    "F6: Phi-mode alarm TIMES are data-dependent (history of last 20 inter-arrival gaps): no positive static minimum gap exists, so the two-gap time bound is unavailable for phi actors; only the per-base generation bound (<= stages per fed event + refires) applies, and measured tightness is marginal (~2.0x).",
    "F7: Deadline-expectation per-day alarm bound for parse-due invoices is loose vs simulated maxima (lifetime useful firings <= reminders convert weakly to a per-day bound; simulated max is 1 alarm/day vs bound 8/day incl. cross-component slack). Absolute magnitude is tiny, so plan-fit conclusions are unaffected, but the ratio is honestly reported as loose.",
    "F8: Engine cpu-exceeded log notifications (<=1 per slow event) and slice supersession notifications under same-timestamp races are excluded from headline notification/rows bounds (flagged in per-actor conditions); including the cpu-log worst case would add <=1 notification + <=2 rows per accepted event.",
  ],
  assumptions: [
    "Admitted load only: offered accepted events/day <= declared requests budget (and writes/neurons gates where finite).",
    "Single instance scaling: per-instance bounds x instancesAssumed (no cross-instance shared alarms except area quorum, absent here).",
    "Slice hooks complete each chunk's AIMD want; <= ASSUMED_MAX_ITEMS_PER_JOB items per job for primary bound (absolute 8MiB-payload bound also emitted).",
    "AI fallback uses estimateNeuronsDefault (no custom estimator); neurons bound is on charged estimate (F2).",
    "No STILL_WEBHOOK_URL (webhook replay reads excluded, F5); no GET polling of state/notifications routes.",
    "Queue messages <=64KB chunks (1 op per chunk per write/read/delete), max_retries=3 platform default, DLQ present only where declared.",
    "Cold wake per unit of work for rows-read bound (worst case); warm wakes read less.",
  ],
};
console.log(JSON.stringify(out, null, 2));
