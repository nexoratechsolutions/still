import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parse } from "../src/parser.js";
import { toActorConfig } from "../src/compiler.js";
import { parseDueText } from "../src/runtime/parseDue.js";
import { createDerivedImpl } from "../src/runtime/derived.js";
import { Engine, MemoryStore, BudgetExceeded } from "../src/runtime/engine.js";
import { DurableFx, fxSeenDecode, type FxStore } from "../src/runtime/effects.js";
import { BlobKvStore, type KvLike } from "../src/runtime/blobstore.js";
import { applyAggDelta, applyAggRemove, computeAggField } from "../src/runtime/aggregate.js";
import { collectStreamText, linesFromStream } from "../src/runtime/stream.js";
import { StillBindings } from "../src/runtime/bindings.js";

class FakeKv implements KvLike {
  map = new Map<string, unknown>();
  get(key: string): unknown {
    return this.map.get(key);
  }
  put(key: string, value: unknown): void {
    this.map.set(key, value);
  }
  delete(key: string): void {
    this.map.delete(key);
  }
  list(opts: { prefix: string; limit?: number; startAfter?: string }): Iterable<[string, unknown]> {
    let out = [...this.map.entries()]
      .filter(([k]) => k.startsWith(opts.prefix) && (opts.startAfter === undefined || k > opts.startAfter))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (opts.limit !== undefined) out = out.slice(0, opts.limit);
    return out;
  }
}

function streamOf(chunks: (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(typeof c === "string" ? enc.encode(c) : c);
      controller.close();
    },
  });
}

// ---------- 1. parseDueText calendar validation ----------

test("parseDueText rejects calendar-rollover dates and tries later formats", () => {
  assert.deepEqual(parseDueText("Pay by 2026-13-45"), {});
  assert.deepEqual(parseDueText("Pay by 2026-02-30"), {});
  assert.deepEqual(parseDueText("Pay by 31/04/2026"), {});
  assert.deepEqual(parseDueText("Pay by 30 February 2026"), {});
  // Invalid ISO falls through to a later valid format in the same text.
  assert.deepEqual(parseDueText("bad 2026-02-30 then good 20/01/2026"), {
    dueMs: Date.UTC(2026, 0, 20),
  });
  assert.deepEqual(parseDueText("Pay £1,250.50 by 20/01/2026"), {
    amount: 1250.5,
    dueMs: Date.UTC(2026, 0, 20),
  });
  assert.equal(parseDueText("due 5 January 2026").dueMs, Date.UTC(2026, 0, 5));
  // Arbitrary input never throws.
  assert.deepEqual(parseDueText(""), {});
  assert.deepEqual(parseDueText(null as unknown as string), {});
  assert.deepEqual(parseDueText("9999-99-99 " + "x".repeat(50_000)), {});
});

// ---------- 2. derived time-dependent cache bypass ----------

test("derived: now()-dependent values recompute on every read; plain values stay cached", () => {
  const cfg = toActorConfig(
    parse(
      `actor A {
        state start: Number = 1000;
        derived age: Number = now() - start;
        derived doubleAge: Number = age * 2;
        derived fixed: Number = start + 1;
      }`,
    ).actors[0],
  );
  let now = 5000;
  const engine = new Engine(cfg, new MemoryStore(), { derivedImpl: createDerivedImpl(), now: () => now });
  engine.init();
  assert.equal(engine.getDerived("age"), 4000);
  assert.equal(engine.getDerived("doubleAge"), 8000);
  now = 9000;
  assert.equal(engine.getDerived("age"), 8000, "direct now() dependent is not stale");
  assert.equal(engine.getDerived("doubleAge"), 16000, "transitive now() dependent is not stale");

  const f1 = engine.getDerived("fixed");
  const comps = engine.derivedStats.computations;
  now = 12_000;
  assert.equal(engine.getDerived("fixed"), f1);
  assert.equal(engine.derivedStats.computations, comps, "non-time derived remains memoized");
});

test("derived: cyclic handcrafted maps are guarded during time-dependency analysis", () => {
  const impl = createDerivedImpl();
  const byName = new Map<string, any>([
    ["a", { kind: "ref", name: "b" }],
    ["b", { kind: "ref", name: "a" }],
  ]);
  assert.throws(
    () => impl.getDerived("a", byName, new Map(), { computations: 0, cacheHits: 0 }, () => 0, () => 1),
    /cycle/,
  );
});

// ---------- 3. engine validation + pagination sanitization ----------

test("engine: spendNeurons/chargeWrites validate finite non-negative values", () => {
  const cfg = toActorConfig(
    parse(`actor A { budget neurons 10, writes 3/day; state n: Number = 0; }`).actors[0],
  );
  const engine = new Engine(cfg, new MemoryStore(), { now: () => 1000 });
  engine.init();
  for (const bad of [NaN, Infinity, -Infinity, -1]) {
    assert.throws(() => engine.spendNeurons(bad), RangeError);
    assert.throws(() => engine.chargeWrites(bad), RangeError);
  }
  engine.spendNeurons(0);
  engine.chargeWrites(0);
  assert.equal(engine.neuronsSpentToday(), 0);
  assert.equal(engine.statsSnapshot().budgets.writes.spent, 0);
  engine.spendNeurons(4);
  engine.chargeWrites(2);
  assert.equal(engine.neuronsSpentToday(), 4);
  assert.equal(engine.statsSnapshot().budgets.writes.spent, 2);
  assert.throws(() => engine.spendNeurons(7), BudgetExceeded);
  assert.throws(() => engine.chargeWrites(2), BudgetExceeded);
  assert.equal(engine.neuronsSpentToday(), 4, "failed charge leaves spend unchanged");
});

test("engine: pagination args are sanitized to finite integer slices", () => {
  const cfg = toActorConfig(parse(`actor A { state n: Number = 0; }`).actors[0]);
  const store = new MemoryStore();
  store.set("notif:00000001", { seq: 1, ts: 1, kind: "alert", message: "a" });
  store.set("notif:00000002", { seq: 2, ts: 2, kind: "log", message: "b" });
  store.set("notif:00000003", { seq: 3, ts: 3, kind: "alert", message: "c" });
  const engine = new Engine(cfg, store, { now: () => 1000 });
  engine.init();
  const seqs = (ns: { seq?: number }[]) => ns.map((n) => n.seq);
  assert.deepEqual(seqs(engine.listNotifications(Infinity, 0)), [1, 2, 3]);
  assert.deepEqual(seqs(engine.listNotifications(NaN, NaN)), [1, 2, 3]);
  assert.deepEqual(seqs(engine.listNotifications(1.9, 0)), [1]);
  assert.deepEqual(seqs(engine.listNotifications(10, Infinity)), [1, 2, 3]);
  assert.deepEqual(seqs(engine.listNotifications(10, 1.9)), [2, 3]);
  assert.deepEqual(seqs(engine.listNotifications(10, -5)), [1, 2, 3]);
  assert.deepEqual(seqs(engine.listNotifications(10, 0, "alert")), [1, 3]);
  assert.deepEqual(seqs(engine.listNotifications(10, Infinity, "alert")), [1, 3]);
  assert.deepEqual(seqs(engine.notificationsAfter(1.9, 10)), [2, 3]);
  assert.deepEqual(seqs(engine.notificationsAfter(NaN, Infinity)), [1, 2, 3]);
  assert.deepEqual(seqs(engine.notificationsAfter(Infinity, 10)), [1, 2, 3]);
  assert.deepEqual(seqs(engine.notificationsAfter(0, -3)), [1, 2, 3]);
  for (const arr of [
    engine.listNotifications(Infinity, Infinity),
    engine.notificationsAfter(Infinity, Infinity),
  ]) {
    assert.ok(Array.isArray(arr) && Number.isFinite(arr.length));
  }
});

// ---------- 4. effects hardening ----------

test("fxSeenDecode skips malformed percent-escaped v2 tokens", () => {
  const raw = { v: 2, g: ["actor.inst.inc"], e: "0.1,~%E0%A4%A,0.2,~ok" };
  const set = fxSeenDecode(raw);
  assert.ok(set.has("sfx1.actor.inst.inc.1"));
  assert.ok(set.has("sfx1.actor.inst.inc.2"));
  assert.ok(set.has("ok"));
  assert.equal(set.size, 3);
});

function mapStore(initial?: unknown): FxStore & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  if (initial !== undefined) map.set("fxintent:main", initial);
  return {
    map,
    get: (k) => map.get(k),
    set: (k, v) => map.set(k, v),
  };
}

test("DurableFx.load normalizes malformed/partial stored rows without crashing", async () => {
  const sent: unknown[] = [];
  const transport = {
    send: async (_q: string, body: unknown) => {
      sent.push(body);
    },
    sendBatch: async (_q: string, bodies: unknown[]) => {
      sent.push(...bodies);
    },
  };
  for (const bad of [
    "not-an-object",
    42,
    null,
    { pending: "nope", done: {}, nextSeq: NaN, inc: 123 },
    { pending: [null, { fx: 1 }, { fx: "f1", seq: NaN, queue: "q" }], done: [null, {}] },
  ]) {
    const store = mapStore(bad);
    const fx = new DurableFx({ store, actor: "A", instance: "i", transport });
    assert.equal(fx.pendingCount(), 0);
    await fx.send("q", { ok: true });
    const row = store.map.get("fxintent:main") as Record<string, unknown>;
    assert.equal(row.v, 1);
    assert.equal(typeof row.inc, "string");
    assert.ok((row.inc as string).length > 0);
    assert.equal(Number.isFinite(row.nextSeq), true);
    assert.ok(Array.isArray(row.pending) && row.pending.length === 0);
    assert.ok(Array.isArray(row.done) && row.done.length === 1);
  }
  // Valid partial row keeps its entries/incarnation; missing done defaults to [].
  const partial = mapStore({
    inc: "deadbeef",
    nextSeq: 5,
    pending: [{ fx: "sfx1.A.i.deadbeef.4", seq: 4, queue: "q", body: { x: 1 } }],
  });
  const fx2 = new DurableFx({ store: partial, actor: "A", instance: "i", transport });
  assert.equal(fx2.pendingCount(), 1);
  const id = await fx2.send("q", { y: 2 });
  assert.equal(id, "sfx1.A.i.deadbeef.5");
});

test("DurableFx.sendBatch dedupes duplicate keys/pending entries and finish done entries", async () => {
  const sent: unknown[] = [];
  const transport = {
    send: async (_q: string, body: unknown) => {
      sent.push(body);
    },
    sendBatch: async (_q: string, bodies: unknown[]) => {
      sent.push(...bodies);
    },
  };
  const store = mapStore();
  const fx = new DurableFx({ store, actor: "A", instance: "i", transport });
  const ids = await fx.sendBatch("jobs", [{ n: 1 }, { n: 2 }, { n: 3 }], { keys: ["k1", "k1", "k2"] });
  assert.equal(ids[0], ids[1], "duplicate logical key maps to same fx");
  assert.notEqual(ids[0], ids[2]);
  assert.equal(sent.length, 2, "duplicate pending entry sent only once");
  const row = store.map.get("fxintent:main") as { done: { fx: string }[]; pending: unknown[] };
  assert.equal(row.done.length, 2, "no duplicate done entries");
  assert.equal(row.pending.length, 0);

  // Repeated pending key from a crashed prior batch.
  let fail = true;
  const pendingStore = mapStore();
  const transport2 = {
    send: async () => {},
    sendBatch: async (_q: string, bodies: unknown[]) => {
      if (fail) {
        fail = false;
        throw new Error("crash after batch");
      }
      sent.push(...bodies);
    },
  };
  const fx1 = new DurableFx({ store: pendingStore, actor: "A", instance: "i", transport: transport2 });
  await assert.rejects(() => fx1.sendBatch("jobs", [{ p: 1 }], { keys: ["p1"] }), /crash after batch/);
  const before = sent.length;
  const fx2 = new DurableFx({ store: pendingStore, actor: "A", instance: "i", transport: transport2 });
  const ids2 = await fx2.sendBatch("jobs", [{ p: 1 }, { p: 2 }], { keys: ["p1", "p1"] });
  assert.equal(ids2[0], ids2[1]);
  assert.equal(sent.length - before, 1, "repeated pending key sent once");
  const row2 = pendingStore.map.get("fxintent:main") as { done: { fx: string }[]; pending: unknown[] };
  assert.equal(row2.done.length, 1);
  assert.equal(row2.pending.length, 0);
});

// ---------- 5 & 8. do-base / do-fx dynamic runtime tests ----------

async function loadRuntimeWithStub(): Promise<{ dir: string; mod: any; doFx: any }> {
  const dir = mkdtempSync(join(tmpdir(), "still-hardening-"));
  const stub = join(dir, "stub.mjs");
  writeFileSync(stub, "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n");
  const stubUrl = JSON.stringify(new URL(`file://${stub}`).href);
  const runtimeDir = join(process.cwd(), "dist/src/runtime");
  for (const f of readdirSync(runtimeDir)) {
    if (!f.endsWith(".js")) continue;
    const code = readFileSync(join(runtimeDir, f), "utf8").replace(/from\s+"cloudflare:workers"/g, `from ${stubUrl}`);
    writeFileSync(join(dir, f), code);
  }
  const mod = await import(new URL(`file://${join(dir, "do-base.js")}`).href);
  const doFx = await import(new URL(`file://${join(dir, "do-fx.js")}`).href);
  return { dir, mod, doFx };
}

function fakeCtx(storageMap: Map<string, unknown>) {
  const kv = {
    get: (k: string) => storageMap.get(k),
    put: (k: string, v: unknown) => storageMap.set(k, v),
    delete: (k: string) => storageMap.delete(k),
  };
  return {
    storage: {
      kv,
      setAlarm: async () => {},
      getAlarm: async () => null,
      deleteAlarm: async () => {},
    },
  };
}

test("do-fx: v2 fxSeen loader ignores malformed ~% escape", async () => {
  const { dir, doFx } = await loadRuntimeWithStub();
  try {
    const fakeThis = {
      blobStore: { get: () => ({ v: 2, g: ["g"], e: "~%E0%A4%A,0.1" }) },
      fxSeenCacheV2: null,
      fxSeenEnc: null,
    };
    const set = doFx.StillActorFx.prototype.fxSeenSet.call(fakeThis) as Set<string>;
    assert.ok(set.has("sfx1.g.1"));
    assert.equal(set.size, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AreaWatch: validates pings, caps members, uses bounded fetch body and notification retention", async () => {
  const { dir, mod } = await loadRuntimeWithStub();
  try {
    const map = new Map<string, unknown>();
    class AW extends mod.AreaWatch {
      static __areaConfig = { actor: "A", event: "ping", timeoutMs: 1000, quorum: 2 };
    }
    const w: any = new (AW as any)(fakeCtx(map), {});
    assert.equal(((await w.handleAreaPing("alpha")) as any).ok, true);
    for (const bad of ["", "__proto__", "constructor", "prototype", "x".repeat(257)]) {
      const r = (await w.handleAreaPing(bad)) as any;
      assert.equal(r.ok, false, `reject ${bad.slice(0, 12)}`);
      assert.equal(typeof r.error, "string");
    }
    const nonString = (await w.handleAreaPing(123 as unknown as string)) as any;
    assert.equal(nonString.ok, false);
    assert.equal(Object.keys(w.members).length, 1);

    const bigRes = await w.fetch(new Request("https://x/ping", { method: "POST", body: "x".repeat(1025) }));
    assert.equal(bigRes.status, 413);
    const badRes = await w.fetch(new Request("https://x/ping", { method: "POST", body: "__proto__" }));
    assert.equal(badRes.status, 400);
    const emptyRes = await w.fetch(new Request("https://x/ping", { method: "POST", body: "" }));
    assert.equal(emptyRes.status, 200);
    assert.ok(Object.prototype.hasOwnProperty.call(w.members, "default"));

    // Distinct member cap.
    const capMap = new Map<string, unknown>();
    const capMembers: Record<string, number> = {};
    for (let i = 0; i < 10_000; i++) capMembers[`m${i}`] = 1;
    capMap.set("members", capMembers);
    const w2: any = new (AW as any)(fakeCtx(capMap), {});
    const over = (await w2.handleAreaPing("overflow")) as any;
    assert.equal(over.ok, false);
    assert.match(over.error, /limit/i);
    const existing = (await w2.handleAreaPing("m0")) as any;
    assert.equal(existing.ok, true, "existing member updates allowed at cap");

    // Notification retention capped to last 1000 before persisting.
    const notifMap = new Map<string, unknown>();
    const many = Array.from({ length: 1000 }, (_, i) => ({ i }));
    notifMap.set("members", { silent: Date.now() - 2000 });
    notifMap.set("notifications", many);
    class AW1 extends mod.AreaWatch {
      static __areaConfig = { actor: "A", event: "ping", timeoutMs: 1000, quorum: 1 };
    }
    const w3: any = new (AW1 as any)(fakeCtx(notifMap), {});
    await w3.alarm();
    const persisted = notifMap.get("notifications") as unknown[];
    assert.equal(persisted.length, 1000);
    assert.equal((persisted[persisted.length - 1] as { kind?: string }).kind, "area-outage");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AggregateWatch: validates delta inputs and avoids prototype pollution", async () => {
  const { dir, mod } = await loadRuntimeWithStub();
  try {
    const map = new Map<string, unknown>();
    class Agg extends mod.AggregateWatch {
      static __aggregateConfig = { actor: "A", fields: [{ field: "tempC", idleMs: 5000 }] };
    }
    const w: any = new (Agg as any)(fakeCtx(map), {});
    assert.deepEqual(await w.applyAggDelta("m1", "tempC", 1, 20), { ok: true, applied: true });
    assert.deepEqual(await w.applyAggDelta("m1", "tempC", 1, 99), { ok: true, applied: false });

    for (const [id, field, seq, value] of [
      ["__proto__", "tempC", 2, 1],
      ["constructor", "tempC", 2, 1],
      ["prototype", "tempC", 2, 1],
      ["", "tempC", 2, 1],
      ["x".repeat(257), "tempC", 2, 1],
      ["m2", "nope", 1, 1],
      ["m2", "__proto__", 1, 1],
      ["m2", "tempC", NaN, 1],
      ["m2", "tempC", Infinity, 1],
      ["m2", "tempC", -1, 1],
      ["m2", "tempC", 1, NaN],
      ["m2", "tempC", 1, Infinity],
    ] as [string, string, number, number][]) {
      const r = (await w.applyAggDelta(id, field, seq, value)) as any;
      assert.equal(r.ok, false, `reject ${id.slice(0, 10)}/${field}/${seq}/${value}`);
      assert.equal(typeof r.error, "string");
    }
    assert.equal(({} as Record<string, unknown>)["polluted"], undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "tempC"), false);
    const state = (await w.getAggregate()) as any;
    assert.equal(state.fields.tempC.count, 1);
    assert.equal(state.fields.tempC.sum, 20);
    // seq 0 accepted for a fresh member.
    assert.deepEqual(await w.applyAggDelta("m2", "tempC", 0, 10), { ok: true, applied: true });
    const state2 = (await w.getAggregate()) as any;
    assert.equal(state2.fields.tempC.count, 2);
    assert.equal(state2.fields.tempC.sum, 30);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 6. blobstore corrupt JSON ----------

test("BlobKvStore: corrupt/non-object blob JSON acts as empty non-authoritative blob", () => {
  for (const corrupt of ["{bad", "null", "[]", "42"]) {
    const kv = new FakeKv();
    kv.map.set("blob:main", corrupt);
    kv.map.set("state:legacy", 7);
    const store = new BlobKvStore(kv);
    assert.equal(store.get("state:legacy"), 7, `legacy readable with blob=${corrupt}`);
    assert.deepEqual(store.list("state:"), [["state:legacy", 7]]);
    store.set("state:a", 1);
    assert.equal(store.get("state:a"), 1);
    store.flush();
    const persisted = JSON.parse(kv.map.get("blob:main") as string);
    assert.equal(persisted["state:a"], 1);
    assert.equal(persisted["state:legacy"], 7);
    assert.equal(persisted["__v"], 1);
    assert.equal(kv.map.has("state:legacy"), false);
  }
});

// ---------- 7. aggregate core hardening ----------

test("aggregate core: invalid seq/value/member ids are ignored; non-finite values excluded from compute", () => {
  const members: Record<string, { seq: number; value: number | null; appliedAt: number }> = {};
  assert.equal(applyAggDelta(members, "r1", NaN, 1, 100), false);
  assert.equal(applyAggDelta(members, "r1", Infinity, 1, 100), false);
  assert.equal(applyAggDelta(members, "r1", -1, 1, 100), false);
  assert.equal(applyAggDelta(members, "r1", 1, NaN, 100), false);
  assert.equal(applyAggDelta(members, "r1", 1, Infinity, 100), false);
  assert.equal(applyAggDelta(members, "__proto__", 1, 5, 100), false);
  assert.equal(applyAggRemove(members, "__proto__", 1, 100), false);
  assert.equal(applyAggRemove(members, "r1", NaN, 100), false);
  assert.equal(applyAggRemove(members, "r1", -1, 100), false);
  assert.deepEqual(members, {});
  assert.equal(({} as Record<string, unknown>)["seq"], undefined);
  assert.equal(applyAggDelta(members, "r1", 0, 10, 100), true, "seq 0 allowed for new member");
  assert.equal(applyAggDelta(members, "r2", 1, 20, 100), true);
  members["r3"] = { seq: 1, value: NaN, appliedAt: 100 };
  members["r4"] = { seq: 1, value: Infinity, appliedAt: 100 };
  members["r5"] = { seq: 1, value: -Infinity, appliedAt: 100 };
  const res = computeAggField(members);
  assert.equal(res.sum, 30);
  assert.equal(res.count, 2);
  assert.equal(res.mean, 15);
  assert.equal(res.max, 20);
  assert.equal(res.min, 10);
});

// ---------- 9. stream hardening ----------

test("collectStreamText rejects invalid maxBytes before reading and releases reader on error", async () => {
  let readerRequested = 0;
  const unread = {
    getReader() {
      readerRequested++;
      throw new Error("should not read");
    },
  } as unknown as ReadableStream<Uint8Array>;
  for (const bad of [NaN, Infinity, -Infinity, -1, undefined as unknown as number]) {
    await assert.rejects(collectStreamText(unread, bad), RangeError);
  }
  assert.equal(readerRequested, 0, "invalid maxBytes rejected before getReader");
  const validStream = streamOf(["ok"]);
  await assert.rejects(collectStreamText(validStream, -1), RangeError);
  assert.equal(validStream.locked, false);
  const over = streamOf(["a".repeat(100)]);
  await assert.rejects(collectStreamText(over, 10), RangeError);
  assert.equal(over.locked, false, "reader released after error");
});

test("linesFromStream releases and cancels reader on early break", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("one\ntwo\nthree\n"));
    },
    cancel() {
      cancelled = true;
    },
  });
  const lines: string[] = [];
  for await (const line of linesFromStream(stream)) {
    lines.push(line);
    break;
  }
  assert.deepEqual(lines, ["one"]);
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
});

// ---------- 10. bindings hardening ----------

test("bindings: required treats null as missing; vectorize query sanitizes topK", async () => {
  const calls: Record<string, unknown>[] = [];
  const vec = {
    async upsert() {},
    async query(_vector: number[], opts?: Record<string, unknown>) {
      calls.push(opts ?? {});
      return { matches: [] };
    },
    async getByIds() {
      return [];
    },
    async deleteByIds() {},
  };
  const b = new StillBindings({ VEC: vec, NULLABLE: null });
  assert.throws(() => b.required("NULLABLE"), /binding 'NULLABLE' is not configured/);
  assert.throws(() => b.required("MISSING"), /binding 'MISSING' is not configured/);
  assert.equal(b.required("VEC"), vec);

  const idx = b.vectorize("VEC");
  await idx.query([0.1]); // default 5
  await idx.query([0.1], { topK: NaN });
  await idx.query([0.1], { topK: Infinity });
  await idx.query([0.1], { topK: 0 });
  await idx.query([0.1], { topK: -3 });
  await idx.query([0.1], { topK: 2.9 });
  await idx.query([0.1], { topK: 500 });
  await idx.query([0.1], { topK: 500, returnMetadataAll: true });
  await idx.query([0.1], { topK: -5, returnMetadataAll: true });
  assert.deepEqual(
    calls.map((c) => c.topK),
    [5, 5, 5, 1, 1, 2, 500, 50, 1],
  );
  assert.equal(calls[7]["returnMetadata"], "all");
});
