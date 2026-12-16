/**
 * Row-diet storage adapter: coalesces all `state:`/`exp:` writes of one
 * unit of work (event/alarm) into ONE storage row (`blob:main`).
 *
 * Why: SQLite-backed Durable Object storage bills per row written
 * (free: 100k/day). A naive ping writes state + expectation meta = 2 rows;
 * at 1 ping/sec that is 172,800 rows/day — over the free limit alone.
 * Buffering the bounded, small state+meta keyspace into one blob row per
 * event halves that to 86,400/day, and zero when nothing changed.
 *
 * Semantics:
 *  - Reads see buffer → blob → legacy per-key entries (pre-blob deploys).
 *  - `flush()` merges the buffer into the blob with exactly one `put`.
 *  - Non-blob keys (notifications, slices, counters, cache) pass through.
 *  - Legacy per-key rows are migrated into the blob and deleted once.
 *  - Unflushed buffer is lost on eviction: flush at end of every unit of
 *    work (event/alarm/init) keeps the loss window at zero in practice.
 *
 * Representation: the in-memory cache and the stored row are plain
 * objects, not Maps. Structured-cloning a Map is measurably slower in DO
 * storage (Node rig: ~4.2 µs vs ~2.9 µs for the same 9 entries) and
 * JSON.stringify(Map) hides the real row bytes from byte-counting rigs.
 * Existing Map-format blobs are still accepted on read and rewritten as
 * plain objects on the next flush.
 */

import type { Store } from "./engine.js";

export interface KvLike {
  get(key: string): unknown;
  put(key: string, value: unknown): void;
  delete(key: string): void;
  list(opts: { prefix: string; limit?: number; startAfter?: string }): Iterable<[string, unknown]>;
}

const DELETED = Symbol("deleted");
const BLOB_KEY = "blob:main";

const BLOB_PREFIXES = ["state:", "exp:", "meta:", "alarm:", "budget:"];

const hasOwn = Object.prototype.hasOwnProperty;

export class BlobKvStore implements Store {
  private buffer = new Map<string, unknown>();
  private blobCache: Record<string, unknown> | null = null;
  private blobLoaded = false;
  /** True once a flush has migrated legacy per-key rows into the blob (with __v stamp). */
  private authoritative = false;

  constructor(private readonly kv: KvLike) {}

  private isBlobKey(key: string): boolean {
    // Blob prefixes start with distinct characters (s/e/m/a/b): dispatch on
    // the first code unit before the startsWith check (hot path on every
    // state/meta read and write).
    switch (key.charCodeAt(0)) {
      case 115: // s
        return key.startsWith("state:");
      case 101: // e
        return key.startsWith("exp:");
      case 109: // m
        return key.startsWith("meta:");
      case 97: // a
        return key.startsWith("alarm:");
      case 98: // b
        return key.startsWith("budget:");
      default:
        return false;
    }
  }

  private loadBlob(): Record<string, unknown> {
    if (!this.blobLoaded) {
      this.blobLoaded = true;
      const blob = this.kv.get(BLOB_KEY) as Record<string, unknown> | Map<string, unknown> | undefined;
      const out: Record<string, unknown> = {};
      if (blob instanceof Map) {
        this.authoritative = blob.get("__v") === 1;
        for (const [k, v] of blob) if (k !== "__v") out[k] = v;
      } else if (blob && typeof blob === "object") {
        this.authoritative = blob["__v"] === 1;
        for (const k in blob) if (k !== "__v" && hasOwn.call(blob, k)) out[k] = blob[k];
      }
      this.blobCache = out;
    }
    return this.blobCache as Record<string, unknown>;
  }

  private pruneDayIndex = -1;

  /** Drop budget day-keys older than the current UTC day (blob growth bound: flush is O(live entries)). Only today's counters are ever read; the scan runs once per UTC day, not on every flush. */
  private pruneOldBudgetKeys(blob: Record<string, unknown>): void {
    const dayIndex = Math.floor(Date.now() / 86_400_000);
    if (dayIndex === this.pruneDayIndex) return;
    this.pruneDayIndex = dayIndex;
    const cutoff = new Date(dayIndex * 86_400_000).toISOString().slice(0, 10);
    for (const k in blob) {
      if (k.startsWith("budget:") && k.slice(7, 17) < cutoff) delete blob[k];
    }
  }

  get(key: string): unknown {
    if (this.buffer.has(key)) {
      const v = this.buffer.get(key);
      return v === DELETED ? undefined : v;
    }
    if (this.isBlobKey(key)) {
      const blob = this.loadBlob();
      if (hasOwn.call(blob, key)) return blob[key];
      if (this.authoritative) return undefined; // blob is the whole keyspace
    }
    return this.kv.get(key);
  }

  set(key: string, value: unknown): void {
    if (this.isBlobKey(key)) this.buffer.set(key, value);
    else this.kv.put(key, value);
  }

  delete(key: string): void {
    if (this.isBlobKey(key)) this.buffer.set(key, DELETED);
    else this.kv.delete(key);
  }

  list(prefix: string, opts?: { limit?: number; startAfter?: string }): [string, unknown][] {
    // A prefix is fully inside the blob keyspace only when it starts with a
    // blob prefix (e.g. "state:"). A broader prefix ("" or "s") overlaps the
    // blob but must still scan kv for direct keys (notif:, slice:, ...).
    const blobCovered = BLOB_PREFIXES.some((p) => prefix.startsWith(p));
    const blobOverlap = blobCovered || BLOB_PREFIXES.some((p) => p.startsWith(prefix));
    // Fast path: direct (non-blob) keyspaces such as notif:/slice: never
    // touch the buffer (only blob keys are buffered) or the blob itself, so
    // the kv.list result is already the exact answer (sorted, limit pushed
    // down). Avoids the merge map + re-sort on every journal read.
    if (!blobOverlap && prefix.length > 0 && !prefix.startsWith("blob:") && !BLOB_KEY.startsWith(prefix)) {
      return [...this.kv.list({ prefix, startAfter: opts?.startAfter, limit: opts?.limit })];
    }
    const merged = new Map<string, unknown>();
    if (blobOverlap) this.loadBlob();
    // Once authoritative, the blob is the complete keyspace for covered blob
    // prefixes: skip the legacy kv.list scan entirely (cold-wake saving).
    // For direct keyspaces (notifications etc.) forward the limit so the
    // platform returns only the page we need instead of the whole cap.
    if (!(this.authoritative && blobCovered)) {
      for (const [k, v] of this.kv.list({ prefix, startAfter: opts?.startAfter, limit: blobOverlap ? undefined : opts?.limit })) {
        if (k === BLOB_KEY) continue; // physical blob row is not a logical key
        merged.set(k, v);
      }
    }
    if (blobOverlap) {
      const blob = this.loadBlob();
      for (const k in blob) {
        if (!hasOwn.call(blob, k)) continue;
        if (k.startsWith(prefix) && (opts?.startAfter === undefined || k > opts.startAfter)) merged.set(k, blob[k]);
      }
    }
    for (const [k, v] of this.buffer) {
      if (!k.startsWith(prefix)) continue;
      if (opts?.startAfter !== undefined && k <= opts.startAfter) continue;
      if (v === DELETED) merged.delete(k);
      else merged.set(k, v);
    }
    let out = [...merged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (opts?.limit !== undefined) out = out.slice(0, opts.limit);
    return out;
  }

  /**
   * Merge buffered blob-key writes into storage with exactly one put
   * (0 if empty). First flush after a legacy deploy migrates all legacy
   * per-key rows into the blob, stamps it authoritative (__v=1), and
   * deletes the shadowed legacy keys (one-time cost).
   */
  flush(): void {
    if (!this.buffer.size) return;
    const blob = this.loadBlob();
    if (this.authoritative) {
      // Steady state: mutate the cache object in place (no rebuild), prune
      // aged budget keys, one put of the live object.
      for (const [k, v] of this.buffer) {
        if (v === DELETED) delete blob[k];
        else blob[k] = v;
      }
      this.pruneOldBudgetKeys(blob);
      blob["__v"] = 1;
      this.kv.put(BLOB_KEY, blob);
      this.buffer.clear();
      return;
    }
    const legacyKeys: string[] = [];
    for (const prefix of BLOB_PREFIXES) {
      for (const [k, v] of this.kv.list({ prefix })) {
        if (!(k in blob)) blob[k] = v;
        legacyKeys.push(k);
      }
    }
    for (const [k, v] of this.buffer) {
      if (v === DELETED) delete blob[k];
      else blob[k] = v;
    }
    this.pruneOldBudgetKeys(blob);
    blob["__v"] = 1;
    this.kv.put(BLOB_KEY, blob);
    for (const k of legacyKeys) this.kv.delete(k);
    this.authoritative = true;
    this.buffer.clear();
  }

  get pending(): number {
    return this.buffer.size;
  }
}
