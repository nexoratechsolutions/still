import assert from "node:assert/strict";
import { test } from "node:test";

import { toActorConfig } from "../src/compiler.js";
import { BlobKvStore, type KvLike } from "../src/runtime/blobstore.js";
import { Engine } from "../src/runtime/engine.js";
import { createSliceImpl } from "../src/runtime/slice.js";
import { parse } from "../src/parser.js";

class FakeKv implements KvLike {
  map = new Map<string, unknown>();
  puts = 0;
  listCalls = 0;
  putKeys: string[] = [];
  putBytes = 0;
  get(key: string): unknown {
    return this.map.get(key);
  }
  put(key: string, value: unknown): void {
    this.puts++;
    this.putKeys.push(key);
    this.putBytes += JSON.stringify(value)?.length ?? 0;
    this.map.set(key, value);
  }
  delete(key: string): void {
    this.map.delete(key);
  }
  list(opts: { prefix: string; limit?: number; startAfter?: string }): Iterable<[string, unknown]> {
    this.listCalls++;
    let out = [...this.map.entries()]
      .filter(([k]) => k.startsWith(opts.prefix) && (opts.startAfter === undefined || k > opts.startAfter))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (opts.limit !== undefined) out = out.slice(0, opts.limit);
    return out;
  }
}

test("blobstore: state+meta writes coalesce into exactly one row per flush", () => {
  const kv = new FakeKv();
  const store = new BlobKvStore(kv);
  store.set("state:lastSeen", 123);
  store.set("exp:ping", { lastAt: 123 });
  store.set("state:other", "x");
  assert.equal(kv.puts, 0, "nothing written before flush");
  store.flush();
  assert.equal(kv.puts, 1);
  const rawBlob = kv.map.get("blob:main") as unknown;
  assert.equal(typeof rawBlob, "string", "blob row is stored as JSON text");
  assert.deepEqual(JSON.parse(rawBlob as string), {
    "state:lastSeen": 123,
    "exp:ping": { lastAt: 123 },
    "state:other": "x",
    "__v": 1,
  });
  store.flush();
  assert.equal(kv.puts, 1, "empty flush writes nothing");
});

test("blobstore: reads see buffer, blob, then legacy per-key rows; list merges", () => {
  const kv = new FakeKv();
  kv.map.set("state:legacy", 7);
  const store = new BlobKvStore(kv);
  assert.equal(store.get("state:legacy"), 7);
  store.set("state:a", 1);
  assert.equal(store.get("state:a"), 1);
  store.flush();
  store.set("state:a", 2);
  assert.equal(store.get("state:a"), 2, "buffer shadows blob");
  const listed = store.list("state:");
  assert.deepEqual(listed, [
    ["state:a", 2],
    ["state:legacy", 7],
  ]);
  store.delete("state:a");
  assert.equal(store.get("state:a"), undefined);
  store.flush();
  assert.equal(store.get("state:a"), undefined, "tombstone persisted in blob");
});

test("blobstore: meta/alarm keys coalesce into the same single row", () => {
  const kv = new FakeKv();
  const store = new BlobKvStore(kv);
  store.set("meta:initialized", true);
  store.set("alarm:next", 12345);
  store.set("state:x", 1);
  store.flush();
  assert.equal(kv.puts, 1);
  assert.equal(store.get("alarm:next"), 12345);
  assert.equal(store.get("meta:initialized"), true);
});

test("blobstore: authoritative blob skips legacy list scans on later wakes", () => {
  const kv = new FakeKv();
  kv.map.set("state:legacy", 7);
  const first = new BlobKvStore(kv);
  first.set("state:a", 1);
  first.flush(); // migrates legacy into blob, deletes shadow, stamps __v
  assert.equal(kv.map.has("state:legacy"), false, "legacy shadow deleted at migration");
  const second = new BlobKvStore(kv); // simulated cold wake
  kv.listCalls = 0;
  assert.deepEqual(second.list("state:"), [["state:a", 1], ["state:legacy", 7]]);
  assert.equal(kv.listCalls, 0, "authoritative blob: no legacy kv.list");
  assert.equal(second.get("state:missing"), undefined);
  assert.equal(kv.listCalls, 0);
});

test("blobstore: empty/broad prefix list still includes direct (non-blob) keys after migration", () => {
  const kv = new FakeKv();
  const store = new BlobKvStore(kv);
  store.set("state:a", 1);
  store.set("meta:m", 2);
  store.set("notif:00000001", { seq: 1 });
  store.flush(); // authoritative blob + direct notif row
  const cold = new BlobKvStore(kv); // simulated cold wake
  assert.deepEqual(cold.list("").map(([k]) => k), ["meta:m", "notif:00000001", "state:a"]);
  cold.set("slice:email:x", { index: 0 });
  assert.deepEqual(cold.list("s").map(([k]) => k), ["slice:email:x", "state:a"]);
  kv.listCalls = 0;
  assert.deepEqual(cold.list("state:"), [["state:a", 1]]);
  assert.equal(kv.listCalls, 0, "fully covered blob prefix still skips kv.list");
});

test("blobstore: legacy per-day budget keys are dropped on load; budget:counters survives", () => {
  const kv = new FakeKv();
  kv.map.set("blob:main", new Map<string, unknown>([
    ["__v", 1],
    ["budget:2020-01-01:requests", 42],
    ["budget:counters", [19676, 5, 6, 0]],
    ["state:x", 1],
  ]));
  const store = new BlobKvStore(kv);
  assert.equal(store.get("budget:2020-01-01:requests"), undefined);
  assert.deepEqual(store.get("budget:counters"), [19676, 5, 6, 0]);
  assert.equal(store.get("state:x"), 1);
  store.set("state:y", 2);
  store.flush();
  const blob = JSON.parse(kv.map.get("blob:main") as string);
  assert.equal("budget:2020-01-01:requests" in blob, false, "legacy budget key dropped from rewritten blob");
  assert.deepEqual(blob["budget:counters"], [19676, 5, 6, 0]);
  assert.equal(blob["state:y"], 2);
});

test("slice over blobstore: payload written once, checkpoints are cursor-only bytes", () => {
  const kv = new FakeKv();
  const store = new BlobKvStore(kv);
  const cfg = toActorConfig(parse(`actor Bulk { on email(e) -> slice 100 run processLine; }`).actors[0]);
  let now = Date.UTC(2026, 0, 1);
  const seen: string[] = [];
  const engine = new Engine(cfg, store, { sliceImplFactory: createSliceImpl, now: () => now, customAction: (_n, item) => { seen.push(item); } });
  engine.init();
  store.flush();
  kv.puts = 0; kv.putKeys = []; kv.putBytes = 0;
  const payload = Array.from({ length: 2000 }, (_, i) => `line-${i}`).join("\n");
  engine.handleEvent("email", payload);
  store.flush();
  let guard = 0;
  while (engine.nextAlarmAt !== null && guard++ < 10000) {
    now = engine.nextAlarmAt;
    engine.alarm();
    store.flush();
  }
  assert.equal(seen.length, 2000);
  assert.equal(kv.putKeys.filter((k) => k.startsWith("slicepayload:")).length, 1, "payload written exactly once");
  assert.ok(kv.putBytes < 60_000, `serialized bytes ${kv.putBytes} should be payload-once + tiny cursors`);
});

test("slice legacy v1 state (embedded payload) still resumes and migrates", () => {
  const kv = new FakeKv();
  const items = Array.from({ length: 20 }, (_, i) => `line${i}`);
  // hash must match engine hashPayload of the joined payload; compute via a probe engine instead:
  const cfg = toActorConfig(parse(`actor Bulk { on email(e) -> slice 100 run processLine; }`).actors[0]);
  const seen: string[] = [];
  const store1 = new BlobKvStore(kv);
  const e1 = new Engine(cfg, store1, { sliceImplFactory: createSliceImpl, now: () => 0, customAction: () => { throw new Error("stop after creation"); } });
  e1.init();
  assert.throws(() => e1.handleEvent("email", items.join("\n")), /stop after creation/);
  // Migrate the stored v1 shape: embed items into the cursor row like old versions did.
  const k = "slice:email:processLine";
  const row = kv.map.get(k) as Record<string, unknown>;
  kv.map.set(k, { ...row, items });
  kv.map.delete("slicepayload:email:processLine");
  const store2 = new BlobKvStore(kv);
  const e2 = new Engine(cfg, store2, { sliceImplFactory: createSliceImpl, now: () => 0, customAction: (_n, item) => { seen.push(item); } });
  e2.init();
  e2.alarm();
  assert.equal(seen.length, 20);
});

test("engine over blobstore: one underlying row per ping", () => {
  const kv = new FakeKv();
  const store = new BlobKvStore(kv);
  const src = `
    actor Home {
      budget cpu 8ms;
      state lastSeen: Time = 0;
      on ping -> state.lastSeen = now();
      expect ping every 1m else alert after 10m;
    }`;
  const cfg = toActorConfig(parse(src).actors[0]);
  let now = Date.UTC(2026, 0, 1);
  const engine = new Engine(cfg, store, { sliceImplFactory: createSliceImpl, now: () => now });
  engine.init();
  store.flush();
  kv.puts = 0;
  engine.handleEvent("ping");
  store.flush();
  assert.equal(kv.puts, 1, `expected 1 blob row, got ${kv.puts}`);
  assert.equal(engine.getState()["lastSeen"], now);
});

test("blobstore: direct (non-blob) prefix list forwards limit without loading the blob", () => {
  const kv = new FakeKv();
  kv.map.set("notif:00000001", { seq: 1 });
  kv.map.set("notif:00000002", { seq: 2 });
  kv.map.set("notif:00000003", { seq: 3 });
  const store = new BlobKvStore(kv);
  kv.listCalls = 0;
  const got = store.list("notif:", { limit: 2 });
  assert.deepEqual(got.map(([k]) => k), ["notif:00000001", "notif:00000002"]);
  assert.equal(kv.listCalls, 1);
  let gets = 0;
  const origGet = kv.get.bind(kv);
  kv.get = (k: string) => {
    gets++;
    return origGet(k);
  };
  store.list("notif:", { limit: 1 });
  assert.equal(gets, 0, "blob row never read for a direct keyspace");
});

test("blobstore: flush stores the blob as JSON text; legacy object/Map blobs stay readable and upgrade on flush", () => {
  const kv = new FakeKv();
  const store = new BlobKvStore(kv);
  store.set("state:a", 1);
  store.set("exp:ping", { createdAt: 5 });
  store.flush();
  const raw = kv.map.get("blob:main");
  assert.equal(typeof raw, "string", "stored row is JSON text (cheap to serialize and clone)");
  assert.deepEqual(JSON.parse(raw as string), { "state:a": 1, "exp:ping": { createdAt: 5 }, __v: 1 });
  assert.ok(kv.putBytes > 30, "byte accounting sees the real serialized row size");
  const cold = new BlobKvStore(kv);
  assert.equal(cold.get("state:a"), 1);
  assert.deepEqual(cold.list("state:"), [["state:a", 1]]);
  // Legacy plain-object blob from the previous format.
  const kv2 = new FakeKv();
  kv2.map.set("blob:main", { __v: 1, "state:x": 9 });
  const legacy = new BlobKvStore(kv2);
  assert.equal(legacy.get("state:x"), 9);
  legacy.set("state:y", 2);
  legacy.flush();
  assert.deepEqual(JSON.parse(kv2.map.get("blob:main") as string), { "state:x": 9, "state:y": 2, __v: 1 });
  // Legacy Map-format blob.
  const kv3 = new FakeKv();
  kv3.map.set("blob:main", new Map<string, unknown>([["__v", 1], ["state:z", 7]]));
  const legacyMap = new BlobKvStore(kv3);
  assert.equal(legacyMap.get("state:z"), 7);
  legacyMap.set("state:w", 1);
  legacyMap.flush();
  assert.equal(typeof kv3.map.get("blob:main"), "string");
});

test("blobstore: engine budget counters persist as one budget:counters row across cold wakes and reset on a new UTC day", () => {
  const kv = new FakeKv();
  const cfg = toActorConfig(
    parse(`actor B { budget cpu 8ms, requests 10/day, writes 10/day; state n: Number = 0; on ping -> state.n = 1; }`).actors[0],
  );
  let now = 1_700_000_000_000;
  const boot = () => {
    const store = new BlobKvStore(kv);
    const engine = new Engine(cfg, store, { now: () => now });
    engine.init();
    store.flush();
    return { store, engine };
  };
  let { store, engine } = boot();
  engine.handleEvent("ping");
  engine.handleEvent("ping");
  engine.flushCounters();
  store.flush();
  const day1 = Math.floor(now / 86_400_000);
  let blob = JSON.parse(kv.map.get("blob:main") as string);
  assert.deepEqual(blob["budget:counters"], [day1, 2, 2, 0]);
  assert.equal(
    Object.keys(blob).filter((k) => k.startsWith("budget:")).length,
    1,
    "all budget state lives in the single budget:counters row",
  );
  // Cold wake on the same UTC day continues the counters.
  ({ store, engine } = boot());
  assert.equal(engine.statsSnapshot().budgets.requests.spent, 2);
  engine.handleEvent("ping");
  engine.flushCounters();
  store.flush();
  assert.deepEqual(JSON.parse(kv.map.get("blob:main") as string)["budget:counters"], [day1, 3, 3, 0]);
  // Next UTC day starts from zero.
  now += 86_400_000;
  ({ store, engine } = boot());
  assert.equal(engine.statsSnapshot().budgets.requests.spent, 0);
  engine.handleEvent("ping");
  engine.flushCounters();
  store.flush();
  blob = JSON.parse(kv.map.get("blob:main") as string);
  assert.deepEqual(blob["budget:counters"], [day1 + 1, 1, 1, 0]);
});
