// Phase 4 E0 differential gate: hand-written JS twin
// (bench-equivalent-home) vs generated per-shape Still backend for the
// sentinel-Home shape. Seeded traces drive both classes over identical
// fake storage + fake clock, asserting identical results, state,
// budget counters, notification journal, next-alarm, persisted
// alarmNext, and platform alarm after every step. Comparative Phase 4
// benchmarks are only accepted while this gate is green
// (scripts/paired-bench.mjs re-runs it before comparative modes).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import ts from "typescript";

import { compile } from "../src/compiler.js";
import { parse } from "../src/parser.js";

const SENTINEL_LIKE = `
actor Home {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else suspect after 3m alert after 10m escalate [owner, neighbour];
}`;

// Workerd-like sync KV: list() returns a Map (sorted by key).
class FakeKv {
  map = new Map<string, unknown>();
  get(k: string): unknown {
    const v = this.map.get(k);
    return v === undefined ? undefined : structuredClone(v);
  }
  put(k: string, v: unknown): void {
    this.map.set(k, structuredClone(v));
  }
  delete(k: string): void {
    this.map.delete(k);
  }
  list(opts: { prefix: string }): Map<string, unknown> {
    const entries = [...this.map.entries()]
      .filter(([k]) => k.startsWith(opts.prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => [k, structuredClone(v)] as [string, unknown]);
    return new Map(entries);
  }
}

function fakeCtx(kv: FakeKv) {
  const state = { platformAt: null as number | null };
  return {
    state,
    ctx: {
      id: { name: "kitchen" },
      storage: {
        kv,
        setAlarm: async (t: number) => {
          state.platformAt = t;
        },
        getAlarm: async () => state.platformAt,
        deleteAlarm: async () => {
          state.platformAt = null;
        },
      },
    },
  };
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await new Promise((r) => setImmediate(r));
}

async function loadStillShape(srcText = SENTINEL_LIKE): Promise<any> {
  const compiled = compile(parse(srcText), { specialize: true, specializeShape: true });
  const js = ts.transpileModule(compiled.actorsTs, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dir = mkdtempSync(join(tmpdir(), "still-twin-still-"));
  const stubPath = join(dir, "workers-stub.mjs");
  writeFileSync(stubPath, "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n");
  const streamUrl = pathToFileURL(join(process.cwd(), "dist/src/runtime/stream.js")).href;
  const rewritten = js
    .replace(/from\s+"cloudflare:workers"/, `from ${JSON.stringify(pathToFileURL(stubPath).href)}`)
    .replace(/from\s+"[^"]*stream\.js"/, `from ${JSON.stringify(streamUrl)}`);
  writeFileSync(join(dir, "actors.mjs"), rewritten);
  return import(pathToFileURL(join(dir, "actors.mjs")).href);
}

async function loadTwin(relPath = "bench-equivalent-home/index.js"): Promise<any> {
  const src = readFileSync(join(process.cwd(), relPath), "utf8");
  const dir = mkdtempSync(join(tmpdir(), "still-twin-js-"));
  const stubPath = join(dir, "workers-stub.mjs");
  writeFileSync(stubPath, "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n");
  const rewritten = src.replace(/from\s+"cloudflare:workers"/, `from ${JSON.stringify(pathToFileURL(stubPath).href)}`);
  writeFileSync(join(dir, "index.mjs"), rewritten);
  return import(pathToFileURL(join(dir, "index.mjs")).href);
}

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Side {
  inst: any;
  notifs(): Promise<any[]>;
  state: { platformAt: number | null };
  setNow(v: number): void;
}

async function makeSides(env: Record<string, unknown>, startNow: number): Promise<[Side, Side]> {
  const stillMod = await loadStillShape();
  const twinMod = await loadTwin();
  const mk = (Cls: any): Side => {
    const holder = { v: startNow };
    class Sub extends Cls {
      _now(): number {
        return holder.v;
      }
    }
    const kv = new FakeKv();
    const { ctx, state } = fakeCtx(kv);
    const inst = new (Sub as new (c: any, e: any) => any)(ctx, env);
    return {
      inst,
      state,
      setNow: (v: number) => {
        holder.v = v;
      },
      // Read journal through the public route both sides (storage
      // representation is an implementation detail — Phase 5 Stage 2
      // moved the shape journal out of the hot row into notif rows).
      notifs: async () => {
        const res = await inst.fetch(new Request("https://x/notifications?limit=1000"));
        return JSON.parse(JSON.stringify((await res.json()).notifications));
      },
    };
  };
  return [mk(stillMod.Home), mk(twinMod.Home)];
}

async function assertSame(step: number, s: Side, t: Side, label: string) {
  const a = s.inst.m;
  const b = t.inst.m;
  assert.equal(b.lastSeen, a.lastSeen, `step ${step} ${label} lastSeen`);
  assert.equal(b.req, a.req, `step ${step} ${label} req`);
  assert.equal(b.writes, a.writes, `step ${step} ${label} writes`);
  assert.equal(b.dayIdx, a.dayIdx, `step ${step} ${label} dayIdx`);
  assert.equal(b.alarmNext, a.alarmNext, `step ${step} ${label} alarmNext`);
  assert.equal(b.alerted, a.alerted, `step ${step} ${label} alerted`);
  assert.equal(b.alertCount, a.alertCount, `step ${step} ${label} alertCount`);
  assert.equal(b.suspectFired, a.suspectFired, `step ${step} ${label} suspectFired`);
  assert.deepEqual(await t.notifs(), await s.notifs(), `step ${step} ${label} notifications`);
  assert.equal(t.inst._nextAlarm(), s.inst._nextAlarm(), `step ${step} ${label} nextAlarm`);
  assert.equal(t.state.platformAt, s.state.platformAt, `step ${step} ${label} platformAlarm`);
}

test("equivalent-twin differential: 400-step seeded trace identical (ping/alarm/day-roll)", async () => {
  const [still, twin] = await makeSides({}, 1_700_000_000_000);
  await flushAsync();
  await assertSame(0, still, twin, "init");
  const rand = mulberry32(42);
  let now = 1_700_000_000_000;
  for (let step = 1; step <= 400; step++) {
    now += Math.floor(rand() * 400_000);
    still.setNow(now);
    twin.setNow(now);
    if (rand() < 0.3) {
      await still.inst.alarm();
      await twin.inst.alarm();
    } else {
      const rS = await still.inst.handleStillEvent("ping", "");
      const rT = await twin.inst.handleStillEvent("ping", "");
      assert.deepEqual(rT, rS, `step ${step} ping result`);
    }
    await flushAsync();
    await assertSame(step, still, twin, "trace");
  }
});

test("equivalent-twin differential: requests-budget gate + day rollover identical", async () => {
  const [still, twin] = await makeSides({}, 1_700_000_000_000);
  await flushAsync();
  // Warm ping first: establishes dayIdx (first-event day-roll would
  // otherwise wipe a preloaded counter — identical on both sides).
  for (const side of [still, twin]) side.setNow(1_700_000_000_000);
  await still.inst.handleStillEvent("ping", "");
  await twin.inst.handleStillEvent("ping", "");
  await flushAsync();
  // Preload both counters at the cap (identical starting state).
  for (const side of [still, twin]) {
    side.inst.m.req = 1500;
    side.inst._persist();
  }
  for (const side of [still, twin]) side.setNow(1_700_000_100_000);
  const rS = await still.inst.handleStillEvent("ping", "");
  const rT = await twin.inst.handleStillEvent("ping", "");
  assert.deepEqual(rT, rS);
  assert.equal((rS as any).ok, false);
  assert.match((rS as any).error, /requests budget exceeded \(1500\/day\)/);
  await flushAsync();
  await assertSame(1, still, twin, "req-cap");
  // Next UTC day: counters roll over, ping succeeds again on both.
  const nextDay = (Math.floor(1_700_000_100_000 / 86400000) + 1) * 86400000 + 1000;
  for (const side of [still, twin]) side.setNow(nextDay);
  const rS2 = await still.inst.handleStillEvent("ping", "");
  const rT2 = await twin.inst.handleStillEvent("ping", "");
  assert.deepEqual(rT2, rS2);
  assert.equal((rS2 as any).ok, true);
  await flushAsync();
  await assertSame(2, still, twin, "day-roll");
});

test("equivalent-twin differential: writes-budget gate identical", async () => {
  const [still, twin] = await makeSides({}, 1_700_000_000_000);
  await flushAsync();
  for (const side of [still, twin]) {
    side.setNow(1_700_000_200_000);
    await side.inst.handleStillEvent("ping", ""); // warm: establishes dayIdx
    side.inst.m.writes = 100000;
    side.inst._persist();
  }
  const rS = await still.inst.handleStillEvent("ping", "");
  const rT = await twin.inst.handleStillEvent("ping", "");
  assert.deepEqual(rT, rS);
  assert.equal((rS as any).ok, false);
  assert.match((rS as any).error, /writes budget exceeded \(100000\/day\)/);
  await flushAsync();
  await assertSame(1, still, twin, "writes-cap");
});

test("equivalent-twin differential: webhook fire-and-forget identical when URL set", async () => {
  const calls: { url: string; body: string }[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), body: String(init?.body ?? "") });
    return new Response("ok", { status: 200 });
  }) as any;
  try {
    const env = { STILL_WEBHOOK_URL: "https://example.invalid/hook" };
    const [still, twin] = await makeSides(env, 1_700_000_000_000);
    await flushAsync();
    calls.length = 0;
    for (const side of [still, twin]) side.setNow(1_700_000_000_000 + 700_000);
    await still.inst.alarm();
    const stillCalls = calls.splice(0, calls.length);
    await twin.inst.alarm();
    const twinCalls = calls.splice(0, calls.length);
    assert.equal(stillCalls.length, 2, "alert + escalate fired");
    assert.deepEqual(twinCalls, stillCalls, "webhook payloads identical");
    await flushAsync();
    await assertSame(1, still, twin, "webhook-alarm");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("equivalent-twin worker: auth gate (401/200) and routing", async () => {
  const twinMod = await loadTwin();
  const stub = {
    handleStillEvent: async () => ({ ok: true, notifications: [] }),
    fetch: async () => new Response("via-fetch", { status: 200 }),
  };
  const env = { HOME: { getByName: () => stub }, STILL_ACTOR_TOKEN: "secret" };
  const worker = twinMod.default;
  const mkReq = (headers: Record<string, string>) =>
    new Request("https://bench.invalid/home/kitchen/event/ping", { method: "POST", headers });
  assert.equal((await worker.fetch(mkReq({}), env)).status, 401, "no credentials rejected");
  assert.equal((await worker.fetch(mkReq({ authorization: "Bearer wrong" }), env)).status, 401, "wrong bearer rejected");
  assert.equal((await worker.fetch(mkReq({ authorization: "Bearer secret" }), env)).status, 200, "bearer accepted");
  assert.equal((await worker.fetch(mkReq({ "x-still-token": "secret" }), env)).status, 200, "token header accepted");
  assert.equal(
    (await worker.fetch(new Request("https://bench.invalid/nope/kitchen/event/ping", { method: "POST", headers: { authorization: "Bearer secret" } }), env)).status,
    404,
    "unknown actor 404",
  );
  // Open rig (no secret configured): unauthenticated accepted, matching Still.
  const openEnv = { HOME: { getByName: () => stub } };
  assert.equal((await worker.fetch(mkReq({}), openEnv)).status, 200, "unset secret = open");
});

// ---------- Phase 5 P-1: short-interval twin equivalence ----------
const SHORT_SRC = `
actor Home {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1s else alert after 2s escalate [owner];
}`;

async function makeShortSides() {
  const stillMod = await loadStillShape(SHORT_SRC);
  const twinMod = await loadTwin("bench-equivalent-short/index.js");
  const mk = (Cls: any) => {
    const holder = { v: 1_700_000_000_000 };
    class Sub extends Cls {
      _now(): number { return holder.v; }
    }
    const kv = new FakeKv();
    const { ctx, state } = fakeCtx(kv);
    const inst = new (Sub as new (c: any, e: any) => any)(ctx, {});
    return {
      inst, state, kv,
      setNow: (v: number) => { holder.v = v; },
      notifs: async () => {
        const res = await inst.fetch(new Request("https://x/notifications?limit=1000"));
        return JSON.parse(JSON.stringify((await res.json()).notifications));
      },
    };
  };
  return [mk(stillMod.Home), mk(twinMod.Home)] as const;
}

test("equivalent-short differential: 300-step seeded trace identical (2s alert cadence)", async () => {
  const [still, twin] = await makeShortSides();
  await flushAsync();
  const rand = mulberry32(5);
  let now = 1_700_000_000_000;
  for (let step = 0; step < 300; step++) {
    now += Math.floor(rand() * 3000) + 100;
    still.setNow(now);
    twin.setNow(now);
    const dueS = still.inst._nextAlarm();
    if (dueS !== null && now >= dueS) {
      await still.inst.alarm();
      await twin.inst.alarm();
    } else {
      const rS = await still.inst.handleStillEvent("ping", "");
      const rT = await twin.inst.handleStillEvent("ping", "");
      assert.deepEqual(rT, rS, `step ${step} ping result`);
    }
    await flushAsync();
    assert.equal(twin.inst.m.lastSeen, still.inst.m.lastSeen, `step ${step} lastSeen`);
    assert.equal(twin.inst.m.req, still.inst.m.req, `step ${step} req`);
    assert.deepEqual(await twin.notifs(), await still.notifs(), `step ${step} notifications`);
    assert.equal(twin.inst._nextAlarm(), still.inst._nextAlarm(), `step ${step} nextAlarm`);
    assert.equal(twin.state.platformAt, still.state.platformAt, `step ${step} platformAlarm`);
  }
});

test("equivalent-short: exact alert timing (no alert at +1999ms, alert+escalate at +2000ms, refire +2000ms)", async () => {
  const [still, twin] = await makeShortSides();
  await flushAsync();
  const T = 1_700_000_000_000;
  for (const side of [still, twin]) side.setNow(T);
  await still.inst.handleStillEvent("ping", "");
  await twin.inst.handleStillEvent("ping", "");
  for (const side of [still, twin]) side.setNow(T + 1999);
  await still.inst.alarm();
  await twin.inst.alarm();
  assert.deepEqual(await twin.notifs(), [], "no notification before 2000ms silence (twin)");
  assert.deepEqual(await still.notifs(), [], "no notification before 2000ms silence (still)");
  for (const side of [still, twin]) side.setNow(T + 2000);
  await still.inst.alarm();
  await twin.inst.alarm();
  const nS = await still.notifs();
  assert.deepEqual(await twin.notifs(), nS, "identical at alert instant");
  assert.equal(nS.length, 2);
  assert.equal(nS[0].kind, "alert");
  assert.equal(nS[0].ts, T + 2000);
  assert.deepEqual(nS[0].targets, ["owner"]);
  assert.equal(nS[1].kind, "escalate");
  for (const side of [still, twin]) side.setNow(T + 4000);
  await still.inst.alarm();
  await twin.inst.alarm();
  const nS2 = await still.notifs();
  assert.deepEqual(await twin.notifs(), nS2, "identical at refire instant");
  assert.equal(nS2.length, 3);
  assert.equal(nS2[2].alertCount, 2);
});

test("equivalent worker: auth + body-limit routing identical (401/stream-through/200) and DO collect cap 413", async () => {
  // Still side: generated specialized worker (transpiled, stub env).
  const compiled = compile(parse(SENTINEL_LIKE), { specialize: true, specializeShape: true });
  const dir = mkdtempSync(join(tmpdir(), "still-twin-worker-"));
  const stubPath = join(dir, "workers-stub.mjs");
  writeFileSync(stubPath, "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n");
  const streamUrl = pathToFileURL(join(process.cwd(), "dist/src/runtime/stream.js")).href;
  const stubUrl = pathToFileURL(stubPath).href;
  const actorsJs = ts.transpileModule(compiled.actorsTs, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  writeFileSync(join(dir, "actors.mjs"), actorsJs
    .replace(/from\s+"cloudflare:workers"/g, `from ${JSON.stringify(stubUrl)}`)
    .replace(/from\s+"[^"]*stream\.js"/g, `from ${JSON.stringify(streamUrl)}`));
  const workerJs = ts.transpileModule(compiled.workerTs, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  writeFileSync(join(dir, "worker.mjs"), workerJs
    .replace(/from\s+"[^"]*stream\.js"/g, `from ${JSON.stringify(streamUrl)}`)
    .replace(/from\s+"\.\/actors\.js"/g, `from ${JSON.stringify(pathToFileURL(join(dir, "actors.mjs")).href)}`));
  const stillWorker = (await import(pathToFileURL(join(dir, "worker.mjs")).href)).default;
  const twinMod = await loadTwin();
  const twinWorker = twinMod.default;
  const mkEnv = (calls: string[], fetchCalls: string[]) => ({
    HOME: {
      getByName: () => ({
        handleStillEvent: async (_t: string, text: string) => { calls.push(text); return { ok: true, notifications: [] }; },
        fetch: async (url: string) => { fetchCalls.push(String(url)); return new Response("via-fetch", { status: 200 }); },
      }),
    },
    STILL_ACTOR_TOKEN: "secret",
  });
  for (const [label, worker] of [["still", stillWorker], ["twin", twinWorker]] as const) {
    const calls: string[] = [];
    const fetchCalls: string[] = [];
    const env = mkEnv(calls, fetchCalls);
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;
    const url = "https://bench.invalid/home/kitchen/event/ping";
    const noAuth = await worker.fetch(new Request(url, { method: "POST", body: "abc" }), env, ctx);
    assert.equal(noAuth.status, 401, `${label} no-auth 401`);
    // Oversized declared Content-Length routes to DO stream-through on
    // both workers (actual bytes govern the DO-side cap; see below).
    const big = new Request(url, {
      method: "POST",
      headers: { authorization: "Bearer secret", "content-length": "99999999" },
      body: "x",
    } as RequestInit);
    const bigRes = await worker.fetch(big, env, ctx);
    assert.equal(bigRes.status, 200, `${label} oversized CL routes stream-through`);
    assert.equal(fetchCalls.length, 1, `${label} stream-through used stub.fetch`);
    const ok = await worker.fetch(new Request(url, { method: "POST", headers: { authorization: "Bearer secret" }, body: "abc" }), env, ctx);
    assert.equal(ok.status, 200, `${label} authed small body 200`);
    assert.deepEqual(calls, ["abc"], `${label} payload forwarded verbatim`);
  }
  // DO-level actual-bytes cap: >8MiB body rejected 413 on both classes.
  const stillMod = await loadStillShape();
  for (const [label, Cls] of [["still", stillMod.Home], ["twin", twinMod.Home]] as const) {
    const kv = new FakeKv();
    const { ctx } = fakeCtx(kv);
    const inst: any = new Cls(ctx, {});
    const bigBody = "x".repeat(9 * 1024 * 1024);
    const res = await inst.fetch(new Request("https://x/event/ping", { method: "POST", body: bigBody }));
    assert.equal(res.status, 413, `${label} DO collect cap 413 on 9MiB body`);
    const okRes = await inst.fetch(new Request("https://x/event/ping", { method: "POST", body: "small" }));
    assert.equal(okRes.status, 200, `${label} DO small body 200`);
  }
});
