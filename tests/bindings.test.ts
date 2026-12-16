import assert from "node:assert/strict";
import { test } from "node:test";

import {
  StillBindings,
  type AnalyticsBinding,
  type D1Binding,
  type D1Prepared,
  type KvBinding,
  type QueueBinding,
  type R2Binding,
  type R2ObjectLike,
} from "../src/runtime/bindings.js";

// ---------------------------------------------------------------------------
// Recording fakes
// ---------------------------------------------------------------------------

interface KvPutCall {
  key: string;
  value: unknown;
  opts: { expirationTtl?: number } | undefined;
}

class FakeKv implements KvBinding {
  readonly store = new Map<string, unknown>();
  readonly putCalls: KvPutCall[] = [];
  readonly getCalls: string[] = [];
  readonly deleteCalls: string[] = [];
  readonly listCalls: ({ prefix?: string; limit?: number } | undefined)[] = [];

  async get(key: string): Promise<unknown> {
    this.getCalls.push(key);
    // Like Workers KV, a miss is reported as `null`.
    return this.store.has(key) ? this.store.get(key) : null;
  }

  async put(
    key: string,
    value: unknown,
    opts?: { expirationTtl?: number },
  ): Promise<void> {
    this.putCalls.push({ key, value, opts });
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.deleteCalls.push(key);
    this.store.delete(key);
  }

  async list(
    opts?: { prefix?: string; limit?: number },
  ): Promise<{ keys: { name: string }[] }> {
    this.listCalls.push(opts);
    const prefix = opts?.prefix ?? "";
    let names = [...this.store.keys()].filter((k) => k.startsWith(prefix));
    if (opts?.limit !== undefined) names = names.slice(0, opts.limit);
    return { keys: names.map((name) => ({ name })) };
  }
}

interface R2PutCall {
  key: string;
  value: string | Uint8Array | ArrayBuffer;
}

class FakeR2 implements R2Binding {
  readonly store = new Map<string, string | Uint8Array | ArrayBuffer>();
  readonly putCalls: R2PutCall[] = [];
  readonly getCalls: string[] = [];
  readonly deleteCalls: string[] = [];

  async put(
    key: string,
    value: string | Uint8Array | ArrayBuffer,
  ): Promise<unknown> {
    this.putCalls.push({ key, value });
    this.store.set(key, value);
    return { key };
  }

  async get(key: string): Promise<R2ObjectLike | null> {
    this.getCalls.push(key);
    const value = this.store.get(key);
    if (value === undefined) return null;
    return {
      async text(): Promise<string> {
        if (typeof value === "string") return value;
        if (value instanceof Uint8Array) return new TextDecoder().decode(value);
        return new TextDecoder().decode(value);
      },
    };
  }

  async delete(key: string): Promise<void> {
    this.deleteCalls.push(key);
    this.store.delete(key);
  }
}

interface D1Call {
  kind: "all" | "first" | "run";
  sql: string;
  binds: unknown[];
}

class FakeD1 implements D1Binding {
  readonly prepareCalls: string[] = [];
  readonly bindCalls: { sql: string; values: unknown[] }[] = [];
  readonly calls: D1Call[] = [];
  allResults: unknown[] = [];
  firstResult: unknown = null;
  runResult: unknown = { success: true, changes: 1 };

  prepare(sql: string): D1Prepared {
    this.prepareCalls.push(sql);
    return new FakeD1Prepared(this, sql);
  }
}

class FakeD1Prepared implements D1Prepared {
  private binds: unknown[] = [];

  constructor(
    private readonly db: FakeD1,
    private readonly sql: string,
  ) {}

  bind(...values: unknown[]): D1Prepared {
    this.binds = [...values];
    this.db.bindCalls.push({ sql: this.sql, values: [...values] });
    return this;
  }

  async all(): Promise<{ results: unknown[] }> {
    this.db.calls.push({ kind: "all", sql: this.sql, binds: [...this.binds] });
    return { results: this.db.allResults };
  }

  async first(): Promise<unknown> {
    this.db.calls.push({ kind: "first", sql: this.sql, binds: [...this.binds] });
    return this.db.firstResult;
  }

  async run(): Promise<unknown> {
    this.db.calls.push({ kind: "run", sql: this.sql, binds: [...this.binds] });
    return this.db.runResult;
  }
}

class FakeQueue<T> implements QueueBinding<T> {
  readonly sent: T[] = [];
  readonly batches: { body: T }[][] = [];

  async send(message: T): Promise<void> {
    this.sent.push(message);
  }

  async sendBatch(messages: Iterable<{ body: T }>): Promise<unknown> {
    this.batches.push([...messages].map((m) => ({ body: m.body })));
    return {};
  }
}

type AnalyticsPoint = { indexes?: string[]; blobs?: string[]; doubles?: number[] };

class FakeAnalytics implements AnalyticsBinding {
  readonly points: AnalyticsPoint[] = [];

  writeDataPoint(point: AnalyticsPoint): void {
    this.points.push(point);
  }
}

interface Fixture {
  bindings: StillBindings;
  kv: FakeKv;
  r2: FakeR2;
  db: FakeD1;
  queue: FakeQueue<string>;
  analytics: FakeAnalytics;
  ai: { run: (prompt: string) => Promise<string> };
  svc: { name: string };
}

function makeFixture(): Fixture {
  const kv = new FakeKv();
  const r2 = new FakeR2();
  const db = new FakeD1();
  const queue = new FakeQueue<string>();
  const analytics = new FakeAnalytics();
  const ai = {
    async run(prompt: string): Promise<string> {
      return `ran:${prompt}`;
    },
  };
  const svc = { name: "fake-service" };
  const env: Record<string, unknown> = {
    KV: kv,
    R2: r2,
    DB: db,
    Q: queue,
    ANALYTICS: analytics,
    AI: ai,
    SVC: svc,
  };
  return { bindings: new StillBindings(env), kv, r2, db, queue, analytics, ai, svc };
}

// ---------------------------------------------------------------------------
// required() / ai() / service()
// ---------------------------------------------------------------------------

test("required: returns the configured binding and throws for a missing one", () => {
  const { bindings, kv } = makeFixture();

  assert.equal(bindings.required("KV"), kv);
  assert.throws(() => bindings.required("NOPE"), /binding 'NOPE' is not configured/);
  assert.throws(
    () => bindings.required("NOPE"),
    (err: unknown) => err instanceof Error && err.message === "binding 'NOPE' is not configured",
  );
});

test("accessors throw 'not configured' for missing bindings", () => {
  const bindings = new StillBindings({});

  assert.throws(() => bindings.kv("KV"), /not configured/);
  assert.throws(() => bindings.r2("R2"), /not configured/);
  assert.throws(() => bindings.d1("DB"), /not configured/);
  assert.throws(() => bindings.queue("Q"), /not configured/);
  assert.throws(() => bindings.analytics("ANALYTICS"), /not configured/);
  assert.throws(() => bindings.ai(), /binding 'AI' is not configured/);
  assert.throws(() => bindings.service("SVC"), /binding 'SVC' is not configured/);
});

test("ai() returns env.AI and service() is a passthrough", () => {
  const { bindings, ai, svc } = makeFixture();

  assert.equal(bindings.ai(), ai);
  assert.equal(bindings.service("SVC"), svc);
  assert.equal(bindings.service<{ name: string }>("SVC").name, "fake-service");
});

// ---------------------------------------------------------------------------
// KV
// ---------------------------------------------------------------------------

test("kv put: maps ttlSeconds to expirationTtl only when provided", async () => {
  const { bindings, kv } = makeFixture();
  const store = bindings.kv("KV");

  await store.put("with-ttl", { x: 1 }, 60);
  await store.put("without-ttl", "plain");
  await store.put("zero-ttl", "zero", 0);

  assert.equal(kv.putCalls.length, 3);
  assert.deepEqual(kv.putCalls[0], {
    key: "with-ttl",
    value: { x: 1 },
    opts: { expirationTtl: 60 },
  });
  assert.equal(kv.putCalls[1].key, "without-ttl");
  assert.equal(kv.putCalls[1].value, "plain");
  assert.equal(kv.putCalls[1].opts, undefined);
  assert.deepEqual(kv.putCalls[2].opts, { expirationTtl: 0 });

  assert.deepEqual(kv.store.get("with-ttl"), { x: 1 });
  assert.equal(kv.store.get("without-ttl"), "plain");
});

test("kv get: returns the stored value, undefined on a miss", async () => {
  const { bindings, kv } = makeFixture();
  kv.store.set("user:1", { name: "Ada" });

  const found = await bindings.kv("KV").get<{ name: string }>("user:1");
  assert.deepEqual(found, { name: "Ada" });

  // The fake (like Workers KV) returns null for a miss; the wrapper maps it
  // to undefined.
  const missing = await bindings.kv("KV").get("user:missing");
  assert.equal(missing, undefined);

  assert.deepEqual(kv.getCalls, ["user:1", "user:missing"]);
});

test("kv list: forwards prefix/limit and maps keys to names", async () => {
  const { bindings, kv } = makeFixture();
  kv.store.set("user:1", 1);
  kv.store.set("user:2", 2);
  kv.store.set("post:1", 3);

  const store = bindings.kv("KV");

  assert.deepEqual(await store.list("user:"), ["user:1", "user:2"]);
  assert.deepEqual(kv.listCalls[0], { prefix: "user:" });

  assert.deepEqual(await store.list("user:", 1), ["user:1"]);
  assert.deepEqual(kv.listCalls[1], { prefix: "user:", limit: 1 });

  assert.deepEqual(await store.list(), ["user:1", "user:2", "post:1"]);
  assert.deepEqual(kv.listCalls[2], {});
});

test("kv delete: forwards to the binding", async () => {
  const { bindings, kv } = makeFixture();
  kv.store.set("gone", 1);

  await bindings.kv("KV").delete("gone");

  assert.deepEqual(kv.deleteCalls, ["gone"]);
  assert.equal(kv.store.has("gone"), false);
});

// ---------------------------------------------------------------------------
// R2
// ---------------------------------------------------------------------------

test("r2 putText/getText: round-trips text, null on a miss", async () => {
  const { bindings, r2 } = makeFixture();
  const bucket = bindings.r2("R2");

  await bucket.putText("greeting", "hello");
  assert.deepEqual(r2.putCalls, [{ key: "greeting", value: "hello" }]);

  assert.equal(await bucket.getText("greeting"), "hello");
  assert.equal(await bucket.getText("missing"), null);
  assert.deepEqual(r2.getCalls, ["greeting", "missing"]);
});

test("r2 putBytes forwards the bytes and delete forwards the key", async () => {
  const { bindings, r2 } = makeFixture();
  const bucket = bindings.r2("R2");
  const bytes = new Uint8Array([1, 2, 3]);

  await bucket.putBytes("bin", bytes);
  assert.equal(r2.putCalls.length, 1);
  assert.equal(r2.putCalls[0].key, "bin");
  assert.equal(r2.putCalls[0].value, bytes);

  await bucket.delete("bin");
  assert.deepEqual(r2.deleteCalls, ["bin"]);
  assert.equal(r2.store.has("bin"), false);
});

// ---------------------------------------------------------------------------
// D1
// ---------------------------------------------------------------------------

test("d1 all/first/run: prepares, binds, and returns results", async () => {
  const { bindings, db } = makeFixture();
  db.allResults = [{ id: 1 }, { id: 2 }];
  db.firstResult = { id: 9 };
  db.runResult = { success: true, changes: 3 };
  const d1 = bindings.d1("DB");

  const rows = await d1.all<{ id: number }>(
    "SELECT id FROM t WHERE id > ?",
    5,
  );
  assert.deepEqual(rows, [{ id: 1 }, { id: 2 }]);

  const first = await d1.first<{ id: number }>(
    "SELECT id FROM t WHERE name = ? AND id = ?",
    "ada",
    9,
  );
  assert.deepEqual(first, { id: 9 });

  const runResult = await d1.run("INSERT INTO t VALUES (?, ?)", "ada", 9);
  assert.deepEqual(runResult, { success: true, changes: 3 });

  assert.deepEqual(db.prepareCalls, [
    "SELECT id FROM t WHERE id > ?",
    "SELECT id FROM t WHERE name = ? AND id = ?",
    "INSERT INTO t VALUES (?, ?)",
  ]);
  assert.deepEqual(db.bindCalls, [
    { sql: "SELECT id FROM t WHERE id > ?", values: [5] },
    { sql: "SELECT id FROM t WHERE name = ? AND id = ?", values: ["ada", 9] },
    { sql: "INSERT INTO t VALUES (?, ?)", values: ["ada", 9] },
  ]);
  assert.deepEqual(db.calls, [
    { kind: "all", sql: "SELECT id FROM t WHERE id > ?", binds: [5] },
    { kind: "first", sql: "SELECT id FROM t WHERE name = ? AND id = ?", binds: ["ada", 9] },
    { kind: "run", sql: "INSERT INTO t VALUES (?, ?)", binds: ["ada", 9] },
  ]);
});

test("d1 first: returns null when no row matches, all works without binds", async () => {
  const { bindings, db } = makeFixture();
  db.firstResult = null;
  db.allResults = [{ id: 1 }];
  const d1 = bindings.d1("DB");

  assert.equal(await d1.first("SELECT id FROM t WHERE id = ?", 404), null);
  assert.deepEqual(await d1.all("SELECT id FROM t"), [{ id: 1 }]);
  assert.deepEqual(db.bindCalls[1], { sql: "SELECT id FROM t", values: [] });
});

// ---------------------------------------------------------------------------
// Queues / Analytics
// ---------------------------------------------------------------------------

test("queue send/sendBatch: forwards messages in order", async () => {
  const { bindings, queue } = makeFixture();
  const q = bindings.queue<string>("Q");

  await q.send("one");
  await q.sendBatch(["two", "three"]);

  assert.deepEqual(queue.sent, ["one"]);
  // sendBatch wraps values in {body} MessageSendRequest wrappers (platform shape).
  assert.deepEqual(queue.batches, [[{ body: "two" }, { body: "three" }]]);
});

test("analytics record: writes only the defined point fields", () => {
  const { bindings, analytics } = makeFixture();
  const tracker = bindings.analytics("ANALYTICS");

  tracker.record("click");
  assert.deepEqual(analytics.points[0], { blobs: ["click"] });
  assert.equal("doubles" in analytics.points[0], false);
  assert.equal("indexes" in analytics.points[0], false);

  tracker.record("purchase", 12.5);
  assert.deepEqual(analytics.points[1], { blobs: ["purchase"], doubles: [12.5] });
  assert.equal("indexes" in analytics.points[1], false);

  // A double of 0 is defined and must be included.
  tracker.record("purchase", 0, "checkout");
  assert.deepEqual(analytics.points[2], {
    blobs: ["purchase"],
    doubles: [0],
    indexes: ["checkout"],
  });

  assert.equal(analytics.points.length, 3);
});

// ---------------------------------------------------------------------------
// Cache API helpers
// ---------------------------------------------------------------------------

interface FakeCacheEntry {
  request: Request;
  response: Response;
}

function stubCaches(): {
  matchCalls: Request[];
  putCalls: FakeCacheEntry[];
  stored: Map<string, string>;
  restore: () => void;
} {
  const matchCalls: Request[] = [];
  const putCalls: FakeCacheEntry[] = [];
  const stored = new Map<string, string>();

  const fakeCache = {
    async match(request: Request): Promise<Response | null> {
      matchCalls.push(request);
      const body = stored.get(request.url);
      return body === undefined ? null : new Response(body);
    },
    async put(request: Request, response: Response): Promise<void> {
      putCalls.push({ request, response });
      stored.set(request.url, await response.text());
    },
  };

  const g = globalThis as any; // eslint-disable-line @typescript-eslint/no-explicit-any
  const hadCaches = "caches" in g;
  const originalCaches = g.caches;
  g.caches = { default: fakeCache };

  return {
    matchCalls,
    putCalls,
    stored,
    restore: () => {
      if (hadCaches) g.caches = originalCaches;
      else delete g.caches;
    },
  };
}

test("cacheMatch/cachePut: use caches.default with Request/Response", async () => {
  const { bindings } = makeFixture();
  const stub = stubCaches();
  try {
    const hitKey = "https://example.com/cached";
    stub.stored.set(hitKey, "cached-body");

    assert.equal(await bindings.cacheMatch(hitKey), "cached-body");
    assert.equal(await bindings.cacheMatch("https://example.com/miss"), null);

    assert.equal(stub.matchCalls.length, 2);
    assert.ok(stub.matchCalls[0] instanceof Request);
    assert.equal(stub.matchCalls[0].url, hitKey);
    assert.ok(stub.matchCalls[1] instanceof Request);
    assert.equal(stub.matchCalls[1].url, "https://example.com/miss");

    await bindings.cachePut("https://example.com/page", "<h1>hi</h1>");
    assert.equal(stub.putCalls.length, 1);
    assert.ok(stub.putCalls[0].request instanceof Request);
    assert.equal(stub.putCalls[0].request.url, "https://example.com/page");
    assert.equal(
      stub.putCalls[0].response.headers.get("content-type"),
      "text/plain",
    );
    assert.equal(stub.stored.get("https://example.com/page"), "<h1>hi</h1>");

    await bindings.cachePut("https://example.com/data", '{"a":1}', "application/json");
    assert.equal(
      stub.putCalls[1].response.headers.get("content-type"),
      "application/json",
    );

    // Round-trip through the fake cache.
    assert.equal(await bindings.cacheMatch("https://example.com/page"), "<h1>hi</h1>");
  } finally {
    stub.restore();
  }
});

test("cache helpers: relative keys are normalized to absolute URLs", async () => {
  const { bindings } = makeFixture();
  const stub = stubCaches();
  try {
    await bindings.cachePut("my key/1", "v1");
    assert.equal(stub.putCalls[0].request.url, "https://still.cache/my%20key%2F1");
    // Opaque-scheme strings like "probe:cache" parse as URLs but are not
    // valid Cache API keys — they must be namespaced too (e2e regression).
    await bindings.cachePut("probe:cache", "v2");
    assert.equal(stub.putCalls[1].request.url, "https://still.cache/probe%3Acache");
    assert.equal(await bindings.cacheMatch("my key/1"), "v1");
  } finally {
    stub.restore();
  }
});

test("cache helpers throw a clear error when the Cache API is unavailable", async () => {
  const { bindings } = makeFixture();
  const g = globalThis as any; // eslint-disable-line @typescript-eslint/no-explicit-any
  const hadCaches = "caches" in g;
  const originalCaches = g.caches;
  delete g.caches;
  try {
    await assert.rejects(
      bindings.cacheMatch("https://example.com/x"),
      /Cache API is not available/,
    );
    await assert.rejects(
      bindings.cachePut("https://example.com/x", "body"),
      /Cache API is not available/,
    );
  } finally {
    if (hadCaches) g.caches = originalCaches;
    else delete g.caches;
  }
});

test("vectorize: upsert/query/getByIds/deleteByIds passthrough with defaults", async () => {
  const calls: unknown[] = [];
  const fake = {
    async upsert(v: unknown) { calls.push(["upsert", v]); return { ok: true }; },
    async query(vec: unknown, opts: unknown) {
      calls.push(["query", vec, opts]);
      return { matches: [{ id: "a", score: 0.9 }] };
    },
    async getByIds(ids: string[]) { calls.push(["getByIds", ids]); return [{ id: ids[0] }]; },
    async deleteByIds(ids: string[]) { calls.push(["deleteByIds", ids]); return {}; },
  };
  const b = new StillBindings({ INDEX: fake });
  const idx = b.vectorize("INDEX");
  await idx.upsert([{ id: "a", values: [0.1, 0.2] }]);
  const m = await idx.query([0.1, 0.2]);
  assert.equal(m[0].id, "a");
  assert.deepEqual(calls[1], ["query", [0.1, 0.2], { topK: 5 }]); // platform default
  await idx.query([0.1], { topK: 3, filter: { kind: "doc" }, returnMetadataAll: true });
  assert.deepEqual(calls[2], ["query", [0.1], { topK: 3, filter: { kind: "doc" }, returnMetadata: "all" }]);
  await idx.getByIds(["a"]);
  await idx.deleteByIds(["a"]);
  assert.equal(calls.length, 5);
});

test("vectorize: upsert chunks at 1000, metadata-all clamps topK to 50, namespace/returnValues pass through", async () => {
  const calls: unknown[] = [];
  const fake = {
    async upsert(v: unknown[]) { calls.push(["upsert", v.length]); return {}; },
    async query(vec: unknown, opts: unknown) { calls.push(["query", vec, opts]); return { matches: [] }; },
    async getByIds(ids: string[]) { return []; },
    async deleteByIds(ids: string[]) { return {}; },
  };
  const b = new StillBindings({ INDEX: fake });
  const idx = b.vectorize("INDEX");
  await idx.upsert(Array.from({ length: 2500 }, (_, i) => ({ id: `v${i}`, values: [0.1] })));
  assert.deepEqual(calls.slice(0, 3), [["upsert", 1000], ["upsert", 1000], ["upsert", 500]]);
  await idx.query([0.1], { topK: 500, returnMetadataAll: true, namespace: "ns1", returnValues: true });
  assert.deepEqual(calls[3], ["query", [0.1], { topK: 50, namespace: "ns1", returnValues: true, returnMetadata: "all" }]);
});

test("hyperdrive: connectionString validated", () => {
  const b = new StillBindings({ PG: { connectionString: "postgres://x" }, BAD: {} });
  assert.equal(b.hyperdrive("PG").connectionString, "postgres://x");
  assert.throws(() => b.hyperdrive("BAD"), /no connectionString/);
  assert.throws(() => b.hyperdrive("MISSING"), /not configured/);
});

test("workflow: create/get/status/terminate/restart/sendEvent passthrough", async () => {
  const calls: string[] = [];
  const inst = {
    id: "w1",
    async status() { calls.push("status"); return { status: "complete" }; },
    async terminate() { calls.push("terminate"); },
    async restart() { calls.push("restart"); },
    async sendEvent(e: { type: string; payload?: unknown }) { calls.push(`event:${e.type}`); },
  };
  const fake = {
    async create(o: unknown) { calls.push(`create:${JSON.stringify(o)}`); return { id: (o as { id?: string }).id ?? "auto" }; },
    async createBatch(o: unknown[]) { return o.map((x, i) => ({ id: `b${i}` })); },
    async get(_id: string) { return inst; },
  };
  const b = new StillBindings({ MIGRATE: fake });
  const wf = b.workflow("MIGRATE");
  assert.deepEqual(await wf.create({ job: 1 }, "w1"), { id: "w1" });
  assert.deepEqual(await wf.create({ job: 2 }), { id: "auto" });
  const got = await wf.get("w1");
  assert.deepEqual(await got.status(), { status: "complete" });
  await got.terminate();
  await got.restart();
  await got.sendEvent("go", { x: 1 });
  assert.deepEqual(calls, [
    'create:{"id":"w1","params":{"job":1}}',
    'create:{"params":{"job":2}}',
    "status",
    "terminate",
    "restart",
    "event:go",
  ]);
});

test("secret: returns configured string, throws when missing or empty", () => {
  const b = new StillBindings({ API_KEY: "s3cr3t", EMPTY: "" });
  assert.equal(b.secret("API_KEY"), "s3cr3t");
  assert.throws(() => b.secret("EMPTY"), /secret put/);
  assert.throws(() => b.secret("NOPE"), /secret put/);
});
