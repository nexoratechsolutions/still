/**
 * Time-sliced work execution (AIMD chunking over DO alarms), extracted from
 * engine.ts and injected via EngineOptions.sliceImplFactory so programs
 * without `slice` actions do not bundle this machinery. Persistence format
 * is unchanged (slice:/slicepayload: keys, cursor rows with rawLen).
 */
import type { Notification, Store } from "./engine.js";

export interface SliceCtx {
  store: Store;
  stats: { slicesCompleted: number; slicesSuperseded: number };
  now(): number;
  callHook(name: string, item: string, workKey?: string): void;
  notify(n: Notification): void;
  listSlices(): { trigger: string; name: string; chunkSize: number }[];
}

export interface SliceImpl {
  step(trigger: string, name: string, chunkSize: number, payloadText: string | null, now: number): void;
  continueDue(now: number): void;
  hasInFlight(): boolean;
}

export type SliceImplFactory = (ctx: SliceCtx) => SliceImpl;

interface SliceState {
  hash: string;
  items: string[];
  index: number;
  done: boolean;
  /** Adaptive chunk size learned from measured per-item throughput. */
  nextChunk?: number;
  /** Raw payload length at acceptance: unequal length ⇒ supersede without hashing (O(1) skip). */
  rawLen?: number;
}

function hashPayload(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

class SliceImplImpl implements SliceImpl {
  private cache = new Map<string, SliceState>();
  private active = new Set<string>();
  private persisted = new Set<string>();

  constructor(private readonly ctx: SliceCtx) {}

  private sliceKey(trigger: string, name: string): string {
    return `slice:${trigger}:${name}`;
  }

  private payloadKey(trigger: string, name: string): string {
    return `slicepayload:${trigger}:${name}`;
  }

  private slicePayloadPersisted = new Set<string>();

  /**
   * Persist slice progress as a tiny cursor row; the payload array is
   * written once per job (per wake at most) under its own key. Before
   * this split every 16-item checkpoint re-serialized the entire
   * payload (~75MB of logical writes per 10k-line job measured).
   */
  private persistSlice(key: string, trigger: string, name: string, st: SliceState): void {
    this.cache.set(key, st);
    const pId = `${key}:${st.hash}`;
    if (!this.persisted.has(pId)) {
      this.ctx.store.set(this.payloadKey(trigger, name), st.items);
      this.persisted.add(pId);
    }
    this.ctx.store.set(key, { hash: st.hash, index: st.index, done: st.done, nextChunk: st.nextChunk, rawLen: st.rawLen });
  }

  private getSliceState(key: string): SliceState | undefined {
    let st = this.cache.get(key);
    if (st) return st;
    const raw = this.ctx.store.get(key) as (SliceState & { items?: string[] }) | undefined;
    if (!raw) return undefined;
    if (Array.isArray(raw.items)) {
      // Legacy v1 row (payload embedded): use as-is; next persist migrates it.
      st = { hash: raw.hash, items: raw.items, index: raw.index, done: raw.done, nextChunk: raw.nextChunk, rawLen: raw.rawLen };
    } else if (raw.done) {
      // Completed slice: payload row (up to 8MiB) is never read again —
      // acceptance of a new job overwrites it via persistSlice. Skipping
      // the load saves a full payload read/deserialize per cold wake.
      st = { hash: raw.hash, items: [], index: raw.index, done: true, nextChunk: raw.nextChunk, rawLen: raw.rawLen };
    } else {
      const rest = key.slice("slice:".length);
      const sep = rest.indexOf(":");
      const trigger = rest.slice(0, sep);
      const name = rest.slice(sep + 1);
      const items = this.ctx.store.get(this.payloadKey(trigger, name)) as string[] | undefined;
      if (!items) return undefined;
      st = { hash: raw.hash, items, index: raw.index, done: raw.done, nextChunk: raw.nextChunk, rawLen: raw.rawLen };
      this.persisted.add(`${key}:${raw.hash}`);
    }
    this.cache.set(key, st);
    return st;
  }

  /**
   * Time-slicing step: process one budgeted chunk of a payload's lines via
   * the custom hook. Called from handleEvent (first chunk) and from alarm()
   * (continuations). State persists in the store, so chunks survive
   * hibernation between invocations.
   */
  step(trigger: string, name: string, chunkSize: number, payloadText: string | null, now: number): void {
    const key = this.sliceKey(trigger, name);
    // Reentrancy guard: a hook that synchronously re-enters this slice
    // (via handleEvent) must not corrupt the outer chunk loop.
    if (this.active.has(key)) return;
    this.active.add(key);
    try {
    let st = payloadText !== null ? undefined : this.getSliceState(key);
    if (payloadText !== null) {
      const existing = this.getSliceState(key);
      // Length pre-check: unequal raw length proves a different payload
      // without the O(n) hash scan (the common supersession case).
      let hash = "";
      let same = false;
      if (existing && !existing.done) {
        if (existing.rawLen === undefined || existing.rawLen === payloadText.length) {
          hash = hashPayload(payloadText);
          same = existing.hash === hash;
        }
      }
      if (same) {
        st = existing as SliceState;
      } else {
        if (!hash) hash = hashPayload(payloadText);
        if (existing && !existing.done) {
          // Supersession was previously silent: surface the drop.
          this.ctx.stats.slicesSuperseded++;
          this.ctx.notify({
            ts: now,
            kind: "log",
            message: `slice ${name} superseded: ${existing.items.length - existing.index} items dropped`,
          });
        }
        const items = payloadText === "" ? [] : payloadText.split("\n");
        if (items.length && items[items.length - 1] === "") items.pop();
        st = { hash, items, index: 0, done: items.length === 0, rawLen: payloadText.length };
        // Persist immediately: a throw/kill before the first checkpoint
        // must still resume this slice on retry.
        this.persistSlice(key, trigger, name, st);
        if (st.done) {
          // Empty payload completes immediately and audibly.
          this.persistSlice(key, trigger, name, st);
          this.ctx.stats.slicesCompleted++;
          this.ctx.notify({ ts: now, kind: "log", message: `slice ${name} complete (0 items)` });
          this.cache.delete(key);
          return;
        }
      }
    }
    if (!st || st.done) return;
    // Frozen-clock-safe slicing (Workers clocks don't advance during sync
    // execution, so in-loop time checks cannot work in production):
    //  - checkpoint progress every 16 items (persisted index), so a chunk
    //    killed by the CPU wall resumes within <=16 items (Temporal-style
    //    heartbeat with at-least-once window);
    //  - AIMD growth across chunks: a chunk only completes if it fit the
    //    invocation budget, so grow the next chunk by 1.25x (cap 4x the
    //    requested chunk size). Completion is the measurement.
    const startIndex = st.index;
    const want = Math.min(st.nextChunk ?? chunkSize, chunkSize * 4);
    const hardEnd = Math.min(st.items.length, startIndex + want);
    let i = startIndex;
    for (; i < hardEnd; i++) {
      // Slice auto-key: stable across checkpoint replays of this item, so a
      // durable queue send from the hook cannot duplicate on re-execution.
      this.ctx.callHook(name, st.items[i], `slice:${st.hash}:${i}`);
      if ((i - startIndex + 1) % 16 === 0 && i + 1 < hardEnd) {
        st.index = i + 1;
        this.persistSlice(key, trigger, name, st);
      }
    }
    const processed = i - startIndex;
    if (processed > 0 && !st.done) {
      st.nextChunk = Math.max(chunkSize, Math.min(chunkSize * 4, Math.floor(processed * 1.25) || chunkSize));
    }
    st.index = i;
    st.done = st.index >= st.items.length;
    this.persistSlice(key, trigger, name, st);
    if (st.done) {
      this.ctx.stats.slicesCompleted++;
      this.ctx.notify({ ts: now, kind: "log", message: `slice ${name} complete (${st.items.length} items)` });
      // Release the in-memory payload copy; state remains in the store.
      this.cache.delete(key);
    }
    } finally {
      this.active.delete(key);
    }
  }


  continueDue(now: number): void {
    for (const s of this.ctx.listSlices()) {
      const st = this.getSliceState(this.sliceKey(s.trigger, s.name));
      if (st && !st.done) this.step(s.trigger, s.name, s.chunkSize, null, now);
    }
  }

  hasInFlight(): boolean {
    for (const s of this.ctx.listSlices()) {
      const st = this.getSliceState(this.sliceKey(s.trigger, s.name));
      if (st && !st.done) return true;
    }
    return false;
  }
}

export function createSliceImpl(ctx: SliceCtx): SliceImpl {
  return new SliceImplImpl(ctx);
}
