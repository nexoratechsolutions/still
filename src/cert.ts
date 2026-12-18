/**
 * Compile-time cost certificates for Still programs.
 *
 * For each actor (per instance, per UTC day, ADMITTED load only — accepted
 * events ≤ declared budgets) this computes worst-case bounds on alarms,
 * DO invocations, storage rows, and neurons, derived statically from the
 * declarations (expectation cadences → alarm generation bounds incl. the
 * adapter's keep-early quantization; slice AIMD replication; budget caps).
 * Validated sound (bound ≥ worst actual) and tight on timer-driven counts
 * (≤1.15×) against 30-day adversarial Engine simulation — see
 * docs/PROTO-CERT.md. Rows/notifications bounds are conservative (sound,
 * observed ≤2.6× loose). Conditions (slice hook completion, AI estimate vs
 * true billing, flood attempts) are carried explicitly in every actor cert.
 *
 * Plan limits are pinned snapshots (asOf) from primary Cloudflare docs —
 * never fetched at build time, so builds stay reproducible/offline.
 */

import type { Action, ActorDecl, Program } from "./ast.js";
import { estimateNeuronsDefault } from "./runtime/ai.js";
import { MAX_EVENT_BYTES } from "./runtime/security.js";

export const PLAN_LIMITS = {
  asOf: "2026-12-12",
  free: {
    workersRequestsPerDay: 100_000,
    doRequestsPerDay: 100_000, // includes alarm invocations
    doRowsReadPerDay: 5_000_000,
    doRowsWrittenPerDay: 100_000, // each setAlarm() = 1 row written; deletes count
    queueOpsPerDay: 10_000,
    neuronsPerDay: 10_000,
    workflowsStepsPerDay: 3_000,
  },
  paidMonthlyIncluded: {
    workersRequests: 10_000_000,
    doRequests: 1_000_000,
    doRowsRead: 25_000_000_000,
    doRowsWritten: 50_000_000,
    queueOps: 1_000_000,
    neuronsPerDayFreeAlloc: 10_000,
  },
  sources: [
    "https://developers.cloudflare.com/durable-objects/platform/pricing/",
    "https://developers.cloudflare.com/workers/platform/pricing/",
    "https://developers.cloudflare.com/queues/platform/pricing/",
    "https://developers.cloudflare.com/workers-ai/platform/pricing/",
  ],
} as const;

const DAY = 86_400_000;
const QUEUE_MAX_RETRIES = 3;
export const CERT_DEFAULT_MAX_ITEMS = 10_000;

function ceilDiv(a: number, b: number): number {
  if (!Number.isFinite(b) || b <= 0) throw new RangeError(`divisor must be a finite positive number, got ${String(b)}`);
  if (Number.isNaN(a) || a <= 0) return 0;
  if (!Number.isFinite(a)) throw new RangeError(`dividend must be finite, got ${String(a)}`);
  return Math.floor((a + b - 1) / b);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isPositiveFinite(n: number): boolean {
  return Number.isFinite(n) && n > 0;
}

/** Engine AIMD slice chunking, replicated statically (see engine stepSlice). */
export function aimdChunks(nItems: number, chunk: number): number {
  if (!Number.isFinite(chunk) || chunk <= 0) throw new RangeError(`chunk must be a finite positive number, got ${String(chunk)}`);
  if (Number.isNaN(nItems) || nItems <= 0) return 1; // empty payload completes in the accepting invocation
  if (!Number.isFinite(nItems)) throw new RangeError(`nItems must be finite, got ${String(nItems)}`);
  let idx = 0;
  let chunks = 0;
  let nextChunk: number | null = null;
  while (idx < nItems) {
    const want = Math.min(nextChunk ?? chunk, chunk * 4);
    const take = Math.min(want, nItems - idx);
    idx += take;
    chunks++;
    nextChunk = Math.max(chunk, Math.min(chunk * 4, Math.floor(take * 1.25) || chunk));
  }
  return chunks;
}

export interface ActorCertificate {
  actor: string;
  budget: { requestsPerDay: number | null; writesPerDay: number | null; neuronsPerDay: number | null; cpuMs: number | null };
  acceptedEventsPerDayBound: number | null;
  expectedEventsPerDay: number | null;
  alarmsPerDayBound: number | null;
  expectedAlarmsPerDay: number | null;
  doInvocationsPerDayBound: number | null;
  workerRequestsPerDayBound: number | null;
  notificationsPerDayBound: number | null;
  logicalWritesPerDayBound: number | null;
  rowsWrittenPerDayBound: number | null;
  rowsReadPerDayBound: number | null;
  neuronsPerDayBound: number | null;
  /** Companion-bound pushes/day (≤1 per unit of work per agg field, +2 slack for idle-prune alarms). */
  aggregatePushesPerDayBound: number | null;
  queueOps: unknown;
  oneTimeRowsWrittenBoundPerInstance: number;
  boundsDetail: Record<string, unknown>;
  conditions: string[];
}

export interface CertOptions {
  plan?: "free" | "paid";
  instances?: Record<string, number>;
  assumedMaxItemsPerJob?: number;
}

export interface Certificate {
  semantics: string;
  /** Metrics validated sound AND tight (≤~2× worst-case actual) in 30-day adversarial simulation. */
  certifiedMetrics: string[];
  /** Metrics that are sound upper bounds but conservative (observed ≤2.6× loose) — safe direction, not tight guarantees. */
  conservativeMetrics: string[];
  asOf: string;
  sources: string[];
  plan: "free" | "paid";
  planLimitsPerDay: Record<string, number>;
  assumedMaxItemsPerJob: number;
  actors: ActorCertificate[];
  appTotalsPerDay: Record<string, number | null>;
  verdicts: Record<string, "fits" | "over" | "unbounded">;
  fitsPlan: boolean | null;
}

function certifyActor(actor: ActorDecl, assumedMaxItems: number): ActorCertificate {
  const B = actor.budget;
  const reqBound = B.requestsPerDay ?? null;
  const writesBound = B.writesPerDay ?? null;
  const neuronsBound = B.neuronsPerDay ?? null;
  const stateNames = new Set(actor.states.map((s) => s.name));
  const hasAmount = stateNames.has("amount");
  const hasDue = stateNames.has("due");

  // Per-handler action census. maxWrites counts data-dependent parse-due
  // writes at branch maximum; minWrites counts writes guaranteed on every
  // successful event (set/mark always execute; parse-due can write 0).
  // Emitted triggers (`emit <trigger>`) run their handlers inline within
  // the same event, so each handler's census expands through emit edges
  // (memoized DP over the acyclic trigger graph; cyclic input is rejected
  // by the checker and stays total here via the path guard).
  let maxWritesPerEvent = 0;
  let minWritesPerEvent = Infinity;
  let maxNotifActionsPerEvent = 0;
  let hasParseDue = false;
  let hasRunHook = false;
  const sliceActions: { trigger: string; name: string; chunkSize: number; via: string | null }[] = [];
  const queueHandlers: { binding: string | null }[] = [];
  {
    const deadline = actor.expectations.find((e) => e.kind === "deadline");
    const paidField = deadline ? deadline.conditionField : stateNames.has("paid") ? "paid" : undefined;
    const parseDueMaxWrites = paidField && hasAmount ? (hasDue ? 2 : 1) : (hasAmount ? 1 : 0) + (hasDue ? 1 : 0);
    const hasEmit = actor.handlers.some((h) => h.actions.some((a) => a.kind === "emit"));
    if (!hasEmit) {
      // Fast path (no emit): direct per-handler census, unchanged from the
      // pre-emit implementation.
      for (const h of actor.handlers) {
        let wMax = 0;
        let wMin = 0;
        let n = 0;
        for (const a of h.actions) {
          if (a.kind === "set" || a.kind === "setNow" || a.kind === "mark") {
            wMax++;
            wMin++;
          } else if (a.kind === "parseDue") {
            hasParseDue = true;
            wMax += parseDueMaxWrites;
          } else if (a.kind === "alert" || a.kind === "log") n++;
          else if (a.kind === "run") hasRunHook = true;
          else if (a.kind === "slice") sliceActions.push({ trigger: h.trigger, name: a.name, chunkSize: a.chunkSize, via: a.via ?? null });
        }
        maxWritesPerEvent = Math.max(maxWritesPerEvent, wMax);
        minWritesPerEvent = Math.min(minWritesPerEvent, wMin);
        maxNotifActionsPerEvent = Math.max(maxNotifActionsPerEvent, n);
        if (h.trigger === "queue") queueHandlers.push({ binding: h.arg ?? null });
      }
    } else {
      const actionsByTrigger = new Map<string, Action[]>();
      for (const h of actor.handlers) {
        const list = actionsByTrigger.get(h.trigger);
        if (list) list.push(...h.actions);
        else actionsByTrigger.set(h.trigger, [...h.actions]);
      }
      type ActionCensus = {
        wMax: number;
        wMin: number;
        notifs: number;
        parseDue: boolean;
        run: boolean;
        slices: { trigger: string; name: string; chunkSize: number; via: string | null }[];
      };
      const censusByTrigger = new Map<string, ActionCensus>();
      const censusFor = (trigger: string, path: Set<string>): ActionCensus => {
        const cached = censusByTrigger.get(trigger);
        if (cached) return cached;
        const own: ActionCensus = { wMax: 0, wMin: 0, notifs: 0, parseDue: false, run: false, slices: [] };
        if (path.has(trigger)) return own;
        const nextPath = new Set(path);
        nextPath.add(trigger);
        for (const a of actionsByTrigger.get(trigger) ?? []) {
          if (a.kind === "set" || a.kind === "setNow" || a.kind === "mark") {
            own.wMax++;
            own.wMin++;
          } else if (a.kind === "parseDue") {
            own.parseDue = true;
            own.wMax += parseDueMaxWrites;
          } else if (a.kind === "alert" || a.kind === "log") {
            own.notifs++;
          } else if (a.kind === "run") {
            own.run = true;
          } else if (a.kind === "slice") {
            own.slices.push({ trigger, name: a.name, chunkSize: a.chunkSize, via: a.via ?? null });
          } else if (a.kind === "emit") {
            const sub = censusFor(a.trigger, nextPath);
            own.wMax += sub.wMax;
            own.wMin += sub.wMin;
            own.notifs += sub.notifs;
            own.parseDue = own.parseDue || sub.parseDue;
            own.run = own.run || sub.run;
            for (const s of sub.slices) own.slices.push(s);
          }
        }
        censusByTrigger.set(trigger, own);
        return own;
      };
      for (const h of actor.handlers) {
        const c = censusFor(h.trigger, new Set());
        maxWritesPerEvent = Math.max(maxWritesPerEvent, c.wMax);
        minWritesPerEvent = Math.min(minWritesPerEvent, c.wMin);
        maxNotifActionsPerEvent = Math.max(maxNotifActionsPerEvent, c.notifs);
        if (c.parseDue) hasParseDue = true;
        if (c.run) hasRunHook = true;
        for (const s of c.slices) sliceActions.push(s);
        if (h.trigger === "queue") queueHandlers.push({ binding: h.arg ?? null });
      }
    }
  }
  if (!isFinite(minWritesPerEvent)) minWritesPerEvent = 0;

  let acceptedBound: number | null = null;
  {
    const candidates: number[] = [];
    if (reqBound !== null) candidates.push(reqBound);
    if (writesBound !== null && minWritesPerEvent > 0) candidates.push(Math.floor(writesBound / minWritesPerEvent));
    if (candidates.length) acceptedBound = Math.min(...candidates);
  }

  const intervalExps = actor.expectations.filter((e) => e.kind === "interval");
  const deadlineExps = actor.expectations.filter((e) => e.kind === "deadline");

  let expectedEvents: number | null = null;
  {
    const seenTriggers = new Set<string>();
    let sum = 0;
    let any = false;
    for (const e of intervalExps) {
      if (seenTriggers.has(e.event)) continue;
      seenTriggers.add(e.event);
      if (!isPositiveFinite(e.everyMs)) continue;
      sum += DAY / e.everyMs;
      any = true;
    }
    if (any) expectedEvents = sum;
  }

  // Interval alarm bound: min(per-base generation, two-gap) — see PROTO-CERT §2.
  let intervalAlarmBound: number | null = 0;
  let expectedAlarms: number | null = null;
  const intervalAlarmBoundMethod: unknown[] = [];
  for (const e of intervalExps) {
    const stages = e.suspectAfterMs !== undefined || e.phi ? 2 : 1;
    const afterOk = isPositiveFinite(e.afterMs);
    const refires = afterOk ? Math.floor(DAY / e.afterMs) + 1 : null;
    const perBase = acceptedBound !== null && refires !== null ? stages * (acceptedBound + 1) + refires + 4 : null;
    let twoGap: number | null = null;
    if (!e.phi) {
      const gaps = [e.afterMs];
      if (e.suspectAfterMs !== undefined) gaps.push(e.suspectAfterMs, e.afterMs - e.suspectAfterMs);
      if (gaps.every(isPositiveFinite)) {
        const g = Math.min(...gaps);
        twoGap = Math.floor((2 * DAY) / g) + 4;
      }
    }
    const bound = perBase !== null && twoGap !== null ? Math.min(perBase, twoGap) : (perBase ?? twoGap);
    intervalAlarmBoundMethod.push({
      event: e.event,
      stages,
      perBaseBound: perBase,
      twoGapBound: twoGap,
      chosen: bound,
      afterMs: e.afterMs,
      suspectAfterMs: e.suspectAfterMs ?? null,
      phi: e.phi ?? null,
    });
    intervalAlarmBound = bound === null || intervalAlarmBound === null ? null : intervalAlarmBound + bound;
    if (!e.phi && expectedAlarms === null && afterOk && isPositiveFinite(e.everyMs)) {
      const minStage = e.suspectAfterMs ?? e.afterMs;
      if (isPositiveFinite(minStage)) {
        const spacing = minStage > e.everyMs ? minStage - e.everyMs : e.everyMs;
        expectedAlarms = Math.round(DAY / spacing);
      }
    }
  }

  // Deadline alarm bound.
  let deadlineAlarmBound: number | null = 0;
  const deadlineInfo: { conditionField: string; byField: string; reminders: number; boundPerDay: number | null; method: string }[] = [];
  for (const e of deadlineExps) {
    const R = e.reminders.length;
    let genericWriter = false;
    let parseDueWriter = false;
    for (const h of actor.handlers) {
      for (const a of h.actions) {
        if ((a.kind === "set" || a.kind === "setNow" || a.kind === "mark") && (a as { field: string }).field === e.byField) genericWriter = true;
        if (a.kind === "parseDue") parseDueWriter = true;
        if (a.kind === "run" || a.kind === "slice") genericWriter = true;
      }
    }
    let bound: number | null;
    let method: string;
    if (parseDueWriter && !genericWriter) {
      bound = R + 3;
      method = "parse-due-only by-field: <=R useful/day + <=2 useless/day (day-granular dues) +1 slack";
    } else {
      bound = acceptedBound !== null ? (R + 1) * (acceptedBound + 1) : null;
      method = "generic by-field writers: <=(R+1) firings per due-setting event (loose)";
    }
    deadlineInfo.push({ conditionField: e.conditionField, byField: e.byField, reminders: R, boundPerDay: bound, method });
    deadlineAlarmBound = bound === null || deadlineAlarmBound === null ? null : deadlineAlarmBound + bound;
  }

  // Slice bounds (AIMD replication; parameterised by assumed max items/job).
  const sliceInfo = sliceActions.map((s) => {
    const chunksAssumed = aimdChunks(assumedMaxItems, s.chunkSize);
    return {
      ...s,
      assumedMaxItemsPerJob: assumedMaxItems,
      chunksPerJobAimdBound: chunksAssumed,
      chunksPerJobNoGrowthBound: ceilDiv(assumedMaxItems, s.chunkSize),
      chunksPerJobAbsoluteMaxItems: aimdChunks(MAX_EVENT_BYTES, s.chunkSize),
      continuationsPerJob: Math.max(0, chunksAssumed - 1),
    };
  });
  const jobsBound = acceptedBound;
  let sliceAlarmBound: number | null = null;
  if (sliceInfo.length && jobsBound !== null) {
    sliceAlarmBound = sliceInfo.reduce((sum, s) => sum + jobsBound * s.continuationsPerJob, 0);
  }

  let alarmsBound: number | null = null;
  if (intervalAlarmBound !== null && deadlineAlarmBound !== null && (sliceInfo.length === 0 || sliceAlarmBound !== null)) {
    alarmsBound = intervalAlarmBound + deadlineAlarmBound + (sliceAlarmBound ?? 0) + 2;
  }

  // Notifications/day.
  const escalateCopies = intervalExps.some((e) => e.escalateTo.length > 0) ? 1 : 0;
  let notifBound: number | null = null;
  let notifParts: Record<string, number | null> = {};
  {
    const parts: Record<string, number | null> = {};
    let intervalNotifPerBase: number | null = null;
    if (acceptedBound !== null) {
      intervalNotifPerBase = 0;
      for (const e of intervalExps) {
        if (!isPositiveFinite(e.afterMs)) {
          intervalNotifPerBase = null;
          break;
        }
        const stages = e.suspectAfterMs !== undefined || e.phi ? 2 : 1;
        const esc = e.escalateTo.length > 0 ? 1 : 0;
        intervalNotifPerBase += (acceptedBound + 1) * ((stages === 2 ? 1 : 0) + 1 + esc) + Math.floor(DAY / e.afterMs) + 1;
      }
    }
    const intervalNotifByAlarms = intervalAlarmBound !== null ? intervalAlarmBound * (1 + escalateCopies) : null;
    parts.interval =
      intervalNotifByAlarms !== null && intervalNotifPerBase !== null
        ? Math.min(intervalNotifByAlarms, intervalNotifPerBase)
        : (intervalNotifByAlarms ?? intervalNotifPerBase);
    parts.deadline = deadlineExps.length
      ? deadlineExps.reduce((s, e) => s + e.reminders.length, 0) *
        (deadlineInfo.every((d) => d.method.startsWith("parse-due-only")) ? 1 : (acceptedBound ?? 0) + 1)
      : 0;
    parts.handlerActions = acceptedBound !== null ? acceptedBound * maxNotifActionsPerEvent : null;
    parts.sliceCompletionAndSupersede = sliceInfo.length && jobsBound !== null ? jobsBound * 2 : sliceInfo.length ? null : 0;
    notifParts = parts;
    const vals = Object.values(parts);
    notifBound = vals.every((v) => v !== null) ? vals.reduce<number>((a, b) => a + (b as number), 0) : null;
  }

  const minNeuronEstimate = estimateNeuronsDefault("");
  const aiAttemptsBound = hasParseDue ? (neuronsBound !== null ? Math.floor(neuronsBound / minNeuronEstimate) : acceptedBound) : 0;

  let rowsWrittenBound: number | null = null;
  let rowsParts: Record<string, number | null> = {};
  const unitsBound = acceptedBound !== null && alarmsBound !== null ? acceptedBound + alarmsBound : null;
  // Aggregate companion traffic: pushes drain at most once per unit of work
  // per agg field (pending coalesces to latest), so pushes/day ≤ units ×
  // fields (+2 idle-prune alarm slack). Companion rows = 1 put per applied
  // delta ≤ pushes. Hook writes to agg fields don't change this bound
  // (drain coalescing) — still ≤1 push/unit/field.
  const aggFields = [...new Set(actor.aggregates.map((a) => a.field))];
  const aggregatePushesBound: number | null =
    aggFields.length === 0 ? 0 : unitsBound !== null ? unitsBound * aggFields.length + 2 : null;
  {
    const genericDeadline = deadlineInfo.some((d) => !d.method.startsWith("parse-due-only"));
    const setAlarmRows =
      alarmsBound !== null ? alarmsBound + (sliceInfo.length && jobsBound !== null ? jobsBound : 0) + (genericDeadline && acceptedBound !== null ? acceptedBound : 0) + 2 : null;
    const notifRows = notifBound !== null ? 2 * notifBound : null;
    let sliceRows = 0;
    if (sliceInfo.length && jobsBound !== null) {
      sliceRows = sliceInfo.reduce((sum, s) => sum + jobsBound * (1 + Math.ceil(assumedMaxItems / 16) + s.chunksPerJobAimdBound + 1), 0);
    }
    const parts: Record<string, number | null> = {
      blob: unitsBound,
      setAlarm: setAlarmRows,
      notificationsPutPlusEvictDelete: notifRows,
      slicePayloadAndCursor: sliceInfo.length ? sliceRows : 0,
      aiCachePuts: aiAttemptsBound,
      aggregateCompanionPuts: aggregatePushesBound,
    };
    rowsParts = parts;
    rowsWrittenBound = Object.values(parts).every((v) => v !== null) ? Object.values(parts).reduce<number>((a, b) => a + (b as number), 0) : null;
  }

  let rowsReadBound: number | null = null;
  let rowsReadParts: Record<string, number | null> = {};
  {
    const sliceGetsPerJob = sliceInfo.length ? sliceInfo.reduce((s, x) => s + (2 * x.chunksPerJobAimdBound + 2), 0) : 0;
    const parts: Record<string, number | null> = {
      blobPerColdUnit: unitsBound,
      sliceCursorAndPayloadGets: sliceInfo.length && jobsBound !== null ? jobsBound * sliceGetsPerJob : 0,
      aiCacheGets: aiAttemptsBound,
    };
    rowsReadParts = parts;
    rowsReadBound = Object.values(parts).every((v) => v !== null) ? Object.values(parts).reduce<number>((a, b) => a + (b as number), 0) : null;
  }

  const logicalWritesBound =
    acceptedBound !== null ? Math.min(acceptedBound * maxWritesPerEvent, writesBound ?? Infinity) : null;

  const queue = queueHandlers.length
    ? {
        handlers: queueHandlers,
        opsPerAcceptedMessage: 3,
        opsPerRejectedMessage: 3 + QUEUE_MAX_RETRIES + 1,
        maxRetriesAssumed: QUEUE_MAX_RETRIES,
        boundAtOfferedEqualsAcceptedBound: acceptedBound !== null ? 3 * acceptedBound : null,
        boundPerDayFormula:
          "3*min(offered,acceptedBound) + 7*max(0,offered-acceptedBound); offered is an external parameter (unbounded under flood)",
      }
    : null;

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
    aggregatePushesPerDayBound: aggregatePushesBound,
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
      maxWritesPerEvent,
      maxNotifActionsPerEvent,
      aiAttemptsPerDayBound: aiAttemptsBound,
      minNeuronEstimateDefault: minNeuronEstimate,
      offeredAttemptsAdjustment:
        "rows bounds are evaluated at offered=acceptedBound; each additional offered (rejected) attempt adds <=1 row read and <=1 row written (cold wake + possible alarm sync)",
    },
    conditions: [
      ...(queueHandlers.length || actor.bindings.some((b) => b.kind === "queue")
        ? ["durable-effect journal rows from hook-driven queue sends (2 rows/send: intent + done) are excluded — hook send rate is uncertifiable statically"]
        : []),
      ...(aggFields.length
        ? ["aggregate companion pushes/rows bounded by units×fields via drain coalescing (+2 slack); companion query compute O(members) is CPU, not rows"]
        : []),
      ...(sliceInfo.length ? ["slice chunk bound assumes every chunk invocation completes its AIMD want without throwing (PROTO-CERT F1)"] : []),
      ...(hasParseDue ? ["neuron bound caps the ESTIMATED charge (pre-call gate); true billed neurons can exceed the estimate (PROTO-CERT F2)"] : []),
      ...(hasRunHook ? ["run hooks present: hook writes are uncertifiable statically beyond the writes budget enforced via engine.setField"] : []),
      "bounds cover ADMITTED load only (accepted events <= budget); rejected/flood attempts still bill platform invocations (PROTO-CERT F4)",
      "cpu-exceeded log notifications (slow hooks) excluded from notification bound (PROTO-CERT F8)",
    ],
  };
}

function planLimitsPerDay(plan: "free" | "paid"): Record<string, number> {
  if (plan === "free") return { ...PLAN_LIMITS.free };
  const p = PLAN_LIMITS.paidMonthlyIncluded;
  return {
    workersRequestsPerDay: Math.floor(p.workersRequests / 30),
    doRequestsPerDay: Math.floor(p.doRequests / 30),
    doRowsReadPerDay: Math.floor(p.doRowsRead / 30),
    doRowsWrittenPerDay: Math.floor(p.doRowsWritten / 30),
    queueOpsPerDay: Math.floor(p.queueOps / 30),
    neuronsPerDay: p.neuronsPerDayFreeAlloc,
    workflowsStepsPerDay: Number.POSITIVE_INFINITY,
  };
}

export function certificateFor(program: Program, opts: CertOptions = {}): Certificate {
  const options = opts ?? {};
  const plan = options.plan === undefined ? "free" : options.plan;
  if (plan !== "free" && plan !== "paid") throw new Error(`plan must be 'free' or 'paid', got '${String(plan)}'`);
  const assumedMaxItems = options.assumedMaxItemsPerJob === undefined ? CERT_DEFAULT_MAX_ITEMS : options.assumedMaxItemsPerJob;
  if (typeof assumedMaxItems !== "number" || !Number.isFinite(assumedMaxItems) || assumedMaxItems <= 0) {
    throw new RangeError(`assumedMaxItemsPerJob must be a finite positive number, got ${String(assumedMaxItems)}`);
  }
  if (options.instances !== undefined && !isPlainObject(options.instances)) {
    throw new RangeError("instances must be a plain object mapping actor names to instance counts");
  }
  const instances = Object.create(null) as Record<string, number>;
  if (options.instances !== undefined) {
    for (const [actorName, count] of Object.entries(options.instances)) {
      if (typeof count !== "number" || !Number.isFinite(count) || count < 0) {
        throw new RangeError(`instances['${actorName}'] must be a finite non-negative number, got ${String(count)}`);
      }
      instances[actorName] = count;
    }
  }
  const actors = program.actors.map((a) => certifyActor(a, assumedMaxItems));

  const sum = (pick: (a: ActorCertificate) => number | null): number | null => {
    let total: number | null = 0;
    for (const a of actors) {
      const v = pick(a);
      if (v === null) return null;
      total += v * (instances[a.actor] ?? 1);
    }
    return total;
  };
  const queueOpsAtAccepted = (): number | null => {
    let total: number | null = 0;
    for (const a of actors) {
      const q = a.queueOps as { boundAtOfferedEqualsAcceptedBound: number | null } | null;
      if (!q) continue;
      if (q.boundAtOfferedEqualsAcceptedBound === null) return null;
      total += q.boundAtOfferedEqualsAcceptedBound * (instances[a.actor] ?? 1);
    }
    return total;
  };

  const doUnits = sum((a) => a.doInvocationsPerDayBound);
  const aggPushes = sum((a) => a.aggregatePushesPerDayBound);
  const totals: Record<string, number | null> = {
    workerRequestsPerDay: sum((a) => a.workerRequestsPerDayBound),
    doInvocationsPerDay: doUnits !== null && aggPushes !== null ? doUnits + aggPushes : null,
    alarmsPerDay: sum((a) => a.alarmsPerDayBound),
    rowsWrittenPerDay: sum((a) => a.rowsWrittenPerDayBound),
    rowsReadPerDay: sum((a) => a.rowsReadPerDayBound),
    neuronsPerDay: sum((a) => a.neuronsPerDayBound),
    queueOpsPerDayAtAcceptedBound: queueOpsAtAccepted(),
  };

  const limits = planLimitsPerDay(plan);
  const limitFor: Record<string, string> = {
    workerRequestsPerDay: "workersRequestsPerDay",
    doInvocationsPerDay: "doRequestsPerDay",
    rowsWrittenPerDay: "doRowsWrittenPerDay",
    rowsReadPerDay: "doRowsReadPerDay",
    neuronsPerDay: "neuronsPerDay",
    queueOpsPerDayAtAcceptedBound: "queueOpsPerDay",
  };
  const verdicts: Record<string, "fits" | "over" | "unbounded"> = {};
  for (const [dim, limKey] of Object.entries(limitFor)) {
    const v = totals[dim];
    verdicts[dim] = v === null ? "unbounded" : v <= (limits[limKey] ?? Infinity) ? "fits" : "over";
  }
  const fitsPlan = Object.values(verdicts).includes("unbounded")
    ? null
    : Object.values(verdicts).every((v) => v === "fits");

  return {
    semantics:
      "Per actor-instance per UTC day, admitted load only (accepted events <= declared budgets). App totals scale by instances (default 1/actor). Slice bounds parameterized by assumedMaxItemsPerJob; an absolute bound at the 8MiB payload cap is included per slice. Paid limits are monthly-included amounts normalized per day (/30) for verdicts. doInvocationsPerDay includes aggregate companion pushes. Bounds are worst-case guarantees under the stated conditions (per-actor conditions list) — exceeding a bound means an assumption was violated (e.g. flood attempts, throwing slice hooks), not that the arithmetic is approximate.",
    certifiedMetrics: [
      "acceptedEventsPerDayBound",
      "alarmsPerDayBound (interval/slice components; deadline component conservative)",
      "doInvocationsPerDayBound (member units; companion pushes via drain bound)",
      "neuronsPerDayBound (charged estimate cap, not true billed neurons)",
      "slice chunksPerJob (AIMD replication, conditional on chunk completion)",
    ],
    conservativeMetrics: [
      "rowsWrittenPerDayBound / rowsReadPerDayBound (sound, observed ≤2.6× loose)",
      "notificationsPerDayBound (sound, loose)",
      "deadline alarm component (parse-due-only bound R+3 was 8× on Invoice sim)",
    ],
    asOf: PLAN_LIMITS.asOf,
    sources: [...PLAN_LIMITS.sources],
    plan,
    planLimitsPerDay: limits,
    assumedMaxItemsPerJob: assumedMaxItems,
    actors,
    appTotalsPerDay: totals,
    verdicts,
    fitsPlan,
  };
}

/** Human summary lines for build output. */
export function formatCertificateSummary(cert: Certificate): string[] {
  const t = cert.appTotalsPerDay;
  const fmt = (v: number | null | undefined) => (v === null || v === undefined ? "unbounded" : v.toLocaleString("en-US"));
  const lines = [
    `certificate (${cert.plan} plan, as of ${cert.asOf}; per-day bounds at assumed instances):`,
    `  workers req ${fmt(t.workerRequestsPerDay)} (${cert.verdicts["workerRequestsPerDay"]}), DO invocations ${fmt(t.doInvocationsPerDay)} (${cert.verdicts["doInvocationsPerDay"]}), alarms ${fmt(t.alarmsPerDay)}`,
    `  rows written ${fmt(t.rowsWrittenPerDay)} (${cert.verdicts["rowsWrittenPerDay"]}), rows read ${fmt(t.rowsReadPerDay)} (${cert.verdicts["rowsReadPerDay"]}), neurons ${fmt(t.neuronsPerDay)} (${cert.verdicts["neuronsPerDay"]})`,
    `  verdict: ${cert.fitsPlan === null ? "UNBOUNDED (no finite bound on some dimension — see certificate.json conditions)" : cert.fitsPlan ? "FITS plan at bound" : "OVER plan at bound (worst case; see certificate.json)"}`,
  ];
  return lines;
}
