/**
 * DurableFx — compiler-generated durable queue effects for Still actors.
 *
 * Semantics (see SPEC.md "Durable queue effects" and docs/PROTO-EFFECTS2.md):
 *  - send(): record intent (single pass-through row `fxintent:main`) BEFORE
 *    the platform send, embed a stable effect id (`__stillFx`) in the
 *    envelope, then mark done. A crash in the send→done window replays the
 *    SAME intent (same fx) on the next wake — never a fresh send.
 *  - Re-execution safety needs a stable logical key: explicit `{key}`,
 *    slice auto-key (`slice:<hash>:<index>`), or notification auto-key
 *    (`notif:<seq>`), supplied via `workKey` ALS context by the adapter.
 *    Unkeyed sends are protected only within the call (crash replay) and
 *    by consumer dedupe of redeliveries — NOT against producer re-execution.
 *  - Consumers dedupe automatically (adapter-side seen-window, default
 *    1024 fx ids persisted in the actor blob alongside handler state, so
 *    seen-mark and handler effects commit atomically). Within the window
 *    handler processing is effectively-once; after eviction a redelivery
 *    is processed again (documented at-least-once fallback).
 *
 * Honest ceilings: exactly-once delivery is NOT claimed (platform queues
 * are at-least-once); external non-idempotent effects inside handlers are
 * not covered by consumer dedupe (they need their own downstream key).
 */

export interface FxStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export interface FxTransport {
  send(queue: string, body: unknown): Promise<void>;
  sendBatch(queue: string, bodies: unknown[]): Promise<void>;
}

export interface DurableFxDeps {
  store: FxStore;
  actor: string;
  instance: string;
  transport: FxTransport;
  /** Charge journal rows against the writes budget (throws when exhausted). */
  onRows?: (n: number) => void;
  /** ALS-provided logical work key for the current hook (slice/notification auto-keys). */
  workKey?: () => string | undefined;
  /** Bounded done/seen windows (default 1024). */
  window?: number;
}

export interface FxPendingEntry {
  fx: string;
  seq: number;
  queue: string;
  body: unknown;
  logicalKey?: string;
}

interface FxRow {
  v: 1;
  inc: string;
  nextSeq: number;
  pending: FxPendingEntry[];
  done: { fx: string; logicalKey?: string }[];
}

const INTENT_KEY = "fxintent:main";
const SEEN_KEY = "meta:fxSeen";
export const FX_SEEN_WINDOW = 1024;

function randomInc(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Ownership clone for journaled bodies (Phase 4 E2): the stored entry
 * must own its body so later caller mutation cannot rewrite the
 * journaled intent (crash-replay safety) in any store implementation.
 * Journaled bodies reach a platform queue, i.e. they are JSON values;
 * object/array bodies are normalized through JSON once at entry
 * creation (cost proportional to the body, not the journal row).
 * Primitives are immutable and pass through. Pre-E2, the whole-row
 * JSON clone at persist time provided this isolation incidentally.
 */
function ownedBody(body: unknown): unknown {
  return body !== null && typeof body === "object"
    ? (JSON.parse(JSON.stringify(body)) as unknown)
    : body;
}

/** Envelope a body with its effect id. Object bodies spread; others wrap. */
export function fxEnvelope(body: unknown, fx: string): unknown {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    return { ...(body as Record<string, unknown>), __stillFx: fx };
  }
  return { body, __stillFx: fx };
}

/** Extract fx from a delivered message body; returns a stripped copy. */
export function fxExtract(body: unknown): { fx?: string; clean: unknown } {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>;
    if (typeof rec["__stillFx"] === "string") {
      const { __stillFx, ...rest } = rec;
      return { fx: __stillFx, clean: rest };
    }
  }
  return { clean: body };
}

export class DurableFx {
  private row: FxRow | null = null;
  private readonly window: number;

  constructor(private readonly deps: DurableFxDeps) {
    this.window = deps.window ?? 1024;
  }

  /**
   * Structural snapshot (Phase 4 E2): copy the row object and both
   * arrays plus their entry objects — everything DurableFx itself
   * mutates (nextSeq, pending push/filter-reassign, done push/splice)
   * is isolated from any by-reference store, so un-persisted edits
   * still vanish with the instance (crash semantics). Entry bodies
   * are owned clones made at entry creation (see ownedBody), and
   * entries are never mutated after creation, so sharing the body
   * reference between live row and snapshot cannot corrupt stored
   * state; in production the platform store additionally serializes
   * synchronously at put time. Replaces JSON deep-clone of the whole
   * row (~95–142KB) on every load/persist: at the 1024-entry cap that
   * clone cost ~570µs of the ~1140µs measured send cost.
   */
  private snapshotRow(row: FxRow): FxRow {
    return {
      ...row,
      pending: row.pending.map((e) => ({ ...e })),
      done: row.done.map((d) => ({ ...d })),
    };
  }

  private load(): FxRow {
    if (!this.row) {
      const raw = this.deps.store.get(INTENT_KEY) as unknown;
      this.row = this.normalizeRow(raw);
    }
    return this.row;
  }

  /** Defensively normalize a stored journal row; malformed/missing fields fall back to a valid empty row. */
  private normalizeRow(raw: unknown): FxRow {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { v: 1, inc: randomInc(), nextSeq: 0, pending: [], done: [] };
    }
    const r = raw as { inc?: unknown; nextSeq?: unknown; pending?: unknown; done?: unknown };
    const inc = typeof r.inc === "string" && r.inc.length > 0 ? r.inc : randomInc();
    const pending: FxPendingEntry[] = [];
    let maxSeq = -1;
    if (Array.isArray(r.pending)) {
      for (const item of r.pending) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const p = item as Record<string, unknown>;
        if (
          typeof p.fx !== "string" ||
          typeof p.queue !== "string" ||
          typeof p.seq !== "number" ||
          !Number.isFinite(p.seq) ||
          p.seq < 0
        ) {
          continue;
        }
        const seq = Math.floor(p.seq);
        const entry: FxPendingEntry = { fx: p.fx, seq, queue: p.queue, body: p.body };
        if (typeof p.logicalKey === "string") entry.logicalKey = p.logicalKey;
        pending.push(entry);
        if (seq > maxSeq) maxSeq = seq;
      }
    }
    const done: { fx: string; logicalKey?: string }[] = [];
    if (Array.isArray(r.done)) {
      for (const item of r.done) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const d = item as Record<string, unknown>;
        if (typeof d.fx !== "string") continue;
        const entry: { fx: string; logicalKey?: string } = { fx: d.fx };
        if (typeof d.logicalKey === "string") entry.logicalKey = d.logicalKey;
        done.push(entry);
      }
    }
    const rawNext = typeof r.nextSeq === "number" && Number.isFinite(r.nextSeq) && r.nextSeq >= 0 ? Math.floor(r.nextSeq) : 0;
    const nextSeq = Math.max(rawNext, maxSeq + 1);
    return { v: 1, inc, nextSeq, pending, done };
  }

  private persist(): void {
    this.deps.onRows?.(1);
    this.deps.store.set(INTENT_KEY, this.snapshotRow(this.row!));
  }

  private fxId(seq: number): string {
    return `sfx1.${this.deps.actor}.${encodeURIComponent(this.deps.instance)}.${this.load().inc}.${seq}`;
  }

  pendingCount(): number {
    return this.load().pending.length;
  }

  /** Journal + send one message. Returns the effect id. */
  async send(queue: string, body: unknown, opts?: { key?: string }): Promise<string> {
    const row = this.load();
    const logicalKey = opts?.key ?? this.deps.workKey?.();
    if (logicalKey !== undefined) {
      const done = row.done.find((d) => d.logicalKey === logicalKey);
      if (done) return done.fx;
      const pending = row.pending.find((p) => p.logicalKey === logicalKey && p.queue === queue);
      if (pending) {
        await this.deps.transport.send(queue, fxEnvelope(pending.body, pending.fx));
        this.finish([pending]);
        return pending.fx;
      }
    }
    const seq = row.nextSeq++;
    const entry: FxPendingEntry = {
      fx: this.fxId(seq),
      seq,
      queue,
      body: ownedBody(body),
      ...(logicalKey !== undefined ? { logicalKey } : {}),
    };
    row.pending.push(entry);
    this.persist(); // intent durable BEFORE the platform send (set 1)
    await this.deps.transport.send(queue, fxEnvelope(body, entry.fx));
    this.finish([entry]); // set 2
    return entry.fx;
  }

  /** Journal + send a batch: one intent put, one platform sendBatch, one done put. */
  async sendBatch(queue: string, bodies: unknown[], opts?: { keys?: (string | undefined)[] }): Promise<string[]> {
    const row = this.load();
    const out: string[] = [];
    const toSend: FxPendingEntry[] = [];
    const queuedFx = new Set<string>();
    const queueSend = (entry: FxPendingEntry) => {
      if (queuedFx.has(entry.fx)) return;
      queuedFx.add(entry.fx);
      toSend.push(entry);
    };
    let dirty = false;
    bodies.forEach((body, i) => {
      // Work-key context applies per hook invocation, not per batch item:
      // batches take explicit per-item keys only (else items would collapse
      // onto one logical key).
      const logicalKey = opts?.keys?.[i];
      if (logicalKey !== undefined) {
        const done = row.done.find((d) => d.logicalKey === logicalKey);
        if (done) {
          out[i] = done.fx;
          return;
        }
        const pending = row.pending.find((p) => p.logicalKey === logicalKey && p.queue === queue);
        if (pending) {
          out[i] = pending.fx;
          queueSend(pending);
          return;
        }
      }
      const seq = row.nextSeq++;
      const entry: FxPendingEntry = {
        fx: this.fxId(seq),
        seq,
        queue,
        body: ownedBody(body),
        ...(logicalKey !== undefined ? { logicalKey } : {}),
      };
      row.pending.push(entry);
      dirty = true;
      out[i] = entry.fx;
      queueSend(entry);
    });
    if (dirty) this.persist();
    if (toSend.length) {
      await this.deps.transport.sendBatch(queue, toSend.map((e) => fxEnvelope(e.body, e.fx)));
      this.finish(toSend);
    }
    return out;
  }

  /**
   * Resend pending intents oldest-first; stops at the first transport
   * failure (remaining stay pending). Persisted once per run — a crash
   * mid-replay resends the whole pending set, which consumer dedupe absorbs.
   */
  async replayPending(): Promise<{ sent: number; remaining: number }> {
    const row = this.load();
    if (!row.pending.length) return { sent: 0, remaining: 0 };
    const finished: FxPendingEntry[] = [];
    for (const entry of [...row.pending]) {
      try {
        await this.deps.transport.send(entry.queue, fxEnvelope(entry.body, entry.fx));
      } catch {
        break;
      }
      finished.push(entry);
    }
    if (finished.length) this.finish(finished);
    return { sent: finished.length, remaining: this.load().pending.length };
  }

  private finish(entries: FxPendingEntry[]): void {
    const row = this.load();
    const doneFx = new Set(entries.map((e) => e.fx));
    row.pending = row.pending.filter((p) => !doneFx.has(p.fx));
    const knownDone = new Set(row.done.map((d) => d.fx));
    for (const e of entries) {
      if (knownDone.has(e.fx)) continue;
      knownDone.add(e.fx);
      row.done.push({ fx: e.fx, ...(e.logicalKey !== undefined ? { logicalKey: e.logicalKey } : {}) });
    }
    if (row.done.length > this.window) row.done.splice(0, row.done.length - this.window);
    this.persist();
  }
}

/** Consumer seen-window helpers (persisted in the actor blob via `meta:fxSeen`). */

/**
 * Compact seen-window encoding (Phase 4 E3). v1 stored
 * `{ids: string[]}` — at the 1024-id cap that is 55–61KB serialized
 * inside every blob flush. v2 stores `{v:2, g, e}`: `g` is the table
 * of producer groups (`<actor>.<instance>.<incarnation>` parsed from
 * `sfx1.` ids) and `e` is one packed arrival-ordered entry string
 * (`gi.seq,...`; foreign ids as `~`-prefixed URI-encoded tokens). Measured
 * `[LOCAL-WORKERD]`: 61,449B → 9,283B at cap (−85%), put+get 85µs → 15µs/iter
 * (nested-pair variant measured slower in workerd: 225µs — graph node count
 * dominates serialization cost there). Arrival order is preserved
 * exactly, so FIFO eviction is identical; the value still lives under
 * the same blob key, so seen-mark + handler effects commit atomically
 * in the same flush as before. Decoding dual-reads v1 (migration:
 * first add after upgrade rewrites as v2). Rollback note: pre-E3 code
 * reading v2 sees no `ids` and starts with an empty window (dedupe
 * lost, at-least-once fallback) — deploy/rollback order matters.
 */
export interface FxSeenV2 {
  v: 2;
  g: string[];
  /** Packed entries: "gi.seq,gi.seq,..." for sfx1 ids (arrival order),
   *  "~"+encodeURIComponent(id) for foreign ids. One string serializes
   *  far cheaper in workerd than 1024 sub-arrays (measured Phase 4 E3:
   *  flat packed: 9,283B / 15us per put+get vs nested pairs 225us). */
  e: string;
}

function parseSfx1Id(id: string): { group: string; seq: number } | null {
  if (!id.startsWith("sfx1.")) return null;
  const dot = id.lastIndexOf(".");
  if (dot <= 5) return null;
  const tail = id.slice(dot + 1);
  if (!/^\d+$/.test(tail)) return null;
  const seq = Number(tail);
  if (String(seq) !== tail) return null; // leading zeros etc: keep verbatim
  return { group: id.slice(5, dot), seq };
}

function encodeToken(id: string, g: string[], gidx: Map<string, number>): string {
  const parsed = parseSfx1Id(id);
  if (!parsed) return `~${encodeURIComponent(id)}`;
  let gi = gidx.get(parsed.group);
  if (gi === undefined) {
    gi = g.length;
    gidx.set(parsed.group, gi);
    g.push(parsed.group);
  }
  return `${gi}.${parsed.seq}`;
}

export function fxSeenEncode(set: Set<string>): FxSeenV2 {
  const g: string[] = [];
  const gidx = new Map<string, number>();
  const tokens: string[] = [];
  for (const id of set) tokens.push(encodeToken(id, g, gidx));
  return { v: 2, g, e: tokens.join(",") };
}

export function fxSeenDecode(raw: unknown): Set<string> {
  const out = new Set<string>();
  if (!raw || typeof raw !== "object") return out;
  const r = raw as { ids?: unknown; v?: unknown; g?: unknown; e?: unknown };
  if (Array.isArray(r.ids)) {
    for (const id of r.ids) if (typeof id === "string") out.add(id);
    return out;
  }
  if (r.v === 2 && Array.isArray(r.g) && typeof r.e === "string" && r.e !== "") {
    for (const token of r.e.split(",")) {
      if (token.startsWith("~")) {
        try {
          out.add(decodeURIComponent(token.slice(1)));
        } catch {
          // Malformed percent-escape in a foreign id token: skip it.
        }
        continue;
      }
      const dot = token.indexOf(".");
      if (dot <= 0) continue;
      const group = (r.g as string[])[Number(token.slice(0, dot))];
      if (typeof group === "string") out.add(`sfx1.${group}.${token.slice(dot + 1)}`);
    }
  }
  return out;
}

export function fxSeenLoad(store: FxStore): Set<string> {
  return fxSeenDecode(store.get(SEEN_KEY));
}

export function fxSeenHas(store: FxStore, fx: string, cache?: Set<string>): boolean {
  return (cache ?? fxSeenLoad(store)).has(fx);
}

/** Buffer the seen-mark in the store (commits with the caller's blob flush). */
export function fxSeenAdd(store: FxStore, fx: string, window: number = FX_SEEN_WINDOW, cache?: Set<string>): void {
  const set = cache ?? fxSeenLoad(store);
  if (!set.has(fx)) {
    set.add(fx);
    while (set.size > window) {
      const oldest = set.values().next().value as string;
      set.delete(oldest);
    }
  }
  store.set(SEEN_KEY, fxSeenEncode(set));
}
