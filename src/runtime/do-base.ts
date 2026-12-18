/// <reference types="@cloudflare/workers-types" />
/**
 * Durable Object adapter for the Still engine.
 *
 * Generated actor classes extend StillActor and only supply their config.
 * This adapter binds the platform-agnostic Engine to:
 *  - SQLite-backed DO storage (synchronous KV API),
 *  - one self-rearming alarm (set exactly at the next expectation deadline,
 *    never polled — the documented pattern for many timers on one alarm),
 *  - an optional outbound webhook (env.STILL_WEBHOOK_URL) for notifications
 *    (point it at a Telegram/Discord relay or any webhook sink).
 */

import { DurableObject } from "cloudflare:workers";
import type { BindingsFxDeps, StillBindings, WorkflowBindingLike } from "./bindings.js";
import type { DurableFx } from "./effects.js";
import { applyAggDelta, computeAggField, pruneAggIdle, type AggMembers } from "./aggregate.js";
import { areaStatus, type AreaMember } from "./area.js";
import { BlobKvStore } from "./blobstore.js";
import { MAX_EVENT_BYTES } from "./security.js";
import { collectStreamText } from "./stream.js";
import { BudgetExceeded, Engine, MAX_BATCH_EVENTS, SerialChain, validateBatchEvents, type ActorConfig, type Notification, type ParseDueImpl, type PhiImpl } from "./engine.js";
import type { SliceImplFactory } from "./slice.js";
import type { DerivedImpl } from "./derived.js";
import type { ParseDueApply } from "./parseDue.js";
import type { AggEngineImpl, AggregatePushImpl, AggPushHost } from "./aggregate.js";

export class StillActorBase extends DurableObject {
  static readonly __stillConfig: ActorConfig;
  protected readonly engine: Engine;
  protected readonly blobStore: BlobKvStore;
  private readonly eventChain = new SerialChain();
  private readonly viaSliceByTrigger = new Map<string, { chunkSize: number; name: string }>();
  /** Durable-effects machinery (see effects.ts). Journaling lives in the
   *  fx variant (do-fx.ts) so lite/ai bundles exclude effects.ts entirely;
   *  consumer dedupe (seen-window) stays here for every variant. The
   *  AsyncLocalStorage work-key context likewise lives ONLY in do-fx.ts
   *  (Phase 4 E1): lite/ai graphs then contain zero node:* imports, so
   *  wrangler need not inject nodejs_compat polyfills for them. */
  private durableFx: DurableFx | null = null;
  private fxEnabled = false;
  /** True when the actor has no async work possible: events run to completion synchronously. */
  private syncOnly = false;
  private aiParseActive = false;
  private webhookConfigured = false;
  private fxRetryAt: number | null = null;
  private fxRetryDelay = 1000;
  /** Next coalesced aggregate push time (folded into the alarm schedule). */
  private aggRetryAt: number | null = null;
  private fxSeenCache: Set<string> | null = null;

  /** Bindings variants opt in: queue sends become journaled + replayed. */
  protected enableDurableFx(): void {
    this.fxEnabled = true;
  }

  /** Deps handed to StillBindings by the bindings variants. */
  protected get fxBindingsDeps(): BindingsFxDeps {
    this.fxEnabled = true;
    if (!this.durableFx) throw new Error("durable effects not enabled in this build");
    return { fx: this.durableFx };
  }

  /**
   * DurableFx factory: overridden by StillActorFx (do-fx.ts) in bindings
   * variants; null in lite/ai builds (no journaled sends, dedupe only).
   * Called from the base constructor — implementations must only use
   * base-class state already initialized there (blobStore, engine, env).
   */
  protected createDurableFx(): DurableFx | null {
    return null;
  }

  protected fxInstanceName(): string {
    return (this.ctx.id as { name?: string }).name ?? "default";
  }

  /**
   * Work-key context for durable sends made from notify/hook callbacks.
   * Base (lite/ai) builds have no DurableFx consumer, so the context is
   * a plain direct call; StillActorFx (do-fx.ts) overrides with the real
   * AsyncLocalStorage so journaled sends capture the stable logical key
   * exactly as before. Called only after construction completes.
   */
  protected fxRun<T>(store: { workKey?: string }, fn: () => T): T {
    void store;
    return fn();
  }

  protected fxWorkKey(): string | undefined {
    return undefined;
  }

  // Consumer seen-window (mirrors effects.ts fxSeen* helpers; inlined here
  // so effects.ts stays out of lite/ai bundles). Keep semantics in sync:
  // key meta:fxSeen, FIFO window 1024, blob-committed. Default storage is
  // the simple v1 {ids:[...]} form; the fx variant (do-fx.ts) overrides
  // these three methods with the Phase 4 E3 v2 packed encoding so lite/ai
  // bundles pay no encoding machinery for a path they never exercise
  // (fx ids only arrive via the bindings queue consumer).
  protected fxSeenSet(): Set<string> {
    if (!this.fxSeenCache) {
      const raw = this.blobStore.get("meta:fxSeen") as { ids?: string[] } | undefined;
      this.fxSeenCache = new Set(Array.isArray(raw?.ids) ? raw.ids : []);
    }
    return this.fxSeenCache;
  }

  protected fxSeenHas(fx: string): boolean {
    return this.fxSeenSet().has(fx);
  }

  protected fxSeenAdd(fx: string): void {
    const set = this.fxSeenSet();
    if (!set.has(fx)) {
      set.add(fx);
      while (set.size > 1024) set.delete(set.values().next().value as string);
    }
    this.blobStore.set("meta:fxSeen", { ids: [...set] });
  }

  /** Lazily resolve the aggregate push implementation once (sync; lets the hot path skip the await when null). */
  private hasAggregatePush(): boolean {
    if (!this.aggPushInstTried) {
      this.aggPushInstTried = true;
      this.aggPushInst = this.aggregatePushImpl();
    }
    return this.aggPushInst !== null;
  }

  /**
   * Push pending aggregate values to the companion AggregateWatch (absolute
   * value + per-member seq; companion applies idempotently). Failures keep
   * the pending entry for replay on the next wake/event/alarm. Acks are
   * buffered writes; the caller's flush commits them with the event.
   * Implementation lives in aggregate.ts, injected only for aggregate
   * programs (Phase 4 E6); no-op otherwise.
   */
  private async pushPendingAggregates(): Promise<void> {
    if (!this.hasAggregatePush()) return;
    const inst = this.aggPushInst;
    if (!inst) return;
    this.aggPushHost ??= {
      aggregates: this.engine.config.aggregates,
      pending: () => this.engine.pendingAggregates(),
      noteAck: (field, seq) => this.engine.noteAggAck(field, seq),
      blobGet: (k) => this.blobStore.get(k),
      blobSet: (k, v) => this.blobStore.set(k, v),
      aggregateNamespace: () => {
        const bindingName = `${this.engine.config.name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_AGGREGATE`;
        return (this.env as Record<string, unknown>)[bindingName] as ReturnType<AggPushHost["aggregateNamespace"]>;
      },
      instanceName: () => this.fxInstanceName(),
      setRetryAt: (v) => { this.aggRetryAt = v; },
    };
    await inst.push(this.aggPushHost);
  }

  /** Replay pending durable-effect intents; arm a backoff retry alarm while any remain. */
  private async replayFxBestEffort(): Promise<void> {
    if (!this.fxEnabled || !this.durableFx) return;
    const fx = this.durableFx;
    if (fx.pendingCount() === 0) {
      this.fxRetryAt = null;
      this.fxRetryDelay = 1000;
      return;
    }
    try {
      const r = await fx.replayPending();
      if (r.remaining === 0) {
        this.fxRetryAt = null;
        this.fxRetryDelay = 1000;
      } else {
        this.fxRetryAt = Date.now() + this.fxRetryDelay;
        this.fxRetryDelay = Math.min(60_000, this.fxRetryDelay * 2);
      }
    } catch {
      this.fxRetryAt = Date.now() + this.fxRetryDelay;
      this.fxRetryDelay = Math.min(60_000, this.fxRetryDelay * 2);
    }
  }
  /**
   * Platform binding helpers. The base/lite builds throw here; the
   * bindings/full variants override with a real StillBindings.
   */
  protected get bindings(): StillBindings {
    throw new Error("bindings are not compiled into this build (rebuild without --no-bindings)");
  }
  /**
   * Phi-accrual implementation override point: generated subclasses for
   * programs with phi expectations return the real phi module; the base
   * returns null so phi.ts stays out of bundles that never use it.
   */
  protected phiImpl(): PhiImpl | null {
    return null;
  }
  /**
   * Parse-due extractor override point: generated subclasses for programs
   * with parse-due handlers return the deterministic parser; base returns
   * null so parseDue.ts stays out of bundles that never parse due dates.
   */
  protected parseDueImpl(): ParseDueImpl | null {
    return null;
  }
  /**
   * Parse-due application override point (Phase 4 E6): generated
   * subclasses for parse-due programs return applyParsedImpl from
   * parseDue.ts alongside parseDueImpl; base returns undefined.
   */
  protected parseDueApply(): ParseDueApply | undefined {
    return undefined;
  }
  /**
   * Slice implementation factory override point: generated subclasses for
   * programs with (non-workflow) slice actions return createSliceImpl;
   * base returns null so slice.ts stays out of slice-free bundles.
   */
  protected sliceImplFactory(): SliceImplFactory | null {
    return null;
  }
  /**
   * Derived-evaluation override point (Phase 4 E6): generated subclasses
   * for programs declaring derived values or setExpr actions return the
   * impl; base returns null so derived.ts stays out of bundles that
   * never evaluate expressions/declarations.
   */
  protected derivedImpl(): DerivedImpl | null {
    return null;
  }
  /** Aggregate engine bookkeeping override point (aggregate.ts); null unless the program declares aggregates. */
  protected aggEngineImpl(): AggEngineImpl | null {
    return null;
  }
  /** Aggregate push-drain override point (aggregate.ts); null unless the program declares aggregates. */
  protected aggregatePushImpl(): AggregatePushImpl | null {
    return null;
  }
  private aggPushInst: AggregatePushImpl | null = null;
  private aggPushHost: AggPushHost | null = null;
  private aggPushInstTried = false;
  /** Last alarm time we successfully synced to the platform (undefined = never synced this wake). */
  private lastSyncedAlarm: number | null | undefined = undefined;
  /** Opt-in cold-stage trace (env STILL_COLD_TRACE=1): ctor/init/sync/first-event marks. */
  private trace: { ctorStart: number; initDone?: number; syncDone?: number; eventStart?: number; eventDone?: number } | null = null;

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env as never);
    const traceFlag = (env as Record<string, unknown>)["STILL_COLD_TRACE"];
    if (traceFlag === "1" || traceFlag === 1 || traceFlag === true || traceFlag === "true") {
      this.trace = { ctorStart: performance.now() };
    }
    const config = (this.constructor as typeof StillActorBase).__stillConfig;
    if (!config) throw new Error(`${this.constructor.name} is missing __stillConfig`);
    // Row diet: state+meta writes coalesce into one blob row per unit of work.
    this.blobStore = new BlobKvStore(ctx.storage.kv);
    this.engine = new Engine(config, this.blobStore, {
      phiImpl: this.phiImpl() ?? undefined,
      parseDueImpl: this.parseDueImpl() ?? undefined,
      parseDueApply: this.parseDueApply(),
      derivedImpl: this.derivedImpl() ?? undefined,
      aggImpl: this.aggEngineImpl() ?? undefined,
      sliceImplFactory: this.sliceImplFactory() ?? undefined,
      onNotify: (n) => {
        void this.dispatchNotification(n);
        // Notification auto-key for durable sends made from onNotify hooks.
        this.fxRun({ workKey: n.seq !== undefined ? `notif:${n.seq}` : undefined }, () => this.onNotify(n));
      },
      customAction: (name, payload, meta) =>
        this.fxRun({ workKey: meta?.workKey }, () => this.customAction(name, payload)),
    });
    this.durableFx = this.createDurableFx();
    if (this.durableFx) this.fxEnabled = true;
    const envObj = env as Record<string, unknown>;
    const webhookUrl = envObj["STILL_WEBHOOK_URL"];
    this.webhookConfigured = typeof webhookUrl === "string" && webhookUrl.length > 0;
    this.aiParseActive = this.aiParsePossible();
    let hasAsyncActions = false;
    for (const h of config.handlers) {
      for (const a of h.actions) {
        if (a.type === "run" || a.type === "slice") hasAsyncActions = true;
        if (a.type === "slice" && a.via === "workflow") this.viaSliceByTrigger.set(h.trigger, { chunkSize: a.chunkSize, name: a.name });
      }
    }
    this.engine.init();
    this.blobStore.flush();
    // Seed last-synced from the blob-persisted alarm time (already loaded
    // during init): cold wakes can then quantize without a getAlarm() call.
    const seededAlarm = this.blobStore.get("alarm:next");
    if (typeof seededAlarm === "number") this.lastSyncedAlarm = seededAlarm;
    const seededCursor = this.blobStore.get("meta:webhookCursor");
    if (typeof seededCursor === "number") this.webhookCursor = seededCursor;
    this.hasAggregatePush(); // resolve once; null unless the program declares aggregates
    this.syncOnly = !this.fxEnabled && !this.webhookConfigured && !this.aiParseActive && this.aggPushInst === null && !hasAsyncActions;
    if (this.webhookConfigured) void this.replayPendingWebhooks();
    if (this.fxEnabled) {
      void this.replayFxBestEffort().then(() => {
        // Replay may charge durable-fx rows against the writes budget.
        this.engine.flushCounters();
        this.blobStore.flush();
      });
    }
    if (this.aggPushInst !== null) {
      void this.pushPendingAggregates()
        .then(() => this.blobStore.flush())
        .catch(() => {});
    }
    if (this.trace) {
      this.trace.initDone = performance.now();
      void this.syncAlarm().then(() => {
        if (this.trace) this.trace.syncDone = performance.now();
      });
    } else {
      void this.syncAlarm();
    }
  }

  /** Cold-stage deltas for the /state trace field (null when tracing is off). */
  private traceReport(): Record<string, number> | null {
    const t = this.trace;
    if (!t) return null;
    const round = (v: number) => Math.round(v * 1000) / 1000;
    const out: Record<string, number> = {};
    if (t.initDone !== undefined) out.ctorToInitMs = round(t.initDone - t.ctorStart);
    if (t.syncDone !== undefined && t.initDone !== undefined) out.initToSyncMs = round(t.syncDone - t.initDone);
    if (t.eventDone !== undefined && t.eventStart !== undefined) out.firstEventMs = round(t.eventDone - t.eventStart);
    return out;
  }

  /** Override in a generated subclass to react to notifications in-process. */
  protected onNotify(_n: Notification): void {}

  /**
   * Override to implement `run <name>` actions (the Still escape hatch).
   * Use this.engine.setField(...) for budget-counted state writes.
   * May be async: returned promises are drained by the adapter before
   * the event completes (see Engine.drainHooks).
   */
  protected customAction(_name: string, _payloadText: string): void {}

  private webhookCursor = 0;
  private readonly webhookInFlight = new Set<number>();
  /** True after this isolate's first cursor-scan replay (see replayPendingWebhooks). */
  private webhookJournalScanned = false;

  private webhookUrl(): string | undefined {
    const url = (this.env as Record<string, unknown> | undefined)?.["STILL_WEBHOOK_URL"];
    return typeof url === "string" && url ? url : undefined;
  }

  private async dispatchNotification(n: Notification): Promise<void> {
    const url = this.webhookUrl();
    if (!url) return;
    if (n.seq !== undefined) this.webhookInFlight.add(n.seq);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(n),
      });
      if (!res.ok) throw new Error(`webhook ${res.status}`);
      if (n.seq !== undefined && n.seq > this.webhookCursor) {
        this.webhookCursor = n.seq;
        this.blobStore.set("meta:webhookCursor", this.webhookCursor);
      }
    } catch {
      // Delivery failure must never break the actor; the journaled
      // notification stays pending and is replayed on the next
      // wake/alarm/event (at-least-once across crashes).
    } finally {
      if (n.seq !== undefined) this.webhookInFlight.delete(n.seq);
    }
  }

  /** Replay journaled notifications not yet webhook-delivered. Stops at first failure. */
  private async replayPendingWebhooks(): Promise<void> {
    const url = this.webhookUrl();
    if (!url) return;
    // Steady state (cursor current): skip the storage scan entirely.
    // First replay in this isolate always scans from the cursor: a crash
    // between a pass-through notif put and the blob flush can orphan a
    // row whose seq never reached meta:notifSeq, and the scan finds it
    // (0 rows returned when caught up, so this costs one empty list).
    if (this.webhookJournalScanned && this.engine.latestNotificationSeq() <= this.webhookCursor) return;
    const pending = this.engine
      .notificationsAfter(this.webhookCursor, 1000)
      .filter((n) => n.seq !== undefined && n.kind !== "log" && !this.webhookInFlight.has(n.seq));
    for (const n of pending) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(n),
        });
        if (!res.ok) break;
        this.webhookCursor = n.seq as number;
        this.blobStore.set("meta:webhookCursor", this.webhookCursor);
      } catch {
        break;
      }
    }
    this.webhookJournalScanned = true;
    this.blobStore.flush();
  }

  private async syncAlarm(): Promise<void> {
    // Effective deadline folds in the durable-effects retry time: pending
    // intents re-drive replay via alarm even with no expectation due.
    const engineNext = this.engine.nextAlarmAt;
    let next = engineNext;
    for (const cand of [this.fxRetryAt, this.aggRetryAt]) {
      if (cand !== null && (next === null || cand < next)) next = cand;
    }
    // Fast paths (zero platform calls):
    //  1. deadline unchanged since last successful sync;
    //  2. an alarm already exists at-or-before the next deadline. It will
    //     fire early, recheck state, and reschedule — correct, and it avoids
    //     a setAlarm storage op on every ping of a silence watch.
    //  3. cold wake: the blob-recorded alarm time (loaded with caches)
    //     matches the computed deadline — the platform alarm persists
    //     across hibernation, so trust it without a getAlarm() call.
    if (this.lastSyncedAlarm === next) return;
    if (next !== null && this.lastSyncedAlarm !== undefined && this.lastSyncedAlarm !== null && this.lastSyncedAlarm <= next) return;
    if (this.lastSyncedAlarm === undefined && next !== null && this.blobStore.get("alarm:next") === next) {
      this.lastSyncedAlarm = next;
      return;
    }
    try {
      // No getAlarm() read: set/delete are idempotent overrides, and the
      // fast paths above already handled the no-op cases. Saves one
      // platform storage op on every real sync (incl. cold wakes).
      if (next === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(next);
      this.lastSyncedAlarm = next;
      // Record inside the blob (flushed on next unit of work) for cold wakes.
      this.blobStore.set("alarm:next", next);
    } catch {
      // Alarm will be re-synced on the next event/wake; constructor and
      // every fetch/alarm path call syncAlarm, so a lost sync self-heals.
      this.lastSyncedAlarm = undefined;
    }
  }

  /** Sync the alarm without delaying the caller-visible response. */
  private syncAlarmInBackground(): void {
    // Inline the two keep-early fast paths from syncAlarm so the common
    // steady-state event allocates no promise at all.
    const next = this.engine.nextAlarmAt;
    if (this.lastSyncedAlarm === next) return;
    if (next !== null && this.lastSyncedAlarm !== undefined && this.lastSyncedAlarm !== null && this.lastSyncedAlarm <= next) return;
    const p = this.syncAlarm();
    const ctx = this.ctx as DurableObjectState & { waitUntil?: (p: Promise<unknown>) => void };
    if (typeof ctx.waitUntil === "function") ctx.waitUntil(p);
    else void p;
  }

  /**
   * AI fallback hook for parse-due (overridden by ai/full variants).
   * Returns a string synchronously when no AI work is needed so the hot
   * event path can skip the await (and its microtask hop) entirely;
   * variants return a promise only when they actually call the model.
   */
  protected maybeAiParse(_trigger: string, payloadText: string): string | Promise<string> {
    return payloadText;
  }

  /** Variants with an AI fallback override: true only when a model call is actually possible. */
  protected aiParsePossible(): boolean {
    return false;
  }

  /**
   * RPC fast path: generated Workers call this directly (no subrequest
   * serialization) — lower CPU, memory, and latency on the hot hop.
   * Deliberately not `async`: returning the chain's promise directly avoids
   * an extra wrapper promise and microtask hop per event.
   */
  handleStillEvent(trigger: string, payloadText: string, fx?: string): Promise<unknown> {
    if (this.syncOnly && !this.trace && fx === undefined) {
      // No async work is possible for this actor: the whole event runs
      // synchronously (JS single-threading serializes it), so skip the
      // async frame, feature guards and SerialChain bookkeeping.
      const result = this.engine.handleEvent(trigger, payloadText);
      this.engine.flushCounters();
      this.blobStore.flush();
      this.syncAlarmInBackground();
      return Promise.resolve(result);
    }
    if (this.syncOnly && !this.trace) return this.handleStillEventInner(trigger, payloadText, fx);
    const run = this.eventChain.run(() => this.handleStillEventInner(trigger, payloadText, fx));
    if (this.trace && this.trace.eventStart === undefined) {
      this.trace.eventStart = performance.now();
      void run.then(
        () => { if (this.trace) this.trace.eventDone = performance.now(); },
        () => { if (this.trace) this.trace.eventDone = performance.now(); },
      );
    }
    return run;
  }

  /**
   * Batch fast path: process many events in one serialized unit of work —
   * one RPC, one blob flush, one alarm sync (per-event semantics: budgets,
   * coalescing and notifications are identical to single-event delivery).
   */
  handleStillEventBatch(events: unknown): Promise<unknown> {
    if (this.syncOnly && !this.trace) return this.handleStillEventBatchInner(events);
    return this.eventChain.run(() => this.handleStillEventBatchInner(events));
  }

  private async handleStillEventBatchInner(raw: unknown): Promise<unknown> {
    const reject = (error: string) => ({ ok: false, error, results: [], notifications: [], count: 0 });
    if (!Array.isArray(raw)) return reject("events must be an array");
    if (raw.length > MAX_BATCH_EVENTS) return reject(`batch too large (max ${MAX_BATCH_EVENTS} events)`);
    const checked = validateBatchEvents(raw);
    if (!checked.ok) return reject(checked.error);
    if (this.fxEnabled) await this.replayFxBestEffort();
    const parsedEvents: { trigger: string; payload: string }[] = [];
    for (const e of checked.events) {
      let text = e.payload;
      if (this.aiParseActive) {
        try {
          const parsed = this.maybeAiParse(e.trigger, e.payload);
          text = typeof parsed === "string" ? parsed : await parsed;
        } catch (err) {
          if (err instanceof BudgetExceeded) return reject(err.message);
          throw err;
        }
      }
      parsedEvents.push({ trigger: e.trigger, payload: text });
    }
    const batch = this.engine.handleEventBatch(parsedEvents);
    try {
      if (this.engine.hasPendingHooks()) await this.engine.drainHooks();
    } catch (e) {
      this.engine.flushCounters();
      this.blobStore.flush();
      this.syncAlarmInBackground();
      return { ...batch, ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    if (this.aggPushInst !== null) await this.pushPendingAggregates();
    if (this.webhookConfigured) await this.replayPendingWebhooks();
    this.engine.flushCounters();
    this.blobStore.flush();
    this.syncAlarmInBackground();
    return batch;
  }

  private async handleStillEventInner(trigger: string, payloadText: string, fx?: string): Promise<unknown> {
    // Durable effects: flush pending intents from before any crash first
    // (chained, so replay cannot race this event's own sends).
    if (this.fxEnabled) await this.replayFxBestEffort();
    // Consumer dedupe: an already-committed effect id is acked without
    // re-running the handler (0 marginal rows; seen-mark rides the
    // handler's blob flush on the success path below).
    if (fx !== undefined && this.fxSeenHas(fx)) {
      return { ok: true, deduped: true, notifications: [] };
    }
    // Workflows slice backend: a sole `slice ... via workflow` action is
    // delegated to the generated <Actor>SliceWorkflow (one step.do per
    // chunk) instead of the DO-alarm slicer. Request budget still charged.
    const viaSlice = this.viaSliceByTrigger.size ? this.viaSliceByTrigger.get(trigger) : undefined;
    if (viaSlice) {
      const reqError = this.engine.consumeRequest();
      if (reqError) return { ok: false, error: reqError, notifications: [] };
      // Persist the request charge even if workflow creation below fails.
      this.engine.flushCounters();
      this.blobStore.flush();
      const bindingName = `${this.engine.config.name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_SLICE`;
      const wf = (this.env as unknown as Record<string, unknown>)[bindingName] as WorkflowBindingLike | undefined;
      if (!wf || typeof wf.create !== "function") {
        return { ok: false, error: `workflow binding '${bindingName}' is not configured`, notifications: [] };
      }
      const items = payloadText === "" ? [] : payloadText.split("\n");
      if (items.length && items[items.length - 1] === "") items.pop();
      const instanceName = (this.ctx.id as { name?: string }).name ?? "default";
      const inst = await wf.create({
        id: `${instanceName}-${Date.now()}`,
        params: { items, chunkSize: viaSlice.chunkSize, hook: viaSlice.name },
      });
      return { ok: true, delegated: "workflow", workflowId: inst.id, notifications: [] };
    }
    let text = payloadText;
    if (this.aiParseActive) {
      try {
        const parsed = this.maybeAiParse(trigger, payloadText);
        text = typeof parsed === "string" ? parsed : await parsed;
      } catch (e) {
        if (e instanceof BudgetExceeded) return { ok: false, error: e.message, notifications: [] };
        throw e;
      }
    }
    const result = this.engine.handleEvent(trigger, text);
    try {
      // Async hooks (bindings/AI/fetch work) complete before we respond
      // or flush, so their state writes are durable and errors surface.
      if (this.engine.hasPendingHooks()) await this.engine.drainHooks();
    } catch (e) {
      // Hooks may have charged budget counters (durable sends) before rejecting.
      this.engine.flushCounters();
      this.blobStore.flush();
      this.syncAlarmInBackground();
      return { ok: false, error: e instanceof Error ? e.message : String(e), notifications: result.notifications };
    }
    if (this.aggPushInst !== null) await this.pushPendingAggregates();
    if (this.webhookConfigured) await this.replayPendingWebhooks();
    if (fx !== undefined) this.fxSeenAdd(fx);
    // Budget counters charged by async hooks (e.g. durable-fx rows) ride the
    // same blob flush as state, so they must be copied into the store here.
    this.engine.flushCounters();
    this.blobStore.flush();
    this.syncAlarmInBackground();
    return result;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (request.method === "POST" && parts[0] === "event" && parts[1]) {
      let text = "";
      if (request.body) {
        try {
          text = await collectStreamText(request.body, MAX_EVENT_BYTES);
        } catch {
          return new Response("payload too large", { status: 413 });
        }
      }
      const result = (await this.handleStillEvent(parts[1], text)) as { ok: boolean };
      return Response.json(result, { status: result.ok ? 200 : 429 });
    }
    if (request.method === "POST" && parts[0] === "events") {
      let text = "";
      if (request.body) {
        try {
          text = await collectStreamText(request.body, MAX_EVENT_BYTES);
        } catch {
          return new Response("payload too large", { status: 413 });
        }
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text || "null");
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      const events = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? (parsed as { events?: unknown }).events : undefined;
      if (!Array.isArray(events)) return new Response('expected {"events":[...]} or a JSON array of events', { status: 400 });
      const result = (await this.handleStillEventBatch(events)) as { ok: boolean };
      return Response.json(result, { status: result.ok ? 200 : 429 });
    }
    if (request.method === "GET" && parts[0] === "state") {
      return Response.json({ actor: this.engine.config.name, state: this.engine.getState(), trace: this.traceReport() });
    }
    if (request.method === "GET" && parts[0] === "stats") {
      return Response.json(this.engine.statsSnapshot());
    }
    if (request.method === "GET" && parts[0] === "notifications") {
      const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") ?? 100) || 100));
      const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
      const kindParam = url.searchParams.get("kind");
      const kind = kindParam !== null && kindParam !== "" ? kindParam : undefined;
      return Response.json({ notifications: this.engine.listNotifications(limit, offset, kind) });
    }
    return new Response("Still actor. POST /event/<trigger>, POST /events, GET /state, GET /stats, GET /notifications", { status: 404 });
  }

  async alarm(): Promise<void> {
    await this.eventChain.run(() => this.alarmInner());
  }

  private async alarmInner(): Promise<void> {
    // The platform alarm that fired is consumed; force a fresh sync.
    this.lastSyncedAlarm = undefined;
    try {
      this.engine.alarm();
      if (this.engine.hasPendingHooks()) await this.engine.drainHooks();
      await this.pushPendingAggregates();
      if (this.webhookUrl() !== undefined) await this.replayPendingWebhooks();
      if (this.fxEnabled) await this.replayFxBestEffort();
      this.engine.flushCounters();
      this.blobStore.flush();
    } catch {
      this.engine.flushCounters();
      this.blobStore.flush();
      // Rearm-before-work: platform retries are capped (≤6). Catch, schedule
      // a fresh alarm ~1s out, and return — the next alarm retries the sweep.
      // Engine firing marks state before notifying, so retries are idempotent.
      try {
        const retryAt = Date.now() + 1000;
        await this.ctx.storage.setAlarm(retryAt);
        this.lastSyncedAlarm = retryAt;
      } catch {
        this.lastSyncedAlarm = undefined;
      }
      return;
    }
    await this.syncAlarm();
  }
}

export interface AreaConfig {
  actor: string;
  event: string;
  timeoutMs: number;
  quorum: number;
}

const MAX_AREA_MEMBER_ID_LEN = 256;
const MAX_AREA_MEMBERS = 10_000;
const MAX_AREA_NOTIFICATIONS = 1000;

function isUnsafeMemberId(id: unknown): boolean {
  return (
    typeof id !== "string" ||
    id.length === 0 ||
    id === "__proto__" ||
    id === "constructor" ||
    id === "prototype"
  );
}

/**
 * Area-quorum companion: tracks last-seen per actor instance and raises a
 * single area-outage notification when >= quorum instances fall silent —
 * distinguishing a neighbourhood blackout from one dead device.
 * Generated per actor that declares a silence (interval) expectation.
 */
export class AreaWatch extends DurableObject {
  static readonly __areaConfig: AreaConfig;
  private members: Record<string, number>;
  private memberCount = 0;
  private notifications: Record<string, unknown>[];

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env as never);
    if (!(this.constructor as typeof AreaWatch).__areaConfig) {
      throw new Error(`${this.constructor.name} is missing __areaConfig`);
    }
    const rawMembers = ctx.storage.kv.get("members");
    const members: Record<string, number> = Object.create(null);
    let count = 0;
    if (rawMembers && typeof rawMembers === "object" && !Array.isArray(rawMembers)) {
      for (const [id, last] of Object.entries(rawMembers as Record<string, unknown>)) {
        if (isUnsafeMemberId(id) || id.length > MAX_AREA_MEMBER_ID_LEN) continue;
        if (typeof last !== "number" || !Number.isFinite(last)) continue;
        members[id] = last;
        count++;
        if (count >= MAX_AREA_MEMBERS) break;
      }
    }
    this.members = members;
    this.memberCount = count;
    const rawNotifs = ctx.storage.kv.get("notifications");
    this.notifications = Array.isArray(rawNotifs) ? rawNotifs.slice(-MAX_AREA_NOTIFICATIONS) : [];
  }

  private get cfg(): AreaConfig {
    return (this.constructor as typeof AreaWatch).__areaConfig;
  }

  private memberList(): AreaMember[] {
    return Object.entries(this.members)
      .map(([id, lastSeenMs]) => ({ id, lastSeenMs }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  private async scheduleNext(): Promise<void> {
    const st = areaStatus(this.memberList(), Date.now(), this.cfg.timeoutMs, this.cfg.quorum);
    const next = st.nextDeadlineMs ?? (st.silentIds.length ? Date.now() + this.cfg.timeoutMs : null);
    // Quantized like the main engine: keep an existing alarm that is
    // at-or-before the next deadline (it fires, rechecks, reschedules).
    const current = await this.ctx.storage.getAlarm().catch(() => null);
    if (next === null) {
      if (current !== null) await this.ctx.storage.deleteAlarm().catch(() => {});
      return;
    }
    if (current !== null && current <= next) return;
    await this.ctx.storage.setAlarm(next);
  }

  /** RPC from the generated Worker on every fed event. */
  async handleAreaPing(instance: string): Promise<unknown> {
    if (isUnsafeMemberId(instance)) {
      return { ok: false, error: "invalid instance id" };
    }
    if (instance.length > MAX_AREA_MEMBER_ID_LEN) {
      return { ok: false, error: `instance id too long (max ${MAX_AREA_MEMBER_ID_LEN} characters)` };
    }
    const exists = Object.prototype.hasOwnProperty.call(this.members, instance);
    if (!exists && this.memberCount >= MAX_AREA_MEMBERS) {
      return { ok: false, error: `member limit exceeded (max ${MAX_AREA_MEMBERS})` };
    }
    if (!exists) this.memberCount++;
    this.members[instance] = Date.now();
    this.ctx.storage.kv.put("members", this.members);
    await this.scheduleNext();
    return { ok: true, members: this.memberCount };
  }

  async alarm(): Promise<void> {
    try {
      const now = Date.now();
      // Prune long-gone members (20x timeout) to bound storage.
      let pruned = false;
      for (const [id, last] of Object.entries(this.members)) {
        if (now - last > this.cfg.timeoutMs * 20) {
          delete this.members[id];
          this.memberCount--;
          pruned = true;
        }
      }
      if (pruned) this.ctx.storage.kv.put("members", this.members);
      const st = areaStatus(this.memberList(), now, this.cfg.timeoutMs, this.cfg.quorum);
      const sig = st.silentIds.join(",");
      const prevSig = this.ctx.storage.kv.get("alertedSig") as string | undefined;
      if (st.isAreaOutage) {
        if (prevSig !== sig) {
          const n = {
            ts: now,
            kind: "area-outage",
            actor: this.cfg.actor,
            silent: st.silentIds,
            members: this.memberCount,
            quorum: this.cfg.quorum,
          };
          this.notifications.push(n);
          if (this.notifications.length > MAX_AREA_NOTIFICATIONS) {
            this.notifications = this.notifications.slice(-MAX_AREA_NOTIFICATIONS);
          }
          this.ctx.storage.kv.put("notifications", this.notifications);
          this.ctx.storage.kv.put("alertedSig", sig);
          const url = (this.env as Record<string, unknown> | undefined)?.["STILL_WEBHOOK_URL"];
          if (typeof url === "string" && url) {
            void fetch(url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(n),
            }).catch(() => {});
          }
        }
      } else if (prevSig !== undefined) {
        this.ctx.storage.kv.delete("alertedSig");
      }
      await this.scheduleNext();
    } catch {
      try {
        await this.ctx.storage.setAlarm(Date.now() + 1000);
      } catch {
        /* next ping/alarm resyncs */
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (request.method === "POST" && parts[0] === "ping") {
      let instance = "default";
      if (request.body) {
        try {
          const text = await collectStreamText(request.body, 1024);
          if (text.length > 0) instance = text;
        } catch (e) {
          if (e instanceof RangeError) return new Response("payload too large", { status: 413 });
          return new Response("invalid payload", { status: 400 });
        }
      }
      const result = (await this.handleAreaPing(instance)) as { ok?: boolean };
      if (result && result.ok === false) return Response.json(result, { status: 400 });
      return Response.json(result);
    }
    if (request.method === "GET" && parts[0] === "state") {
      const st = areaStatus(this.memberList(), Date.now(), this.cfg.timeoutMs, this.cfg.quorum);
      return Response.json({ actor: this.cfg.actor, members: this.members, status: st, notifications: this.notifications.length });
    }
    if (request.method === "GET" && parts[0] === "notifications") {
      return Response.json({ notifications: this.notifications });
    }
    return new Response("AreaWatch. POST /ping, GET /state, GET /notifications", { status: 404 });
  }
}

export interface AggregateWatchConfig {
  actor: string;
  fields: { field: string; idleMs?: number }[];
}

/**
 * Cross-actor aggregate companion (one per actor declaring `aggregate`):
 * receives absolute `(seq, value)` pushes from every member instance,
 * applies them idempotently by per-member seq (persisted), and serves
 * O(1)-call aggregate queries. Generated only when `aggregate` is
 * declared — zero cost otherwise. Exactness: the answer lags only by
 * in-flight pushes and members crashed with unreplayed pending values;
 * per-member seq watermarks in the response make lag inspectable.
 */
export class AggregateWatch extends DurableObject {
  static readonly __aggregateConfig: AggregateWatchConfig;
  private byField: Record<string, AggMembers>;

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env as never);
    if (!(this.constructor as typeof AggregateWatch).__aggregateConfig) {
      throw new Error(`${this.constructor.name} is missing __aggregateConfig`);
    }
    const byField: Record<string, AggMembers> = Object.create(null);
    const raw = ctx.storage.kv.get("aggmembers");
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const f of this.cfg.fields) {
        const field = f.field;
        if (isUnsafeMemberId(field) || field.length > MAX_AREA_MEMBER_ID_LEN) continue;
        if (!Object.prototype.hasOwnProperty.call(raw, field)) continue;
        const src = (raw as Record<string, unknown>)[field];
        if (!src || typeof src !== "object" || Array.isArray(src)) continue;
        const members: AggMembers = Object.create(null);
        for (const [id, m] of Object.entries(src as Record<string, unknown>)) {
          if (isUnsafeMemberId(id) || id.length > MAX_AREA_MEMBER_ID_LEN) continue;
          if (!m || typeof m !== "object" || Array.isArray(m)) continue;
          const rec = m as Record<string, unknown>;
          if (typeof rec.seq !== "number" || !Number.isFinite(rec.seq) || rec.seq < 0) continue;
          if (rec.value !== null && (typeof rec.value !== "number" || !Number.isFinite(rec.value))) continue;
          const appliedAt =
            typeof rec.appliedAt === "number" && Number.isFinite(rec.appliedAt) ? rec.appliedAt : 0;
          members[id] = { seq: rec.seq, value: rec.value as number | null, appliedAt };
        }
        byField[field] = members;
      }
    }
    this.byField = byField;
  }

  private get cfg(): AggregateWatchConfig {
    return (this.constructor as typeof AggregateWatch).__aggregateConfig;
  }

  private persist(): void {
    this.ctx.storage.kv.put("aggmembers", this.byField);
  }

  /** RPC from member DOs after each value change (at-least-once; deduped by seq). */
  async applyAggDelta(memberId: string, field: string, seq: number, value: number): Promise<unknown> {
    if (isUnsafeMemberId(memberId)) return { ok: false, error: "invalid member id" };
    if (memberId.length > MAX_AREA_MEMBER_ID_LEN) {
      return { ok: false, error: `member id too long (max ${MAX_AREA_MEMBER_ID_LEN} characters)` };
    }
    if (typeof field !== "string" || isUnsafeMemberId(field)) {
      return { ok: false, error: "invalid field" };
    }
    if (!this.cfg.fields.some((f) => f.field === field)) {
      return { ok: false, error: `unknown aggregate field '${field}'` };
    }
    if (typeof seq !== "number" || !Number.isFinite(seq) || seq < 0) {
      return { ok: false, error: "invalid seq" };
    }
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return { ok: false, error: "invalid value" };
    }
    let members = this.byField[field];
    if (!members) {
      members = Object.create(null) as AggMembers;
      this.byField[field] = members;
    }
    const applied = applyAggDelta(members, memberId, seq, value, Date.now());
    if (applied) {
      this.persist();
      await this.scheduleIdle();
    }
    return { ok: true, applied };
  }

  async getAggregate(): Promise<unknown> {
    const fields: Record<string, unknown> = {};
    for (const f of this.cfg.fields) {
      fields[f.field] = computeAggField(this.byField[f.field] ?? {});
    }
    return { actor: this.cfg.actor, fields };
  }

  private async scheduleIdle(): Promise<void> {
    let next: number | null = null;
    for (const f of this.cfg.fields) {
      if (!f.idleMs) continue;
      for (const m of Object.values(this.byField[f.field] ?? {})) {
        if (m.value === null) continue;
        const at = m.appliedAt + f.idleMs;
        next = next === null ? at : Math.min(next, at);
      }
    }
    const current = await this.ctx.storage.getAlarm().catch(() => null);
    if (next === null) {
      if (current !== null) await this.ctx.storage.deleteAlarm().catch(() => {});
      return;
    }
    if (current !== null && current <= next) return;
    await this.ctx.storage.setAlarm(next);
  }

  async alarm(): Promise<void> {
    try {
      let changed = false;
      for (const f of this.cfg.fields) {
        if (!f.idleMs) continue;
        changed = pruneAggIdle((this.byField[f.field] ??= {}), Date.now(), f.idleMs) || changed;
      }
      if (changed) this.persist();
      await this.scheduleIdle();
    } catch {
      try {
        await this.ctx.storage.setAlarm(Date.now() + 1000);
      } catch {
        /* next push/alarm resyncs */
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (request.method === "GET" && parts[0] === "state") {
      return Response.json(await this.getAggregate());
    }
    return new Response("AggregateWatch. GET /state", { status: 404 });
  }
}
