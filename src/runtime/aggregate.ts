/**
 * Cross-actor aggregate core (storage-agnostic, mirrors area.ts).
 *
 * Members push absolute `(seq, value)` per field; the companion
 * AggregateWatch applies each delta idempotently: only a strictly higher
 * seq than the stored watermark per member changes state (duplicates and
 * stale/out-of-order deliveries are ignored). Removes keep a tombstone
 * seq so a lagging duplicate cannot resurrect a removed member.
 * Compute is O(members) per query in v1 (sum/count maintained by scan;
 * max/min cannot decrement incrementally without a histogram — fleet
 * sizes here are small; sharding/histograms are documented v2 work).
 */

export type AggOp = "mean" | "sum" | "count" | "max" | "min";

export interface AggMember {
  seq: number;
  /** null = removed (tombstone retains seq for dedupe). */
  value: number | null;
  appliedAt: number;
}

export type AggMembers = Record<string, AggMember>;

export interface AggFieldResult {
  sum: number;
  count: number;
  mean: number | null;
  max: number | null;
  min: number | null;
  watermarks: Record<string, number>;
}

function unsafeMemberId(id: unknown): boolean {
  return (
    typeof id !== "string" ||
    id.length === 0 ||
    id === "__proto__" ||
    id === "constructor" ||
    id === "prototype"
  );
}

/** Apply a member delta. Returns true iff state changed. */
export function applyAggDelta(members: AggMembers, id: string, seq: number, value: number, now: number): boolean {
  if (unsafeMemberId(id)) return false;
  if (typeof seq !== "number" || !Number.isFinite(seq) || seq < 0) return false;
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  const cur = Object.prototype.hasOwnProperty.call(members, id) ? members[id] : undefined;
  if (cur && seq <= cur.seq) return false;
  members[id] = { seq, value, appliedAt: now };
  return true;
}

/** Apply a member removal (tombstone). Returns true iff state changed. */
export function applyAggRemove(members: AggMembers, id: string, seq: number, now: number): boolean {
  if (unsafeMemberId(id)) return false;
  if (typeof seq !== "number" || !Number.isFinite(seq) || seq < 0) return false;
  const cur = Object.prototype.hasOwnProperty.call(members, id) ? members[id] : undefined;
  if (cur && seq <= cur.seq) return false;
  members[id] = { seq, value: null, appliedAt: now };
  return true;
}

/** Drop members silent past idleMs (tombstone seq retained). Returns true iff changed. */
export function pruneAggIdle(members: AggMembers, now: number, idleMs: number): boolean {
  let changed = false;
  for (const [id, m] of Object.entries(members)) {
    if (m.value !== null && now - m.appliedAt > idleMs) {
      members[id] = { seq: m.seq, value: null, appliedAt: now };
      changed = true;
    }
  }
  return changed;
}

export function computeAggField(members: AggMembers): AggFieldResult {
  let sum = 0;
  let count = 0;
  let max: number | null = null;
  let min: number | null = null;
  const watermarks: Record<string, number> = {};
  for (const [id, m] of Object.entries(members)) {
    watermarks[id] = m.seq;
    if (m.value === null || typeof m.value !== "number" || !Number.isFinite(m.value)) continue;
    sum += m.value;
    count++;
    if (max === null || m.value > max) max = m.value;
    if (min === null || m.value < min) min = m.value;
  }
  return { sum, count, mean: count ? sum / count : null, max, min, watermarks };
}

/**
 * Engine-side aggregate stream bookkeeping (extracted from engine.ts,
 * Phase 4 E6): registration of initial values, pending-push reads,
 * and ack clearing. Injected only for programs declaring aggregates;
 * generated subclasses provide createAggEngineImpl().
 */
export type AggFieldsMap = Map<string, { seqKey: string; pendingKey: string }>;
type AggStore = { get(k: string): unknown; set(k: string, v: unknown): void; delete(k: string): void };

export interface AggEngineImpl {
  register(store: AggStore, aggFields: AggFieldsMap, getStateValue: (field: string) => unknown): void;
  pending(store: AggStore, aggFields: AggFieldsMap): { field: string; seq: number; value: number }[];
  noteAck(store: AggStore, aggFields: AggFieldsMap, field: string, seq: number): void;
}

export function createAggEngineImpl(): AggEngineImpl {
  return {
    register(store, aggFields, getStateValue) {
      for (const [field, keys] of aggFields) {
        if (store.get(keys.seqKey) !== undefined) continue;
        const value = getStateValue(field);
        if (typeof value !== "number" || !Number.isFinite(value)) continue;
        store.set(keys.seqKey, 1);
        store.set(keys.pendingKey, { seq: 1, value });
      }
    },
    pending(store, aggFields) {
      const out: { field: string; seq: number; value: number }[] = [];
      for (const [field, keys] of aggFields) {
        const p = store.get(keys.pendingKey) as { seq?: unknown; value?: unknown } | undefined;
        if (p && typeof p.seq === "number" && typeof p.value === "number") out.push({ field, seq: p.seq, value: p.value });
      }
      return out;
    },
    noteAck(store, aggFields, field, seq) {
      const keys = aggFields.get(field);
      if (!keys) return;
      const p = store.get(keys.pendingKey) as { seq?: unknown } | undefined;
      if (p && p.seq === seq) store.delete(keys.pendingKey);
    },
  };
}

/**
 * Adapter-side pending-push drain (extracted from do-base.ts, Phase 4
 * E6): pushes absolute values to the companion AggregateWatch with
 * per-field window throttling. Injected only for aggregate programs.
 * Failures retain pending entries for replay (unchanged semantics).
 */
export interface AggPushHost {
  aggregates: { field: string; everyMs?: number }[] | undefined;
  pending(): { field: string; seq: number; value: number }[];
  noteAck(field: string, seq: number): void;
  blobGet(key: string): unknown;
  blobSet(key: string, value: unknown): void;
  aggregateNamespace(): { getByName?: (n: string) => { applyAggDelta(id: string, field: string, seq: number, value: number): Promise<unknown> } } | undefined;
  instanceName(): string;
  setRetryAt(at: number | null): void;
}

export interface AggregatePushImpl {
  push(host: AggPushHost): Promise<void>;
}

export function createAggregatePushImpl(): AggregatePushImpl {
  return {
    async push(host) {
      const aggs = host.aggregates;
      if (!aggs || aggs.length === 0) return;
      const pending = host.pending();
      if (!pending.length) {
        host.setRetryAt(null);
        return;
      }
      const ns = host.aggregateNamespace();
      if (!ns || typeof ns.getByName !== "function") return; // pending retained; replayed when binding exists
      const stub = ns.getByName("default");
      const instanceName = host.instanceName();
      let retryAt: number | null = null;
      for (const p of pending) {
        const onField = aggs.filter((a) => a.field === p.field);
        const every = onField.every((a) => a.everyMs !== undefined) ? Math.min(...onField.map((a) => a.everyMs as number)) : Infinity;
        if (Number.isFinite(every)) {
          const last = Number(host.blobGet(`meta:aggpush:${p.field}`) ?? 0);
          const now = Date.now();
          if (last > 0 && now - last < every) {
            retryAt = retryAt === null ? last + every : Math.min(retryAt, last + every);
            continue;
          }
        }
        try {
          await stub.applyAggDelta(instanceName, p.field, p.seq, p.value);
          host.noteAck(p.field, p.seq);
          host.blobSet(`meta:aggpush:${p.field}`, Date.now());
        } catch {
          /* retained for replay */
        }
      }
      host.setRetryAt(retryAt);
    },
  };
}

export function aggValue(result: AggFieldResult, op: AggOp): number | null {
  switch (op) {
    case "sum":
      return result.sum;
    case "count":
      return result.count;
    case "mean":
      return result.mean;
    case "max":
      return result.max;
    case "min":
      return result.min;
  }
}
