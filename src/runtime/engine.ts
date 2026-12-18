/**
 * Still runtime engine (platform-agnostic core).
 *
 * The Durable Object adapter (do.ts) is a thin shell around this engine:
 * it binds the engine to DO storage + real alarms. Tests drive the engine
 * directly with an in-memory store and a fake clock, so all semantics
 * (silence detection, deadline reminders, proof closure, budgets) are
 * verifiable without Cloudflare.
 *
 * Hot-path notes (lowest CPU/memory/latency):
 *  - State, expectation metas, budget counters and the notification
 *    sequence are cached in memory after first load. A DO instance is
 *    single-threaded and events are serialized by the platform, so the
 *    cache cannot go stale within a wake; the store stays authoritative
 *    across hibernation. A ping event therefore does 2 writes
 *    (state + expectation meta; budget counters buffered) and zero reads in steady state.
 *  - Notifications are rare, so they are journaled to the store.
 */

/** Runtime config types (kept here so the runtime is self-contained in generated projects). */
export interface ActorBudget {
  cpuMs: number;
  /** -1 = unlimited. */
  writesPerDay: number;
  requestsPerDay: number;
  neuronsPerDay: number;
}

export type RuntimeAction =
  | { type: "setNow"; field: string }
  | { type: "set"; field: string; value: number | string | boolean | { ref: string } }
  | { type: "mark"; field: string }
  | { type: "parseDue" }
  | { type: "alert"; message?: string }
  | { type: "log"; message: string }
  | { type: "run"; name: string }
  | { type: "slice"; chunkSize: number; name: string; via?: "workflow" }
  | { type: "emit"; trigger: string }
  | { type: "setExpr"; field: string; expr: RuntimeExpr };

export type RuntimeExpr =
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  | { kind: "bool"; value: boolean }
  | { kind: "ref"; name: string }
  | { kind: "now" }
  | { kind: "bin"; op: "+" | "-" | "*" | "/"; left: RuntimeExpr; right: RuntimeExpr }
  | { kind: "cmp"; op: "<" | "<=" | ">" | ">=" | "==" | "!="; left: RuntimeExpr; right: RuntimeExpr }
  | { kind: "logic"; op: "&&" | "||"; left: RuntimeExpr; right: RuntimeExpr }
  | { kind: "not"; expr: RuntimeExpr };

export type RuntimeExpectation =
  | {
      kind: "interval";
      name: string;
      event: string;
      everyMs: number;
      afterMs: number;
      suspectAfterMs?: number;
      phi?: { suspectPhi: number; alertPhi: number };
      escalateTo: string[];
    }
  | {
      kind: "deadline";
      name: string;
      conditionField: string;
      byField: string;
      reminders: { offsetMs: number }[];
      proof?: string;
    };

export interface RuntimeAggregate {
  name: string;
  op: "mean" | "sum" | "count" | "max" | "min";
  field: string;
  everyMs?: number;
  idleMs?: number;
}

export interface ActorConfig {
  name: string;
  budget: ActorBudget;
  states: { name: string; type: string; initial: number | string | boolean }[];
  derived?: { name: string; expr: RuntimeExpr }[];
  handlers: { trigger: string; actions: RuntimeAction[] }[];
  expectations: RuntimeExpectation[];
  aggregates?: RuntimeAggregate[];
}

export interface Store {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  list(prefix: string, opts?: { limit?: number; startAfter?: string }): [string, unknown][];
}

export class MemoryStore implements Store {
  private map = new Map<string, unknown>();
  get(key: string): unknown {
    return this.map.get(key);
  }
  set(key: string, value: unknown): void {
    this.map.set(key, value);
  }
  delete(key: string): void {
    this.map.delete(key);
  }
  list(prefix: string, opts?: { limit?: number; startAfter?: string }): [string, unknown][] {
    let out = [...this.map.entries()]
      .filter(([k]) => k.startsWith(prefix) && (opts?.startAfter === undefined || k > opts.startAfter))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (opts?.limit !== undefined) out = out.slice(0, opts.limit);
    return out;
  }
}

// Phi math is injected (opts.phiImpl / adapter phiImpl()) so programs
// without phi expectations do not bundle phi.ts. Type-only import here.
import type { phiAccrual as PhiAccrualFn, phiThresholds as PhiThresholdsFn } from "./phi.js";
import type { parseDueText as ParseDueFn, ParseDueApply } from "./parseDue.js";
import type { DerivedImpl } from "./derived.js";
import type { AggEngineImpl } from "./aggregate.js";
import type { SliceImpl, SliceImplFactory } from "./slice.js";

/** Coalescing payload hash (engine-local; slice.ts keeps its own copy for slice acceptance — never compared across). */
function hashPayload(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

export type ParseDueImpl = typeof ParseDueFn;

export interface PhiImpl {
  phiAccrual: typeof PhiAccrualFn;
  phiThresholds: typeof PhiThresholdsFn;
}

export interface Notification {
  /** Monotonic journal sequence (assigned at notify time; undefined for ad-hoc objects). */
  seq?: number;
  ts: number;
  kind: "alert" | "remind" | "escalate" | "log" | "suspect";
  expectation?: string;
  message?: string;
  targets?: string[];
  alertCount?: number;
}

export interface HandleResult {
  ok: boolean;
  error?: string;
  notifications: Notification[];
  /** Set when the Workflows slice backend handled the event. */
  delegated?: "workflow";
  workflowId?: string;
}

export interface BatchEvent {
  trigger: string;
  payload?: string;
}

export interface BatchResult {
  ok: boolean;
  error?: string;
  results: HandleResult[];
  notifications: Notification[];
  /** Number of events accepted for processing. */
  count: number;
}

/** Hard cap on events per batch request (bounds one invocation's work). */
export const MAX_BATCH_EVENTS = 1000;

/** Shape validation shared by the engine batch API and the DO adapter (runs before any event is applied). */
export function validateBatchEvents(
  events: unknown,
): { ok: true; events: { trigger: string; payload: string }[] } | { ok: false; error: string } {
  if (!Array.isArray(events)) return { ok: false, error: "events must be an array" };
  if (events.length > MAX_BATCH_EVENTS) return { ok: false, error: `batch too large (max ${MAX_BATCH_EVENTS} events)` };
  const out: { trigger: string; payload: string }[] = [];
  for (const raw of events) {
    const e = raw as { trigger?: unknown; payload?: unknown } | null;
    if (!e || typeof e !== "object" || typeof e.trigger !== "string" || e.trigger.length === 0) {
      return { ok: false, error: "each event needs a non-empty string 'trigger'" };
    }
    if (e.payload !== undefined && typeof e.payload !== "string") {
      return { ok: false, error: "event 'payload' must be a string when present" };
    }
    out.push({ trigger: e.trigger, payload: e.payload ?? "" });
  }
  return { ok: true, events: out };
}

/** Runtime guard for handcrafted configs that bypass the checker's emit-cycle rejection. */
const MAX_EMIT_DEPTH = 64;

export interface EngineStatsSnapshot {
  actor: string;
  nextAlarmAt: number | null;
  notificationSeq: number;
  stats: {
    logicalWrites: number;
    rejectedRequests: number;
    rejectedWrites: number;
    maxEventWallMs: number;
    slicesCompleted: number;
    coalesced: number;
    slicesSuperseded: number;
  };
  derived: { computations: number; cacheHits: number };
  budgets: {
    requests: { spent: number; limit: number };
    writes: { spent: number; limit: number };
    neurons: { spent: number; limit: number };
  };
}

interface ExpectationMeta {
  createdAt: number;
  lastAt?: number;
  alerted?: boolean;
  alertCount?: number;
  lastFiredAt?: number;
  firedOffsets: number[];
  /** Recent inter-arrival gaps (ms) for phi-accrual, capped at 20. */
  intervals?: number[];
  suspectFired?: boolean;
  /** Cached phi threshold crossings (elapsed ms) recomputed when intervals change. */
  suspectElapsedMs?: number;
  alertElapsedMs?: number;
}

export interface EngineOptions {
  now?: () => number;
  /**
   * Phi-accrual implementation. Injected by the adapter/generated code only
   * for programs declaring phi expectations (keeps phi.ts out of bundles
   * that never use it). Without it, phi expectations degrade to fixed
   * thresholds (suspectAfterMs ?? afterMs/2, alert at afterMs hard cap).
   */
  phiImpl?: PhiImpl;
  /** Deterministic parse-due extractor; injected only for programs with parse-due handlers. */
  parseDueImpl?: ParseDueImpl;
  /**
   * Parse-due state application (Phase 4 E6 extraction to parseDue.ts).
   * Required alongside parseDueImpl when a parse-due action actually
   * extracts values; generated apps provide both together.
   */
  parseDueApply?: ParseDueApply;
  /** Derived-value evaluation (derived.ts); injected only for programs declaring derived values. */
  derivedImpl?: DerivedImpl;
  /** Aggregate stream bookkeeping (aggregate.ts); injected only for programs declaring aggregates. */
  aggImpl?: AggEngineImpl;
  /** Time-slicing implementation factory; injected only for programs with (non-workflow) slice actions. */
  sliceImplFactory?: SliceImplFactory;
  onNotify?: (n: Notification) => void;
  /**
   * Escape hatch for `run <name>` and slice item hooks. May be async;
   * returned promises are tracked and awaited via drainHooks() by the
   * adapter before it responds/flushes, so async hook work (bindings
   * calls, fetches) reliably completes within the request.
   */
  /**
   * Hook invocation. `meta.workKey` is the stable logical-work context for
   * durable effects (slice items: `slice:<hash>:<index>`); undefined for
   * plain event hooks unless the adapter supplies one.
   */
  customAction?: (name: string, payloadText: string, meta?: { workKey?: string }) => void | Promise<void>;
  /** Bounded notification journal retention. Default 1000. */
  maxNotifications?: number;
  /**
   * Request coalescing window (ms): identical trigger+payload events within
   * the window are served from the previous result — no budget spend, no
   * duplicate writes/notifications. Default 0 (off).
   */
  coalesceWindowMs?: number;
}

export function exprRefs(expr: RuntimeExpr, out = new Set<string>()): Set<string> {
  if (expr.kind === "ref") out.add(expr.name);
  else if (expr.kind === "bin" || expr.kind === "cmp" || expr.kind === "logic") {
    exprRefs(expr.left, out);
    exprRefs(expr.right, out);
  } else if (expr.kind === "not") exprRefs(expr.expr, out);
  return out;
}

export class BudgetExceeded extends Error {}

/** Finite non-negative integer for page offsets/sequence cursors; invalid input falls back. */
function sanitizeNonNegInt(v: number, fallback: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return fallback;
  return Math.floor(v);
}

/** Finite non-negative integer page limit; invalid/negative/non-finite input falls back to the default. */
function sanitizeLimit(v: number, fallback: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return fallback;
  return Math.floor(v);
}

/**
 * Per-instance serialization chain: runs async units of work one at a
 * time in arrival order. Durable Object input gates only serialize
 * around storage operations; an awaited non-storage operation (async
 * hook, AI call) opens the gate and the next event can interleave and
 * be overtaken by the first event's late writes. The adapter runs every
 * event/alarm through this chain so state transitions stay atomic
 * across awaits.
 */
export class SerialChain {
  private tail: Promise<unknown> | null = null;
  private inFlight = 0;
  private syncing = false;
  private reentrant: Array<() => void> = [];
  run<T>(fn: () => Promise<T> | T): Promise<T> {
    // Re-entrant call from the current run's synchronous prefix: queue it
    // behind the outer result (collected into the chain below) instead of
    // running inline, preserving serialization without allocating a
    // placeholder promise on every idle event.
    if (this.syncing) {
      return new Promise<T>((resolve, reject) => {
        this.reentrant.push(() => {
          let p: Promise<T>;
          try {
            p = Promise.resolve(fn());
          } catch (e) {
            reject(e);
            return;
          }
          p.then(resolve, reject);
        });
      });
    }
    // Idle fast path: invoke fn synchronously, then attach one settle
    // handler to track the chain. No placeholder promise / settle closure.
    if (this.inFlight === 0) {
      this.inFlight = 1;
      this.syncing = true;
      let result: Promise<T>;
      try {
        result = Promise.resolve(fn());
      } catch (e) {
        result = Promise.reject(e);
      }
      this.syncing = false;
      const queued = this.reentrant;
      if (queued.length) {
        this.reentrant = [];
        let chain: Promise<unknown> = result;
        for (const q of queued) {
          const runQ = () => q();
          chain = chain.then(runQ, runQ);
        }
        const done = () => {
          this.inFlight--;
          if (this.inFlight === 0) this.tail = null;
        };
        this.tail = chain.then(done, done);
        return result;
      }
      const done = () => {
        this.inFlight--;
        if (this.inFlight === 0) this.tail = null;
      };
      this.tail = result.then(done, done);
      return result;
    }
    this.inFlight++;
    const result = (this.tail ?? Promise.resolve()).then(fn, fn);
    const done = () => {
      this.inFlight--;
      if (this.inFlight === 0) this.tail = null;
    };
    this.tail = result.then(done, done);
    return result;
  }
}


interface EngineIndexes {
  handlersByTrigger: Map<string, RuntimeAction[]>;
  intervalByEvent: Map<string, string[]>;
  derivedByName: Map<string, RuntimeExpr>;
  derivedDeps: Map<string, Set<string>>;
  sliceList: { trigger: string; name: string; chunkSize: number }[];
  stateNames: Set<string>;
  /** Deadline condition field, or "paid" if such a Bool-ish field exists. */
  paidField?: string;
  intervalExpByName: Map<string, Extract<RuntimeExpectation, { kind: "interval" }>>;
  /** Transitive closure: state field -> derived names depending on it (directly or via other derived). */
  dependentsByField: Map<string, Set<string>>;
}

/** Build dispatch indexes once per config object, shared by all instances in the isolate. */
const INDEX_CACHE = new WeakMap<object, EngineIndexes>();

function buildIndexes(config: ActorConfig): EngineIndexes {
  const handlersByTrigger = new Map<string, RuntimeAction[]>();
  for (const h of config.handlers) {
    const existing = handlersByTrigger.get(h.trigger);
    if (existing) existing.push(...h.actions);
    else handlersByTrigger.set(h.trigger, [...h.actions]);
  }
  const derivedByName = new Map<string, RuntimeExpr>();
  const derivedDeps = new Map<string, Set<string>>();
  for (const d of config.derived ?? []) {
    derivedByName.set(d.name, d.expr);
    derivedDeps.set(d.name, exprRefs(d.expr));
  }
  const intervalByEvent = new Map<string, string[]>();
  for (const e of config.expectations) {
    if (e.kind !== "interval") continue;
    const list = intervalByEvent.get(e.event);
    if (list) list.push(e.name);
    else intervalByEvent.set(e.event, [e.name]);
  }
  const sliceList: EngineIndexes["sliceList"] = [];
  {
    const seen = new Set<string>();
    for (const h of config.handlers) {
      for (const a of h.actions) {
        if (a.type !== "slice") continue;
        const k = `${h.trigger}:${a.name}`;
        if (!seen.has(k)) {
          seen.add(k);
          sliceList.push({ trigger: h.trigger, name: a.name, chunkSize: a.chunkSize });
        }
      }
    }
  }
  const intervalExpByName = new Map<string, Extract<RuntimeExpectation, { kind: "interval" }>>();
  for (const e of config.expectations) if (e.kind === "interval") intervalExpByName.set(e.name, e);
  const dependentsByField = new Map<string, Set<string>>();
  {
    const directByRef = new Map<string, string[]>();
    for (const [name, deps] of derivedDeps) {
      for (const ref of deps) {
        const list = directByRef.get(ref);
        if (list) list.push(name);
        else directByRef.set(ref, [name]);
      }
    }
    for (const s of config.states) {
      const result = new Set<string>();
      const queue = [s.name];
      const seenRefs = new Set([s.name]);
      while (queue.length) {
        const ref = queue.pop() as string;
        for (const d of directByRef.get(ref) ?? []) {
          if (!result.has(d)) {
            result.add(d);
            if (!seenRefs.has(d)) {
              seenRefs.add(d);
              queue.push(d);
            }
          }
        }
      }
      if (result.size) dependentsByField.set(s.name, result);
    }
  }
  const stateNames = new Set(config.states.map((s) => s.name));
  const deadline = config.expectations.find((e) => e.kind === "deadline");
  const paidField =
    deadline && deadline.kind === "deadline" ? deadline.conditionField : stateNames.has("paid") ? "paid" : undefined;
  return { handlersByTrigger, intervalByEvent, derivedByName, derivedDeps, sliceList, stateNames, paidField, intervalExpByName, dependentsByField };
}

export class Engine {
  readonly stats = { logicalWrites: 0, rejectedRequests: 0, rejectedWrites: 0, maxEventWallMs: 0, slicesCompleted: 0, coalesced: 0, slicesSuperseded: 0 };
  readonly derivedStats = { computations: 0, cacheHits: 0 };
  nextAlarmAt: number | null = null;

  // In-memory caches (valid for this wake; see header note).
  private stateCache: Map<string, unknown> | null = null;
  private metaCache = new Map<string, ExpectationMeta>();
  // Budget counters: one in-memory tuple per wake, persisted as a single
  // `budget:counters` row [dayIndex, requests, writes, neurons] that rides
  // the event's blob flush (one key instead of per-day request/write keys).
  private budgetLoaded = false;
  private budgetDay = -1;
  private budgetReq = 0;
  private budgetWrt = 0;
  private budgetNeu = 0;
  private budgetDirty = false;
  private notifSeqCache: number | null = null;
  private collector: Notification[] | null = null;
  private initialized = false;
  private cachesLoaded = false;
  /** Per-event UTC day index: one clock read per event for budget-day derivation (CPU guardrail still reads the live clock). */
  private eventDayIndex: number | null = null;
  private readonly phiImpl?: PhiImpl;
  private readonly sliceImpl?: SliceImpl;
  private handlersByTrigger: Map<string, RuntimeAction[]>;
  private intervalByEvent: Map<string, string[]>;
  private derivedByName: Map<string, RuntimeExpr>;
  private derivedDeps: Map<string, Set<string>>;
  private derivedCache = new Map<string, number>();
  private readonly derivedImpl?: DerivedImpl;
  private readonly aggImpl?: AggEngineImpl;
  // Bound once at construction so delegate calls pass primitives, not
  // per-call context objects (Phase 4 E6 plumbing trim).
  private readonly boundGetField = (n: string) => this.getField(n);
  private readonly boundNow = () => this.now();
  private readonly boundSetField = (n: string, v: unknown) => this.setState(n, v);
  private readonly boundStateValue = (f: string) => this.stateCache?.get(f);
  private stateNames: Set<string>;
  private paidField?: string;
  private intervalExpByName: Map<string, Extract<RuntimeExpectation, { kind: "interval" }>>;
  private dependentsByField: Map<string, Set<string>>;
  private readonly hasPhi: boolean;
  private readonly singleInterval: Extract<RuntimeExpectation, { kind: "interval" }> | null;
  private pendingHooks: Promise<unknown>[] = [];

  private callCustom(name: string, payloadText: string, workKey?: string): void {
    const r = this.opts.customAction?.(name, payloadText, workKey !== undefined ? { workKey } : undefined);
    if (r && typeof (r as { then?: unknown }).then === "function") {
      this.pendingHooks.push(r as Promise<unknown>);
    }
  }

  /** Sync predicate so adapters can skip the drainHooks await entirely on idle wakes. */
  hasPendingHooks(): boolean {
    return this.pendingHooks.length > 0;
  }

  /** Await async hook work started by recent handleEvent/alarm calls. Rethrows the first hook rejection. */
  async drainHooks(): Promise<void> {
    if (!this.pendingHooks.length) return;
    const pending = this.pendingHooks.splice(0);
    const settled = await Promise.allSettled(pending);
    const rejected = settled.find((s) => s.status === "rejected") as PromiseRejectedResult | undefined;
    if (rejected) throw rejected.reason;
  }
  private coalesceCache = new Map<string, { at: number; result: HandleResult }>();
  private readonly sliceList: { trigger: string; name: string; chunkSize: number }[];
  /** Aggregate push streams by field: seq counter + pending absolute value (blob keys, zero marginal rows). */
  private readonly aggFields = new Map<string, { seqKey: string; pendingKey: string }>();

  constructor(
    readonly config: ActorConfig,
    private readonly store: Store,
    private readonly opts: EngineOptions = {},
  ) {
    this.phiImpl = opts.phiImpl;
    this.derivedImpl = opts.derivedImpl;
    this.aggImpl = opts.aggImpl;
    let indexes = INDEX_CACHE.get(config);
    if (!indexes) {
      indexes = buildIndexes(config);
      INDEX_CACHE.set(config, indexes);
    }
    this.handlersByTrigger = indexes.handlersByTrigger;
    this.intervalByEvent = indexes.intervalByEvent;
    this.derivedByName = indexes.derivedByName;
    this.derivedDeps = indexes.derivedDeps;
    this.sliceList = indexes.sliceList;
    this.sliceImpl = opts.sliceImplFactory?.({
      store: this.store,
      stats: this.stats,
      now: () => this.now(),
      callHook: (name, item, workKey) => this.callCustom(name, item, workKey),
      notify: (n) => this.notify(n),
      listSlices: () => this.sliceList,
    });
    this.stateNames = indexes.stateNames;
    this.paidField = indexes.paidField;
    this.intervalExpByName = indexes.intervalExpByName;
    this.dependentsByField = indexes.dependentsByField;
    this.hasPhi = config.expectations.some((e) => e.kind === "interval" && e.phi !== undefined);
    const only = config.expectations.length === 1 ? config.expectations[0] : undefined;
    this.singleInterval = !this.sliceImpl && only !== undefined && only.kind === "interval" && only.phi === undefined ? only : null;
    for (const agg of config.aggregates ?? []) {
      if (!this.aggFields.has(agg.field)) {
        this.aggFields.set(agg.field, {
          seqKey: `meta:aggseq:${agg.field}`,
          pendingKey: `meta:aggpending:${agg.field}`,
        });
      }
    }
  }

  /** Register initial aggregate values on first wake (member joins on first push). */
  private registerAggregates(): void {
    this.aggImpl?.register(this.store, this.aggFields, this.boundStateValue);
  }

  /** Pending absolute-value pushes per aggregate field (adapter drains to the companion DO). */
  pendingAggregates(): { field: string; seq: number; value: number }[] {
    return this.aggImpl ? this.aggImpl.pending(this.store, this.aggFields) : [];
  }

  /** Clear a pending push after the companion acked that exact seq. */
  noteAggAck(field: string, seq: number): void {
    this.aggImpl?.noteAck(this.store, this.aggFields, field, seq);
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private stateKey(name: string): string {
    return `state:${name}`;
  }
  private expKey(name: string): string {
    return `exp:${name}`;
  }
  /** Load today's counters once per wake; reset them when the UTC day rolls. */
  private ensureBudgetDay(): void {
    const dayIndex = this.eventDayIndex ?? Math.floor(this.now() / 86_400_000);
    if (this.budgetDay === dayIndex) return;
    if (!this.budgetLoaded) {
      this.budgetLoaded = true;
      const raw = this.store.get("budget:counters") as unknown;
      if (Array.isArray(raw) && Number(raw[0]) === dayIndex) {
        this.budgetDay = dayIndex;
        this.budgetReq = Number(raw[1]) || 0;
        this.budgetWrt = Number(raw[2]) || 0;
        this.budgetNeu = Number(raw[3]) || 0;
        return;
      }
    }
    this.budgetDay = dayIndex;
    this.budgetReq = 0;
    this.budgetWrt = 0;
    this.budgetNeu = 0;
    this.budgetDirty = true;
  }
  private budgetCount(kind: "requests" | "writes" | "neurons"): number {
    this.ensureBudgetDay();
    return kind === "requests" ? this.budgetReq : kind === "writes" ? this.budgetWrt : this.budgetNeu;
  }
  private bumpBudget(kind: "requests" | "writes", by = 1): void {
    // Hot-path optimization: unlimited budgets cost zero writes.
    const limit = kind === "requests" ? this.config.budget.requestsPerDay : this.config.budget.writesPerDay;
    if (limit < 0) return;
    this.bumpBudgetKind(kind, by);
  }

  private bumpBudgetKind(kind: "requests" | "writes" | "neurons", by = 1): void {
    this.ensureBudgetDay();
    if (kind === "requests") this.budgetReq += by;
    else if (kind === "writes") this.budgetWrt += by;
    else this.budgetNeu += by;
    this.budgetDirty = true;
  }

  /** Persist budget counters as one blob key (written once per unit of work). */
  flushCounters(): void {
    if (!this.budgetDirty) return;
    this.store.set("budget:counters", [this.budgetDay, this.budgetReq, this.budgetWrt, this.budgetNeu]);
    this.budgetDirty = false;
  }

  init(): void {
    if (this.initialized) return;
    this.initialized = true;
    if (this.store.get("meta:initialized")) {
      this.loadCaches();
      this.registerAggregates();
      // Cold-wake correctness: nextAlarmAt must be recomputed from persisted
      // metas, otherwise syncAlarm sees null and can delete a live alarm.
      this.recomputeNextAlarm();
      return;
    }
    for (const s of this.config.states) {
      if (this.store.get(this.stateKey(s.name)) === undefined) this.store.set(this.stateKey(s.name), s.initial);
    }
    const now = this.now();
    for (const e of this.config.expectations) {
      const key = this.expKey(e.name);
      if (this.store.get(key) === undefined) {
        this.store.set(key, { createdAt: now, firedOffsets: [] } satisfies ExpectationMeta);
      }
    }
    this.store.set("meta:initialized", true);
    this.loadCaches();
    this.registerAggregates();
    this.recomputeNextAlarm();
  }

  private loadCaches(): void {
    if (this.cachesLoaded) return;
    this.cachesLoaded = true;
    if (!this.stateCache) {
      // Batched cold-wake load: two prefix lists instead of S+E point gets.
      this.stateCache = new Map();
      const stored = new Map(this.store.list("state:"));
      for (const s of this.config.states) {
        this.stateCache.set(s.name, stored.get(this.stateKey(s.name)) ?? s.initial);
      }
    }
    const metas = new Map(this.store.list("exp:"));
    for (const e of this.config.expectations) {
      if (!this.metaCache.has(e.name)) {
        const meta = metas.get(this.expKey(e.name)) as ExpectationMeta | undefined;
        this.metaCache.set(e.name, meta ?? { createdAt: this.now(), firedOffsets: [] });
      }
    }
  }

  private getField(name: string): unknown {
    this.loadCaches();
    return this.stateCache?.get(name);
  }

  getState(): Record<string, unknown> {
    this.loadCaches();
    const out: Record<string, unknown> = {};
    for (const s of this.config.states) out[s.name] = this.stateCache?.get(s.name) ?? s.initial;
    for (const name of this.derivedByName.keys()) out[name] = this.getDerived(name);
    return out;
  }

  /** Incremental derived values: memoized, recomputed only when a dependency changed. */
  getDerived(name: string): number {
    if (!this.derivedImpl) {
      throw new Error(`derived value '${name}' requires derivedImpl injection (generated apps provide it when derived is declared)`);
    }
    return this.derivedImpl.getDerived(name, this.derivedByName, this.derivedCache, this.derivedStats, this.boundGetField, this.boundNow);
  }

  listNotifications(limit = 100, offset = 0, kind?: string): Notification[] {
    const lim = sanitizeLimit(limit, 100);
    const off = sanitizeNonNegInt(offset, 0);
    if (kind === undefined) {
      const entries = this.store.list("notif:", { limit: off + lim });
      return entries.slice(off).map(([, v]) => v as Notification);
    }
    // Filtered listing scans the journal (bounded by the retention cap),
    // then paginates the matching entries.
    return this.store
      .list("notif:")
      .map(([, v]) => v as Notification)
      .filter((n) => n.kind === kind)
      .slice(off, off + lim);
  }

  /** Highest journal seq assigned so far (0 if none). Blob-cached read. */
  latestNotificationSeq(): number {
    return Number(this.store.get("meta:notifSeq") ?? 0);
  }

  /**
   * Journal entries with seq > `seq`, oldest first. Storage scans from
   * the cursor key (zero-padded seqs sort lexicographically), so a
   * caught-up reader transfers 0 rows instead of the whole journal.
   */
  notificationsAfter(seq: number, limit = 1000, kind?: string): Notification[] {
    const safeSeq = sanitizeNonNegInt(seq, 0);
    const safeLimit = sanitizeLimit(limit, 1000);
    const after = `notif:${String(safeSeq).padStart(8, "0")}`;
    const rows = this.store.list("notif:", { startAfter: after, limit: safeLimit }).map(([, v]) => v as Notification);
    return kind === undefined ? rows : rows.filter((n) => n.kind === kind);
  }

  /**
   * Point-in-time observability snapshot for GET /stats: engine counters,
   * derived cache stats, next alarm and today's budget counters. Reading
   * budgets may load today's counters from the store (no writes).
   */
  statsSnapshot(): EngineStatsSnapshot {
    const b = this.config.budget;
    return {
      actor: this.config.name,
      nextAlarmAt: this.nextAlarmAt,
      notificationSeq: this.notifSeqCache ?? this.latestNotificationSeq(),
      stats: { ...this.stats },
      derived: { ...this.derivedStats },
      budgets: {
        requests: { spent: b.requestsPerDay >= 0 ? this.budgetCount("requests") : 0, limit: b.requestsPerDay },
        writes: { spent: b.writesPerDay >= 0 ? this.budgetCount("writes") : 0, limit: b.writesPerDay },
        neurons: { spent: b.neuronsPerDay >= 0 ? this.budgetCount("neurons") : 0, limit: b.neuronsPerDay },
      },
    };
  }

  private notify(n: Notification): void {
    if (this.notifSeqCache === null) this.notifSeqCache = Number(this.store.get("meta:notifSeq") ?? 0);
    const seq = ++this.notifSeqCache;
    n.seq = seq;
    this.store.set("meta:notifSeq", seq);
    const key = `notif:${String(seq).padStart(8, "0")}`;
    this.store.set(key, n);
    const cap = this.opts.maxNotifications ?? 1000;
    if (seq > cap) this.store.delete(`notif:${String(seq - cap).padStart(8, "0")}`);
    this.collector?.push(n);
    this.opts.onNotify?.(n);
  }

  /**
   * Charge neurons against the daily neurons budget (hard gate).
   * Throws BudgetExceeded when the budget would be exceeded.
   * Custom hooks that call AI should charge here first.
   */
  spendNeurons(n: number): void {
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) {
      throw new RangeError(`spendNeurons: n must be a finite non-negative number (got ${String(n)})`);
    }
    if (n === 0) return;
    const limit = this.config.budget.neuronsPerDay;
    if (limit < 0) return;
    this.ensureBudgetDay();
    if (this.budgetNeu + n > limit) {
      throw new BudgetExceeded(`neurons budget exceeded (${limit}/day)`);
    }
    this.budgetNeu += n;
    this.budgetDirty = true;
  }

  neuronsSpentToday(): number {
    return this.budgetCount("neurons");
  }

  /**
   * Charge `n` durable-effect journal rows against the writes budget
   * (hard gate, like spendNeurons): generated infrastructure writes count
   * against the declared budget instead of bypassing it.
   */
  chargeWrites(n: number): void {
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) {
      throw new RangeError(`chargeWrites: n must be a finite non-negative number (got ${String(n)})`);
    }
    if (n === 0) return;
    const limit = this.config.budget.writesPerDay;
    this.ensureBudgetDay();
    if (limit >= 0 && this.budgetWrt + n > limit) {
      throw new BudgetExceeded(`writes budget exceeded (${limit}/day)`);
    }
    this.budgetWrt += n;
    this.budgetDirty = true;
  }

  /** Public state write for custom-action hooks. Counts against the writes budget like any set. */
  setField(field: string, value: unknown): void {
    this.setState(field, value);
  }

  private setState(field: string, value: unknown): void {
    const limit = this.config.budget.writesPerDay;
    if (limit >= 0) {
      this.ensureBudgetDay();
      if (this.budgetWrt >= limit) {
        this.stats.rejectedWrites++;
        throw new BudgetExceeded(`writes budget exceeded (${limit}/day)`);
      }
      this.budgetWrt++;
      this.budgetDirty = true;
    }
    this.stats.logicalWrites++;
    if (!this.cachesLoaded) this.loadCaches();
    this.stateCache?.set(field, value);
    this.store.set(`state:${field}`, value);
    // Aggregate push stream: allocate seq + absolute pending value in the
    // same blob epoch (meta: keys coalesce into the event's one blob row).
    const aggKeys = this.aggFields.size ? this.aggFields.get(field) : undefined;
    if (aggKeys && typeof value === "number" && Number.isFinite(value)) {
      const seq = Number(this.store.get(aggKeys.seqKey) ?? 0) + 1;
      this.store.set(aggKeys.seqKey, seq);
      this.store.set(aggKeys.pendingKey, { seq, value });
    }
    // Incremental invalidation via precomputed transitive closure
    // (field -> dependent derived, built once in buildIndexes): O(affected).
    this.derivedImpl?.invalidate(this.derivedCache, this.dependentsByField, field);
  }

  private expMeta(name: string): ExpectationMeta {
    this.loadCaches();
    let meta = this.metaCache.get(name);
    if (!meta) {
      meta = { createdAt: this.now(), firedOffsets: [] };
      this.metaCache.set(name, meta);
      this.store.set(this.expKey(name), meta);
    }
    return meta;
  }
  private saveExpMeta(name: string, meta: ExpectationMeta): void {
    this.metaCache.set(name, meta);
    this.store.set(this.expKey(name), meta);
  }

  /**
   * Charge one request against the daily budget. Returns an error string
   * when the budget is spent, else undefined. Used by handleEvent and by
   * the DO adapter's workflow-delegation path (same accounting).
   */
  consumeRequest(): string | undefined {
    const limit = this.config.budget.requestsPerDay;
    if (limit >= 0) {
      this.ensureBudgetDay();
      if (this.budgetReq >= limit) {
        this.stats.rejectedRequests++;
        return `requests budget exceeded (${limit}/day)`;
      }
      this.budgetReq++;
      this.budgetDirty = true;
    }
    return undefined;
  }

  /** Nested batch depth: inside a batch, counter flushes and alarm recomputes defer to the batch boundary. */
  private batchDepth = 0;

  handleEvent(trigger: string, payloadText = ""): HandleResult {
    this.init();
    const prevEventDay = this.eventDayIndex;
    this.eventDayIndex = Math.floor(this.now() / 86_400_000);
    try {
      const coalesceWindow = this.opts.coalesceWindowMs ?? 0;
      const coalesceKey = coalesceWindow > 0 ? `${trigger}:${hashPayload(payloadText)}` : null;
      if (coalesceKey) {
        const prev = this.coalesceCache.get(coalesceKey);
        if (prev && this.now() - prev.at < coalesceWindow) {
          this.stats.coalesced++;
          return { ok: prev.result.ok, error: prev.result.error, notifications: [] };
        }
      }
      const notifications: Notification[] = [];
      const prevCollector = this.collector;
      this.collector = notifications;
      try {
        const reqError = this.consumeRequest();
        if (reqError) return { ok: false, error: reqError, notifications };

        const now = this.now();
        const startedAt = now;
        // Feed interval expectations observing this event (precomputed map).
        this.feedIntervals(trigger, now);
        this.runActions(trigger, payloadText, now, 0);
        // CPU guardrail (wall-clock approximation of CPU; advisory):
        const elapsed = this.now() - startedAt;
        if (elapsed > this.stats.maxEventWallMs) this.stats.maxEventWallMs = elapsed;
        if (this.config.budget.cpuMs > 0 && elapsed > this.config.budget.cpuMs) {
          this.notify({
            ts: this.now(),
            kind: "log",
            message: `cpu budget approx exceeded: ~${elapsed}ms > ${this.config.budget.cpuMs}ms budget`,
          });
        }
        // Counters ride the same blob flush as state/meta in production
        // (budget: keys are blob keys), so persisting them per event costs
        // no extra rows and makes budgets exact across wakes. Inside a
        // batch both the counter flush and the alarm recompute are deferred
        // to the batch boundary (one flush, one recompute per request).
        if (this.batchDepth === 0) {
          this.flushCounters();
          this.recomputeNextAlarm();
        }
        const result: HandleResult = { ok: true, notifications };
        if (coalesceKey) {
          if (this.coalesceCache.size > 1000) {
            const oldest = this.coalesceCache.keys().next().value;
            if (oldest !== undefined) this.coalesceCache.delete(oldest);
          }
          this.coalesceCache.set(coalesceKey, { at: now, result });
        }
        return result;
      } catch (e) {
        if (e instanceof BudgetExceeded) {
          if (this.batchDepth === 0) {
            this.flushCounters();
            this.recomputeNextAlarm();
          }
          return { ok: false, error: e.message, notifications };
        }
        throw e;
      } finally {
        this.collector = prevCollector;
      }
    } finally {
      this.eventDayIndex = prevEventDay;
    }
  }

  /**
   * Process several events in one unit of work: identical per-event
   * semantics (budgets, coalescing, notifications), with counter flushes
   * and alarm recompute deferred to the batch boundary. Invalid batches
   * are rejected before any event runs.
   */
  handleEventBatch(events: readonly BatchEvent[]): BatchResult {
    const reject = (error: string): BatchResult => ({ ok: false, error, results: [], notifications: [], count: 0 });
    const checked = validateBatchEvents(events);
    if (!checked.ok) return reject(checked.error);
    const prepared = checked.events;
    if (prepared.length === 0) return { ok: true, results: [], notifications: [], count: 0 };
    this.init();
    const results: HandleResult[] = [];
    const notifications: Notification[] = [];
    let ok = true;
    this.batchDepth++;
    try {
      for (const e of prepared) {
        const r = this.handleEvent(e.trigger, e.payload);
        results.push(r);
        if (r.notifications.length) notifications.push(...r.notifications);
        if (!r.ok) ok = false;
      }
    } finally {
      this.batchDepth--;
      this.flushCounters();
      this.recomputeNextAlarm();
    }
    return { ok, results, notifications, count: prepared.length };
  }

  /** Update interval-expectation meta for a delivered trigger (external or emitted). */
  private feedIntervals(trigger: string, now: number): void {
    const names = this.intervalByEvent.get(trigger);
    if (names === undefined) return;
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      let meta = this.metaCache.get(name);
      if (meta === undefined) meta = this.expMeta(name);
      if (this.hasPhi) {
        const exp = this.intervalExpByName.get(name);
        // Interval history is only maintained for phi expectations (zero
        // allocation on the plain fixed-timeout hot path).
        if (exp?.phi && meta.lastAt !== undefined && now > meta.lastAt) {
          meta.intervals = [...(meta.intervals ?? []), now - meta.lastAt].slice(-20);
          if (meta.intervals.length >= 3) {
            const th = this.phiImpl
              ? this.phiImpl.phiThresholds(meta.intervals, exp.phi.suspectPhi, exp.phi.alertPhi)
              : { suspectMs: exp.suspectAfterMs ?? exp.afterMs / 2, alertMs: exp.afterMs };
            meta.suspectElapsedMs = th.suspectMs;
            meta.alertElapsedMs = th.alertMs;
          }
        }
      }
      meta.lastAt = now;
      meta.alerted = false;
      meta.alertCount = 0;
      meta.suspectFired = false;
      this.metaCache.set(name, meta);
      this.store.set(this.expKey(name), meta);
    }
  }

  /** Execute a trigger's handler actions; `emit` dispatches the target inline. */
  private runActions(trigger: string, payloadText: string, now: number, depth: number): void {
    const actions = this.handlersByTrigger.get(trigger);
    if (!actions) return;
    for (const a of actions) {
      switch (a.type) {
        case "setNow":
          this.setState(a.field, now);
          break;
        case "set": {
          const v =
            a.value !== null && typeof a.value === "object" && "ref" in a.value
              ? this.getField(String((a.value as { ref: string }).ref))
              : a.value;
          this.setState(a.field, v);
          break;
        }
        case "mark":
          this.setState(a.field, true);
          break;
        case "alert":
          this.notify({ ts: now, kind: "alert", message: a.message });
          break;
        case "log":
          this.notify({ ts: now, kind: "log", message: a.message });
          break;
        case "parseDue":
          this.applyParseDue(payloadText);
          break;
        case "run":
          this.callCustom(a.name, payloadText);
          break;
        case "slice":
          if (!this.sliceImpl) throw new Error("slice actions require sliceImplFactory injection (generated apps provide it when slice is declared)");
          this.sliceImpl.step(trigger, a.name, a.chunkSize, payloadText, now);
          break;
        case "emit": {
          if (depth >= MAX_EMIT_DEPTH) {
            throw new Error(`emit depth exceeded (${MAX_EMIT_DEPTH}) while dispatching '${a.trigger}' — emitted events must be acyclic`);
          }
          // Emitted events run inline at this point in the action list, share
          // the invocation timestamp and payload, feed the target trigger's
          // interval expectations, and do not consume an extra request.
          this.feedIntervals(a.trigger, now);
          this.runActions(a.trigger, payloadText, now, depth + 1);
          break;
        }
        case "setExpr":
          if (!this.derivedImpl) throw new Error("setExpr actions require derivedImpl injection (generated apps provide it when setExpr/derived is declared)");
          this.setState(
            a.field,
            a.expr.kind === "cmp" || a.expr.kind === "logic" || a.expr.kind === "not"
              ? this.derivedImpl.evalBool(a.expr, this.derivedByName, this.derivedCache, this.derivedStats, this.boundGetField, this.boundNow)
              : this.derivedImpl.evalExpr(a.expr, this.derivedByName, this.derivedCache, this.derivedStats, this.boundGetField, this.boundNow),
          );
          break;
      }
    }
  }

  private applyParseDue(text: string): void {
    // Deterministic only in the engine: the AI fallback lives in the
    // adapter (aiFallbackPayload), which rewrites the payload before
    // handleEvent — the engine aiParse branch was dead in generated apps.
    this.applyParsed(this.opts.parseDueImpl ? this.opts.parseDueImpl(text) : {});
  }

  private applyParsed(parsed: { amount?: number; dueMs?: number }): void {
    // Application logic lives in parseDue.ts (Phase 4 E6); the delegate
    // is injected alongside parseDueImpl by generated apps. Standalone
    // engines that inject only the extractor get an explicit error
    // instead of silently dropping extracted values.
    const apply = this.opts.parseDueApply;
    if (!apply) {
      if (parsed.amount === undefined && parsed.dueMs === undefined) return;
      throw new Error("parse-due application requires parseDueApply injection (generated apps provide it when parse-due is declared)");
    }
    apply(this.stateNames, this.paidField, this.boundGetField, this.boundSetField, parsed);
  }

  /** Fire anything due at `now` (called by the DO alarm). Returns fired notifications. */
  alarm(): Notification[] {
    this.init();
    const fired: Notification[] = [];
    const prevCollector = this.collector;
    const prevEventDay = this.eventDayIndex;
    this.collector = fired;
    this.eventDayIndex = Math.floor(this.now() / 86_400_000);
    try {
      const now = this.now();
      // Continue any in-flight time-sliced work first.
      this.sliceImpl?.continueDue(now);
      for (const e of this.config.expectations) {
        const meta = this.expMeta(e.name);
        if (e.kind === "interval") {
          const base = meta.lastAt ?? meta.createdAt;
          const elapsed = now - base;
          const phiVal =
            e.phi && this.phiImpl && meta.intervals && meta.intervals.length >= 3 ? this.phiImpl.phiAccrual(elapsed, meta.intervals) : undefined;
          const alertDue =
            !meta.alerted &&
            (elapsed >= e.afterMs || (phiVal !== undefined && e.phi !== undefined && phiVal >= e.phi.alertPhi - 1e-9));
          if (alertDue) {
            meta.suspectFired = true;
            meta.alerted = true;
            meta.alertCount = 1;
            meta.lastFiredAt = now;
            this.saveExpMeta(e.name, meta);
            const n: Notification = {
              ts: now,
              kind: "alert",
              expectation: e.name,
              message: `silence: no '${e.event}' for ${now - base}ms`,
              targets: e.escalateTo,
              alertCount: 1,
            };
            this.notify(n);
            if (e.escalateTo.length > 0) this.notify({ ...n, kind: "escalate", ts: now });
          } else if (
            !meta.alerted &&
            !meta.suspectFired &&
            ((e.suspectAfterMs !== undefined && elapsed >= e.suspectAfterMs) ||
              (phiVal !== undefined && e.phi !== undefined && phiVal >= e.phi.suspectPhi - 1e-9))
          ) {
            meta.suspectFired = true;
            this.saveExpMeta(e.name, meta);
            this.notify({
              ts: now,
              kind: "suspect",
              expectation: e.name,
              message: `suspect silence: no '${e.event}' for ${elapsed}ms${phiVal !== undefined ? ` (phi ${phiVal.toFixed(2)})` : ""}`,
              targets: e.escalateTo,
            });
          } else if (meta.alerted && meta.lastFiredAt !== undefined && now - meta.lastFiredAt >= e.afterMs) {
            meta.alertCount = (meta.alertCount ?? 0) + 1;
            meta.lastFiredAt = now;
            this.saveExpMeta(e.name, meta);
            this.notify({
              ts: now,
              kind: "alert",
              expectation: e.name,
              message: `still silent: no '${e.event}'`,
              targets: e.escalateTo,
              alertCount: meta.alertCount,
            });
          }
        } else {
          if (this.getField(e.conditionField) === true) continue;
          const due = Number(this.getField(e.byField) ?? 0);
          if (!due) continue;
          for (const r of e.reminders) {
            const at = due + r.offsetMs;
            if (now >= at && !meta.firedOffsets.includes(r.offsetMs)) {
              meta.firedOffsets.push(r.offsetMs);
              this.saveExpMeta(e.name, meta);
              this.notify({
                ts: now,
                kind: "remind",
                expectation: e.name,
                message: `deadline reminder (offset ${r.offsetMs}ms)${e.proof ? ` — proof: ${e.proof}` : ""}`,
              });
            }
          }
        }
      }
      this.flushCounters();
      this.recomputeNextAlarm();
      return fired;
    } finally {
      this.collector = prevCollector;
      this.eventDayIndex = prevEventDay;
    }
  }

  recomputeNextAlarm(): number | null {
    const single = this.singleInterval;
    if (single !== null) {
      const meta = this.metaCache.get(single.name) ?? this.expMeta(single.name);
      const base = meta.lastAt ?? meta.createdAt;
      let best: number | null = null;
      if (!meta.alerted) {
        best = base + single.afterMs;
        if (single.suspectAfterMs !== undefined && !meta.suspectFired) {
          const t = base + single.suspectAfterMs;
          if (t < best) best = t;
        }
      } else if (meta.lastFiredAt !== undefined) {
        best = meta.lastFiredAt + single.afterMs;
      }
      this.nextAlarmAt = best;
      return best;
    }
    this.loadCaches();
    let best: number | null = null;
    const consider = (t: number) => {
      if (best === null || t < best) best = t;
    };
    // In-flight slices continue ASAP via the alarm.
    if (this.sliceImpl?.hasInFlight()) consider(this.now());
    for (const e of this.config.expectations) {
      const meta = this.expMeta(e.name);
      if (e.kind === "interval") {
        const base = meta.lastAt ?? meta.createdAt;
        if (!meta.alerted) {
          consider(base + e.afterMs);
          if (e.suspectAfterMs !== undefined && !meta.suspectFired) consider(base + e.suspectAfterMs);
          if (e.phi) {
            // Progress guarantee: a phi candidate at/below now must not
            // reschedule at the same instant forever (rounding at the
            // threshold). Nudge +1s: phi grows monotonically with elapsed,
            // so the retry crosses the threshold.
            const nowMs = this.now();
            if (meta.suspectElapsedMs !== undefined && !meta.suspectFired) {
              const t = base + meta.suspectElapsedMs;
              consider(t <= nowMs ? nowMs + 1000 : t);
            }
            if (meta.alertElapsedMs !== undefined) {
              const t = base + meta.alertElapsedMs;
              consider(t <= nowMs ? nowMs + 1000 : t);
            }
          }
        } else if (meta.lastFiredAt !== undefined) consider(meta.lastFiredAt + e.afterMs);
      } else {
        if (this.getField(e.conditionField) === true) continue;
        const due = Number(this.getField(e.byField) ?? 0);
        if (!due) continue;
        for (const r of e.reminders) {
          if (!meta.firedOffsets.includes(r.offsetMs)) consider(due + r.offsetMs);
        }
      }
    }
    this.nextAlarmAt = best;
    return this.nextAlarmAt;
  }
}

/**
 * Write-batching buffer: collapses many logical writes into few sink
 * writes. Tradeoff (documented): buffered entries live in memory; a
 * crash before flush loses them. Use for counters/analytics, not for
 * critical state (engine state writes go straight to the store).
 */
export class WriteBatcher {
  readonly stats = { sets: 0, flushes: 0, entriesFlushed: 0 };
  private buffer = new Map<string, unknown>();
  private lastFlush: number;
  constructor(
    private readonly sink: (entries: [string, unknown][]) => void,
    private readonly opts: { maxBatch?: number; flushIntervalMs?: number; now?: () => number } = {},
  ) {
    this.lastFlush = this.now();
  }
  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }
  set(key: string, value: unknown): void {
    this.stats.sets++;
    this.buffer.set(key, value);
    if (this.buffer.size >= (this.opts.maxBatch ?? 100)) this.flush();
  }
  get(key: string): unknown {
    return this.buffer.has(key) ? this.buffer.get(key) : undefined;
  }
  tick(): void {
    if (this.buffer.size && this.now() - this.lastFlush >= (this.opts.flushIntervalMs ?? 60_000)) this.flush();
  }
  flush(): void {
    if (!this.buffer.size) return;
    const entries = [...this.buffer.entries()];
    this.buffer.clear();
    this.sink(entries);
    this.stats.flushes++;
    this.stats.entriesFlushed += entries.length;
    this.lastFlush = this.now();
  }
  get pending(): number {
    return this.buffer.size;
  }
}

/**
 * Time-slicing: process items in budgeted chunks so no single invocation
 * exceeds a work budget (the pattern a compiler pass generates from a
 * `budget cpu` clause once work is too large for one invocation).
 */
export class Slicer<T> {
  private index = 0;
  readonly stats = { chunks: 0, processed: 0 };
  constructor(
    private readonly items: readonly T[],
    private readonly chunkSize: number,
    private readonly fn: (item: T, index: number) => void,
  ) {
    if (chunkSize <= 0) throw new Error("chunkSize must be positive");
  }
  /** Process one chunk. Returns {done} when all items are processed. */
  next(): { done: boolean } {
    if (this.index >= this.items.length) return { done: true };
    const end = Math.min(this.items.length, this.index + this.chunkSize);
    for (; this.index < end; this.index++) {
      this.fn(this.items[this.index], this.index);
    }
    this.stats.chunks++;
    this.stats.processed = this.index;
    return { done: this.index >= this.items.length };
  }
  runAll(): void {
    let r = this.next();
    while (!r.done) r = this.next();
  }
}
