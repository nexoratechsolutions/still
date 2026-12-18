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
 *  - Reads see the in-memory blob, then legacy per-key entries (pre-blob
 *    deploys). Writes update the blob cache and its JSON fragments directly;
 *    `flush()` writes the row with exactly one `put` (0 if nothing changed).
 *  - Non-blob keys (notifications, slices, counters, cache) pass through.
 *  - Legacy per-key rows are migrated into the blob and deleted once.
 *  - Unflushed state is lost on eviction: flush at end of every unit of
 *    work (event/alarm/init) keeps the loss window at zero in practice.
 *
 * Representation: the stored row is JSON text (a string), not an object or
 * Map. DO storage structured-clones values on put; cloning a small string
 * is several times cheaper than cloning an object graph (Node rig: ~0.6 µs
 * vs ~2.5-3.3 µs for the same logical content), and byte-counting rigs see
 * the real serialized size. Legacy object/Map blobs are still accepted on
 * read and rewritten as JSON text on the next flush.
 *
 * Serialization: the blob keeps a per-key fragment cache, so a write only
 * re-serializes the changed entries and a flush just concatenates cached
 * fragments. Expectation meta objects (the only nested hot value) use a
 * fixed-field serializer instead of generic JSON.stringify (~10x faster for
 * their shape). Output is ordinary JSON with JSON.stringify semantics
 * (undefined properties omitted, non-finite numbers as null, escaped strings).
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

/** Old per-day budget keys (budget:YYYY-MM-DD:requests) from pre-single-key builds; dropped on load. */
function isLegacyBudgetKey(key: string): boolean {
  return key.startsWith("budget:") && key !== "budget:counters";
}

const KEY_PREFIX_CACHE = new Map<string, string>();
function keyPrefix(key: string): string {
  let p = KEY_PREFIX_CACHE.get(key);
  if (p === undefined) {
    p = JSON.stringify(key) + ":";
    KEY_PREFIX_CACHE.set(key, p);
  }
  return p;
}

const META_FIELDS = new Set([
  "createdAt",
  "firedOffsets",
  "lastAt",
  "alerted",
  "alertCount",
  "suspectFired",
  "lastFiredAt",
  "intervals",
  "suspectElapsedMs",
  "alertElapsedMs",
]);

/** JSON for an ExpectationMeta-shaped object in fixed field order (~10x faster than JSON.stringify). */
function serializeMeta(m: Record<string, unknown>): string {
  let s = '{"createdAt":' + (m.createdAt as number);
  const fo = m.firedOffsets;
  if (fo !== undefined) s += (fo as unknown[]).length === 0 ? ',"firedOffsets":[]' : ',"firedOffsets":' + serializeValue(fo);
  const la = m.lastAt;
  if (la !== undefined) s += ',"lastAt":' + (la as number);
  const al = m.alerted;
  if (al !== undefined) s += al ? ',"alerted":true' : ',"alerted":false';
  const ac = m.alertCount;
  if (ac !== undefined) s += ',"alertCount":' + (ac as number);
  const sf = m.suspectFired;
  if (sf !== undefined) s += sf ? ',"suspectFired":true' : ',"suspectFired":false';
  const lf = m.lastFiredAt;
  if (lf !== undefined) s += ',"lastFiredAt":' + (lf as number);
  const iv = m.intervals;
  if (iv !== undefined) s += ',"intervals":' + serializeValue(iv);
  const se = m.suspectElapsedMs;
  if (se !== undefined) s += ',"suspectElapsedMs":' + (se as number);
  const ae = m.alertElapsedMs;
  if (ae !== undefined) s += ',"alertElapsedMs":' + (ae as number);
  // Unknown extra fields (future meta additions) are kept in insertion order.
  for (const k in m) {
    if (!hasOwn.call(m, k) || META_FIELDS.has(k)) continue;
    const v = m[k];
    if (v === undefined) continue;
    s += "," + keyPrefix(k) + serializeValue(v);
  }
  return s + "}";
}

function serializeValue(v: unknown): string {
  if (v === null) return "null";
  const t = typeof v;
  if (t === "number") return Number.isFinite(v as number) ? String(v) : "null";
  if (t === "boolean") return v ? "true" : "false";
  if (t === "string") return JSON.stringify(v);
  if (Array.isArray(v)) {
    const len = v.length;
    if (len === 0) return "[]";
    let s = "[";
    for (let i = 0; i < len; i++) {
      if (i) s += ",";
      const x = v[i];
      const xt = typeof x;
      if (xt === "number") s += Number.isFinite(x as number) ? String(x) : "null";
      else if (xt === "string") s += JSON.stringify(x);
      else s += x === undefined ? "null" : serializeValue(x);
    }
    return s + "]";
  }
  if (t === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.createdAt === "number" && Array.isArray(o.firedOffsets)) return serializeMeta(o);
    return JSON.stringify(o) ?? "null";
  }
  return "null";
}

export class BlobKvStore implements Store {
  private blobCache: Record<string, unknown> | null = null;
  /** Logical key -> serialized `"key":value` JSON fragment (flush concatenates these). */
  private fragments = new Map<string, string>();
  private dirty = false;
  private blobLoaded = false;
  /** True once a flush has migrated legacy per-key rows into the blob (with __v stamp). */
  private authoritative = false;

  constructor(private readonly kv: KvLike) {}

  private fragmentFor(key: string, value: unknown): string {
    return keyPrefix(key) + serializeValue(value);
  }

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
      const blob = this.kv.get(BLOB_KEY) as string | Record<string, unknown> | Map<string, unknown> | undefined;
      const out: Record<string, unknown> = {};
      if (typeof blob === "string") {
        // JSON-text blob (current format): parsing happens once per wake.
        // Corrupt or non-object JSON is treated as an empty non-authoritative
        // blob so legacy per-key rows remain readable via fallback/migration.
        let parsed: unknown;
        try {
          parsed = JSON.parse(blob);
        } catch {
          parsed = undefined;
        }
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          this.authoritative = rec["__v"] === 1;
          for (const k in rec) if (k !== "__v" && hasOwn.call(rec, k) && !isLegacyBudgetKey(k)) out[k] = rec[k];
        }
      } else if (blob instanceof Map) {
        this.authoritative = blob.get("__v") === 1;
        for (const [k, v] of blob) if (k !== "__v" && !isLegacyBudgetKey(k)) out[k] = v;
      } else if (blob && typeof blob === "object" && !Array.isArray(blob)) {
        this.authoritative = blob["__v"] === 1;
        for (const k in blob) if (k !== "__v" && hasOwn.call(blob, k) && !isLegacyBudgetKey(k)) out[k] = blob[k];
      }
      this.blobCache = out;
      const frag = new Map<string, string>();
      for (const k in out) if (hasOwn.call(out, k)) frag.set(k, this.fragmentFor(k, out[k]));
      this.fragments = frag;
    }
    return this.blobCache as Record<string, unknown>;
  }

  get(key: string): unknown {
    if (this.isBlobKey(key)) {
      const blob = this.loadBlob();
      if (hasOwn.call(blob, key)) return blob[key];
      if (this.authoritative) return undefined; // blob is the whole keyspace
    }
    return this.kv.get(key);
  }

  set(key: string, value: unknown): void {
    if (this.isBlobKey(key)) {
      // Authoritative fast path: update the in-memory blob and its JSON
      // fragment immediately; flush only concatenates and writes once.
      const blob = this.loadBlob();
      blob[key] = value;
      this.fragments.set(key, this.fragmentFor(key, value));
      this.dirty = true;
    } else this.kv.put(key, value);
  }

  delete(key: string): void {
    if (this.isBlobKey(key)) {
      const blob = this.loadBlob();
      delete blob[key];
      this.fragments.delete(key);
      this.dirty = true;
    } else this.kv.delete(key);
  }

  list(prefix: string, opts?: { limit?: number; startAfter?: string }): [string, unknown][] {
    // A prefix is fully inside the blob keyspace only when it starts with a
    // blob prefix (e.g. "state:"). A broader prefix ("" or "s") overlaps the
    // blob but must still scan kv for direct keys (notif:, slice:, ...).
    const blobCovered = BLOB_PREFIXES.some((p) => prefix.startsWith(p));
    const blobOverlap = blobCovered || BLOB_PREFIXES.some((p) => p.startsWith(prefix));
    // Fast path: direct (non-blob) keyspaces such as notif:/slice: never
    // touch the blob itself, so the kv.list result is already the exact
    // answer (sorted, limit pushed down).
    if (!blobOverlap && prefix.length > 0 && !prefix.startsWith("blob:") && !BLOB_KEY.startsWith(prefix)) {
      return [...this.kv.list({ prefix, startAfter: opts?.startAfter, limit: opts?.limit })];
    }
    const merged = new Map<string, unknown>();
    if (blobOverlap) this.loadBlob();
    // Once authoritative, the blob is the complete keyspace for covered blob
    // prefixes: skip the legacy kv.list scan entirely (cold-wake saving).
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
    let out = [...merged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (opts?.limit !== undefined) out = out.slice(0, opts.limit);
    return out;
  }

  private putBlob(): void {
    let s = '{"__v":1';
    for (const f of this.fragments.values()) s += "," + f;
    this.kv.put(BLOB_KEY, s + "}");
  }

  /**
   * Write the blob row with exactly one put (0 if nothing changed). First
   * flush after a legacy deploy migrates all legacy per-key rows into the
   * blob, stamps it authoritative (__v=1), and deletes the shadowed legacy
   * keys (one-time cost).
   */
  flush(): void {
    if (!this.dirty) return;
    if (!this.authoritative) {
      const blob = this.loadBlob();
      const legacyKeys: string[] = [];
      for (const prefix of BLOB_PREFIXES) {
        for (const [k, v] of this.kv.list({ prefix })) {
          if (!isLegacyBudgetKey(k) && !(k in blob)) {
            blob[k] = v;
            this.fragments.set(k, this.fragmentFor(k, v));
          }
          legacyKeys.push(k);
        }
      }
      this.putBlob();
      for (const k of legacyKeys) this.kv.delete(k);
      this.authoritative = true;
    } else {
      this.putBlob();
    }
    this.dirty = false;
  }

  get pending(): number {
    return this.dirty ? 1 : 0;
  }
}
