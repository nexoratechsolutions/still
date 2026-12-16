// Differential tests: specialized generated backend (--specialize) vs the
// full Engine on identical blob persistence format. Random seeded traces
// drive both implementations step-by-step (events + alarm firings) and
// assert identical state, notifications, next-alarm, and underlying
// storage contents after every step (excluding the adapter-managed
// alarm:next key, which the Engine alone does not write).
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import ts from "typescript";

import { compile, specializeQualification, toActorConfig } from "../src/compiler.js";
import { BlobKvStore } from "../src/runtime/blobstore.js";
import { Engine, MemoryStore } from "../src/runtime/engine.js";
import { parse } from "../src/parser.js";
import { createDerivedImpl } from "../src/runtime/derived.js";
import { createAggEngineImpl } from "../src/runtime/aggregate.js";
import { applyParsedImpl, parseDueText } from "../src/runtime/parseDue.js";
import { phiAccrual, phiThresholds } from "../src/runtime/phi.js";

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
  list(opts: { prefix: string; limit?: number; startAfter?: string }): [string, unknown][] {
    let out = [...this.map.entries()]
      .filter(([k]) => k.startsWith(opts.prefix) && (opts.startAfter === undefined || k > opts.startAfter))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, structuredClone(v)] as [string, unknown]);
    if (opts.limit !== undefined) out = out.slice(0, opts.limit);
    return out;
  }
}

function fakeCtx(kv: FakeKv) {
  const state = { platformAt: null as number | null };
  return {
    state,
    ctx: {
      id: { name: "inst" },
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

async function loadSpecialized(src: string, shape = false): Promise<Record<string, any>> {
  const compiled = compile(parse(src), { specialize: true, ...(shape ? { specializeShape: true } : {}) });
  const js = ts.transpileModule(compiled.actorsTs, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dir = mkdtempSync(join(tmpdir(), "still-spec-"));
  const stubPath = join(dir, "workers-stub.mjs");
  writeFileSync(stubPath, "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n");
  const here = new URL(".", import.meta.url);
  const blobUrl = pathToFileURL(new URL("../src/runtime/blobstore.js", here).pathname).href;
  const streamUrl = pathToFileURL(new URL("../src/runtime/stream.js", here).pathname).href;
  const rewritten = js
    .replace(/from\s+"cloudflare:workers"/, `from ${JSON.stringify(pathToFileURL(stubPath).href)}`)
    .replace(/from\s+"[^"]*blobstore\.js"/, `from ${JSON.stringify(blobUrl)}`)
    .replace(/from\s+"[^"]*stream\.js"/, `from ${JSON.stringify(streamUrl)}`);
  const modPath = join(dir, "actors.mjs");
  writeFileSync(modPath, rewritten);
  const mod = await import(pathToFileURL(modPath).href);
  return { mod, dir };
}

function norm(v: unknown): unknown {
  if (v instanceof Map) {
    const o: Record<string, unknown> = {};
    for (const k of [...v.keys()].sort()) o[k] = norm(v.get(k));
    return o;
  }
  if (Array.isArray(v)) return v.map(norm);
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) o[k] = norm((v as Record<string, unknown>)[k]);
    return o;
  }
  return v;
}

function blobSnapshot(kv: FakeKv): unknown {
  const entries = [...kv.map.entries()]
    .filter(([k]) => k !== "alarm:next") // adapter-managed key: Engine alone never writes it
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => {
      if (k === "blob:main") {
        // The blob row is JSON text; legacy rows were plain objects or Maps.
        const raw = typeof v === "string" ? JSON.parse(v) : v;
        if (raw instanceof Map) {
          const copy = new Map(raw);
          copy.delete("alarm:next"); // adapter-managed (inside blob): specialized syncAlarm writes it, bare Engine does not
          return [k, norm(copy)];
        }
        if (raw && typeof raw === "object") {
          const copy = { ...(raw as Record<string, unknown>) };
          delete copy["alarm:next"];
          return [k, norm(copy)];
        }
      }
      return [k, norm(v)];
    });
  return entries;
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

async function differential(src: string, actorName: string, triggers: string[], steps = 250, seed = 7, shape = false) {
  const { mod, dir } = await loadSpecialized(src, shape);
  try {
    const Cls = (mod as Record<string, any>)[actorName];
    assert.ok(Cls, `generated class ${actorName} exported`);
    const cfg = compile(parse(src)).costReport && (await import("../src/compiler.js")).toActorConfig(parse(src).actors[0]);
    const kvE = new FakeKv();
    const kvS = new FakeKv();
    let fakeNow = 1_700_000_000_000;
    let hookCallsE = 0;
    let hookCallsS = 0;
    const eblob = new BlobKvStore(kvE);
    const engine = new Engine(cfg, eblob, {
      now: () => fakeNow,
      phiImpl: { phiAccrual, phiThresholds },
      parseDueImpl: parseDueText,
      parseDueApply: applyParsedImpl,
      derivedImpl: createDerivedImpl(),
      aggImpl: createAggEngineImpl(),
      customAction: () => {
        hookCallsE++;
      },
    });
    engine.init();
    eblob.flush(); // adapter mirrors: init flush in ctor
    const { ctx } = fakeCtx(kvS);
    class Spec extends Cls {
      _now(): number {
        return fakeNow;
      }
      async customAction(_n: string, _p: string): Promise<void> {
        hookCallsS++;
      }
    }
    const spec: any = new (Spec as any)(ctx, {});
    await spec._syncAlarm?.();
    const rnd = mulberry32(seed);
    const specState = async () => {
      const res = await spec.fetch(new Request("https://x/state"));
      return (await res.json()).state;
    };
    const specNotifs = async () => {
      const res = await spec.fetch(new Request("https://x/notifications?limit=1000"));
      return JSON.parse(JSON.stringify((await res.json()).notifications));
    };
    for (let step = 0; step < steps; step++) {
      fakeNow += Math.floor(rnd() * 400_000) + 1000;
      const due = engine.nextAlarmAt;
      if (due !== null && fakeNow >= due) {
        engine.alarm();
        eblob.flush(); // adapter flushes after alarm drain
        await spec.alarm();
      } else {
        const trigger = triggers[Math.floor(rnd() * triggers.length)];
        const rE = engine.handleEvent(trigger, "payload");
        eblob.flush(); // adapter flushes after drainHooks
        const rS: any = await spec.handleStillEvent(trigger, "payload");
        assert.equal(rS.ok, rE.ok, `step ${step} ok (${trigger})`);
        assert.equal(rS.error ?? null, (rE as any).error ?? null, `step ${step} error (${trigger})`);
      }
      assert.deepEqual(await specState(), JSON.parse(JSON.stringify(engine.getState())), `step ${step} state`);
      assert.deepEqual(await specNotifs(), JSON.parse(JSON.stringify(engine.listNotifications(1000))), `step ${step} notifications`);
      assert.equal(spec._recompute?.() ?? spec._nextAlarm?.() ?? null, engine.nextAlarmAt, `step ${step} nextAlarmAt`);
      if (!shape) assert.deepEqual(blobSnapshot(kvS), blobSnapshot(kvE), `step ${step} blob format`);
      assert.equal(hookCallsS, hookCallsE, `step ${step} hook calls`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SENTINEL_LIKE = `
actor Home {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else suspect after 3m alert after 10m escalate [owner, neighbour];
}`;

test("specialize differential: sentinel-like interval actor matches full engine (state/notifications/blob)", async () => {
  await differential(SENTINEL_LIKE, "Home", ["ping"], 300, 11);
});

const ARITH_SRC = `
actor Calc {
  budget cpu 8ms, writes 100000/day, requests 100000/day;
  state price: Number = 10;
  state qty: Number = 2;
  state other: Number = 99;
  state done: Bool = false;
  on ping -> state.other = price * qty + 1; alert "pinged";
  on tick -> state.price = price + 5;
  on tock -> state.qty = qty - 1;
  on finish -> mark done; log "finished"; run audit;
  expect ping every 2m else alert after 5m escalate [owner];
}`;
test("specialize differential: arithmetic setExpr + mark/alert/log/run match full engine", async () => {
  await differential(ARITH_SRC, "Calc", ["ping", "tick", "tock", "finish"], 300, 23);
});

const TIGHT_SRC = `
actor Tight {
  budget cpu 8ms, writes 6/day, requests 8/day;
  state n: Number = 0;
  state ts: Time = 0;
  on ping -> state.n = n + 1;
  on tick -> state.ts = now();
  expect ping every 1m else alert after 10m escalate [owner];
}`;
test("specialize differential: finite budget rejections match full engine", async () => {
  await differential(TIGHT_SRC, "Tight", ["ping", "tick"], 200, 5);
});

test("specialize qualification: each disqualifier is rejected with a reason", () => {
  const cases: [string, string][] = [
    [`actor A { state x: Number = 0; derived y: Number = x + 1; on ping -> state.x = 1; }`, "derived"],
    [`actor A { state x: Number = 0; on ping -> state.x = 1; aggregate g: Number = mean(state.x) over area; }`, "aggregates"],
    [`actor A { state x: Number = 0; area quorum 2; on ping -> state.x = 1; expect ping every 1m else alert after 2m escalate [o]; }`, "area quorum"],
    [`actor A { uses queue JOBS; state x: Number = 0; on ping -> state.x = 1; }`, "bindings"],
    [`actor A { budget neurons 100; state x: Number = 0; on ping -> state.x = 1; }`, "neurons"],
    [`actor A { state paid: Bool = false; state due: Time = 0; on ping -> mark paid; expect paid by due else remind [due-3d, due] until proof(receipt matches amount); }`, "deadline"],
    [`actor A { state t: Time = 0; on ping -> state.t = now(); expect ping every 1m else suspect phi 2.0 alert phi 4.0 escalate [o]; }`, "phi"],
    [`actor A { on bulk(e) -> slice 10 run hook; }`, "slice"],
    [`actor A { state amt: Number = 0; on email(e) -> parse-due; }`, "parse-due"],
    [`actor A { uses queue JOBS; state x: Number = 0; on queue(JOBS) -> state.x = 1; }`, "queue handlers"],
  ];
  for (const [src, frag] of cases) {
    const q = specializeQualification(parse(src));
    assert.equal(q.ok, false, frag);
    assert.ok(q.reasons.some((r) => r.includes(frag)), `${frag}: ${q.reasons.join("; ")}`);
    assert.throws(() => compile(parse(src), { specialize: true }), new RegExp(frag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.equal(specializeQualification(parse(SENTINEL_LIKE)).ok, true);
});

test("specialize: format-switch migration — specialized continues an Engine-written store identically", async () => {
  const src = SENTINEL_LIKE;
  const { mod, dir } = await loadSpecialized(src);
  try {
    const Cls = (mod as Record<string, any>)["Home"];
    const cfg = (await import("../src/compiler.js")).toActorConfig(parse(src).actors[0]);
    let fakeNow = 1_700_000_000_000;
    // Phase 1: full engine writes the store.
    const kvE = new FakeKv();
    const eblob = new BlobKvStore(kvE);
    const engine = new Engine(cfg, eblob, { now: () => fakeNow, phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl() });
    engine.init();
    eblob.flush();
    const script: [number, string][] = [
      [0, "ping"],
      [61_000, "ping"],
      [400_000, "ping"],
    ];
    for (const [dt, trig] of script) {
      fakeNow += dt;
      engine.handleEvent(trig, "");
      eblob.flush();
      if (engine.nextAlarmAt !== null && fakeNow >= engine.nextAlarmAt) engine.alarm();
      eblob.flush();
    }
    // Clone store bytes into a fresh KV for the specialized instance.
    const kvS = new FakeKv();
    for (const [k, v] of kvE.map) kvS.map.set(k, structuredClone(v));
    const { ctx } = fakeCtx(kvS);
    class SpecCls extends Cls {
      _now(): number {
        return fakeNow;
      }
    }
    const spec: any = new (SpecCls as any)(ctx, {});
    // Continue both: engine on original store, spec on cloned store.
    const steps: [number, string][] = [
      [700_000, "ping"],
      [61_000, "ping"],
      [900_000, "ping"],
    ];
    for (const [dt, trig] of steps) {
      fakeNow += dt;
      engine.handleEvent(trig, "");
      eblob.flush();
      if (engine.nextAlarmAt !== null && fakeNow >= engine.nextAlarmAt) engine.alarm();
      eblob.flush();
      await spec.handleStillEvent(trig, "");
      if (spec._recompute() !== null && fakeNow >= spec._recompute()) await spec.alarm();
    }
    assert.deepEqual(blobSnapshot(kvS), blobSnapshot(kvE));
    assert.deepEqual(JSON.parse(JSON.stringify(engine.listNotifications(1000))), JSON.parse(JSON.stringify((await (await spec.fetch(new Request("https://x/notifications?limit=1000"))).json()).notifications)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const ZERO_INTERVAL_SRC = `
actor P {
  budget cpu 8ms, writes 100000/day, requests 100000/day;
  state n: Number = 0;
  on ping -> state.n = n + 1;
  on reset -> state.n = 0;
}`;
test("specialize differential: zero-interval actor (no meta/alarm machinery) matches full engine", async () => {
  await differential(ZERO_INTERVAL_SRC, "P", ["ping", "reset"], 150, 31);
});

const TWO_INTERVAL_SRC = `
actor Multi {
  budget cpu 8ms, writes 100000/day, requests 100000/day;
  state lastSeen: Time = 0;
  state lastTick: Time = 0;
  on ping -> state.lastSeen = now();
  on tick -> state.lastTick = now();
  expect ping every 1m else suspect after 3m alert after 10m escalate [owner];
  expect tick every 2m else alert after 5m escalate [owner];
}`;
test("specialize differential: two-interval actor (generic loop path) matches full engine", async () => {
  await differential(TWO_INTERVAL_SRC, "Multi", ["ping", "tick"], 250, 41);
});

const ARITH_SHAPE_SRC = `
actor Calc {
  budget cpu 8ms, writes 100000/day, requests 100000/day;
  state price: Number = 10;
  state qty: Number = 2;
  state other: Number = 99;
  state done: Bool = false;
  on ping -> state.other = price * qty + 1; alert "pinged";
  on tick -> state.price = price + 5;
  on tock -> state.qty = qty - 1;
  on finish -> mark done; log "finished";
  expect ping every 2m else alert after 5m escalate [owner];
}`;
test("specialize-shape differential: sentinel-like matches full engine behaviorally", async () => {
  await differential(SENTINEL_LIKE, "Home", ["ping"], 300, 11, true);
});
test("specialize-shape differential: arithmetic (no run) matches full engine behaviorally", async () => {
  await differential(ARITH_SHAPE_SRC, "Calc", ["ping", "tick", "tock", "finish"], 300, 23, true);
});
test("specialize-shape differential: zero-interval + tight budgets match behaviorally", async () => {
  await differential(ZERO_INTERVAL_SRC, "P", ["ping", "reset"], 150, 31, true);
  await differential(TIGHT_SRC, "Tight", ["ping", "tick"], 200, 5, true);
});
test("specialize-shape qualification: run actions and 2+ intervals rejected", () => {
  assert.throws(() => compile(parse(ARITH_SRC), { specialize: true, specializeShape: true }), /run actions not supported/);
  assert.throws(() => compile(parse(TWO_INTERVAL_SRC), { specialize: true, specializeShape: true }), /at most one interval/);
  assert.equal(compile(parse(SENTINEL_LIKE), { specialize: true, specializeShape: true }).actorsTs.includes("class Home"), true);
});

// Phase 4 E5: multi-actor differential (shared-helper emission path).
const MULTI_MIN_SRC = `
actor P {
  budget cpu 8ms;
  state n: Number = 0;
  on ping -> state.n = n + 1;
}
actor Q {
  budget cpu 8ms;
  state m: Number = 10;
  on ping -> state.m = m + 2;
}`;
const MULTI_HOME_SRC = `
actor A {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else suspect after 3m alert after 10m escalate [owner];
}
actor B {
  budget cpu 8ms, writes 100000/day, requests 900/day;
  state seenAt: Time = 0;
  on ping -> state.seenAt = now();
  expect ping every 30s else suspect after 1m alert after 2m escalate [team];
}`;

async function differentialMulti(src: string, idx: number, steps = 250, seed = 7, shape = false) {
  const { mod, dir } = await loadSpecialized(src, shape);
  try {
    const actorName = parse(src).actors[idx].name;
    const Cls = (mod as Record<string, any>)[actorName];
    assert.ok(Cls, `generated class ${actorName} exported`);
    const cfg = toActorConfig(parse(src).actors[idx]);
    const kvE = new FakeKv();
    const kvS = new FakeKv();
    let fakeNow = 1_700_000_000_000;
    const eblob = new BlobKvStore(kvE);
    const engine = new Engine(cfg, eblob, {
      now: () => fakeNow,
      phiImpl: { phiAccrual, phiThresholds },
      parseDueImpl: parseDueText,
      parseDueApply: applyParsedImpl,
      derivedImpl: createDerivedImpl(),
      aggImpl: createAggEngineImpl(),
    });
    engine.init();
    eblob.flush();
    const { ctx } = fakeCtx(kvS);
    class Spec extends Cls {
      _now(): number {
        return fakeNow;
      }
    }
    const spec: any = new (Spec as any)(ctx, {});
    await spec._syncAlarm?.();
    const rnd = mulberry32(seed + idx * 1000);
    const specState = async () => {
      const res = await spec.fetch(new Request("https://x/state"));
      return (await res.json()).state;
    };
    const specNotifs = async () => {
      const res = await spec.fetch(new Request("https://x/notifications?limit=1000"));
      return JSON.parse(JSON.stringify((await res.json()).notifications));
    };
    for (let step = 0; step < steps; step++) {
      fakeNow += Math.floor(rnd() * 400_000) + 1000;
      const due = engine.nextAlarmAt;
      if (due !== null && fakeNow >= due) {
        engine.alarm();
        eblob.flush();
        await spec.alarm();
      } else {
        const rE = engine.handleEvent("ping", "payload");
        eblob.flush();
        const rS: any = await spec.handleStillEvent("ping", "payload");
        assert.equal(rS.ok, rE.ok, `${actorName} step ${step} ok`);
        assert.equal(rS.error ?? null, (rE as any).error ?? null, `${actorName} step ${step} error`);
      }
      assert.deepEqual(await specState(), JSON.parse(JSON.stringify(engine.getState())), `${actorName} step ${step} state`);
      assert.deepEqual(await specNotifs(), JSON.parse(JSON.stringify(engine.listNotifications(1000))), `${actorName} step ${step} notifications`);
      assert.equal(spec._recompute?.() ?? spec._nextAlarm?.() ?? null, engine.nextAlarmAt, `${actorName} step ${step} nextAlarmAt`);
      if (!shape) assert.deepEqual(blobSnapshot(kvS), blobSnapshot(kvE), `${actorName} step ${step} blob format`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("E5 multi-actor differential: shape minimal pair matches engines (shared helpers)", async () => {
  await differentialMulti(MULTI_MIN_SRC, 0, 200, 11, true);
  await differentialMulti(MULTI_MIN_SRC, 1, 200, 12, true);
});
test("E5 multi-actor differential: spec minimal pair matches engines incl blob format", async () => {
  await differentialMulti(MULTI_MIN_SRC, 0, 200, 13, false);
  await differentialMulti(MULTI_MIN_SRC, 1, 200, 14, false);
});
test("E5 multi-actor differential: shape interval pair (distinct constants) matches engines", async () => {
  await differentialMulti(MULTI_HOME_SRC, 0, 250, 15, true);
  await differentialMulti(MULTI_HOME_SRC, 1, 250, 16, true);
});
test("E5 multi-actor differential: spec interval pair matches engines incl blob format", async () => {
  await differentialMulti(MULTI_HOME_SRC, 0, 250, 17, false);
  await differentialMulti(MULTI_HOME_SRC, 1, 250, 18, false);
});

// Phase 5 Stage 2: per-shape journal extraction (notif rows + legacy migration).
test("shape journal (P5S2): legacy in-row journal migrates to notif rows idempotently, seq continues", async () => {
  const { mod, dir } = await loadSpecialized(SENTINEL_LIKE, true);
  try {
    const Cls = (mod as Record<string, any>).Home;
    const T = 1_700_000_000_000;
    const e1 = { ts: T, kind: "alert", expectation: "ping", message: "silence: no 'ping' for 600001ms", targets: ["owner", "neighbour"], alertCount: 1, seq: 1 };
    const e2 = { ts: T, kind: "escalate", expectation: "ping", message: "silence: no 'ping' for 600001ms", targets: ["owner", "neighbour"], alertCount: 1, seq: 2 };
    const legacyMain = {
      v: 1, lastSeen: 0, notifSeq: 2, notifications: [e1, e2],
      createdAt: T, lastAt: T, alerted: true, alertCount: 1, lastFiredAt: T, suspectFired: true, alarmNext: 0,
      dayIdx: 0, req: 0, writes: 0,
    };
    const mkInst = async (kv: FakeKv) => {
      const { ctx } = fakeCtx(kv);
      let now = T;
      class Sub extends Cls {
        _now(): number { return now; }
        setNow(v: number) { now = v; }
      }
      const inst: any = new (Sub as any)(ctx, {});
      await inst._syncAlarm?.();
      return inst;
    };
    // Crash-mid-migration seed: row for seq1 already written, main not yet cleared.
    const kv = new FakeKv();
    kv.put("main", legacyMain);
    kv.put("notif:00000001", e1);
    const inst = await mkInst(kv);
    const main = kv.map.get("main") as Record<string, unknown>;
    assert.equal("notifications" in main, false, "hot row no longer carries journal");
    assert.deepEqual(kv.map.get("notif:00000001"), e1);
    assert.deepEqual(kv.map.get("notif:00000002"), e2);
    const notifsRes = await inst.fetch(new Request("https://x/notifications?limit=1000"));
    assert.deepEqual((await notifsRes.json()).notifications, [e1, e2], "fetch returns migrated journal in order");
    // Seq continues from migrated notifSeq: refire alert gets seq 3 (and escalate 4).
    inst.setNow(T + 600001);
    await inst.alarm();
    const after = kv.map.get("notif:00000003") as any;
    assert.equal(after?.kind, "alert");
    assert.equal(after?.seq, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shape journal (P5S2): cap 1000 enforced via rows; hot row stays small", async () => {
  const { mod, dir } = await loadSpecialized(SENTINEL_LIKE, true);
  try {
    const Cls = (mod as Record<string, any>).Home;
    const kv = new FakeKv();
    const { ctx } = fakeCtx(kv);
    let now = 1_700_000_000_000;
    class Sub extends Cls {
      _now(): number { return now; }
    }
    const inst: any = new (Sub as any)(ctx, {});
    await inst._syncAlarm?.();
    // First alarm: alert+escalate (seq 1-2); each refire: 1 notify.
    // 1100 alarms -> seqs 1..1101, window retains last 1000 (102..1101).
    for (let i = 0; i < 1100; i++) {
      now += 600001;
      await inst.alarm();
    }
    const notifKeys = [...kv.map.keys()].filter((k) => k.startsWith("notif:"));
    assert.equal(notifKeys.length, 1000, "journal capped at 1000 rows");
    const main = kv.map.get("main") as Record<string, unknown>;
    assert.ok(JSON.stringify(main).length < 1000, `hot row small (${JSON.stringify(main).length}B)`);
    const res = await inst.fetch(new Request("https://x/notifications?limit=1000"));
    const list = (await res.json()).notifications;
    assert.equal(list.length, 1000);
    assert.equal(list[0].seq, 102, "oldest retained after eviction");
    assert.equal(list[list.length - 1].seq, 1101, "newest retained");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Phase 5 Stage 3 failure injection for the shape journal (rows):
// crash windows mirror canonical Engine semantics exactly.
class FaultKv extends FakeKv {
  failMainPut = false;
  failNotifPut = false;
  override put(k: string, v: unknown): void {
    if (this.failMainPut && k === "main") throw new Error("crash: main put failed");
    if (this.failNotifPut && k.startsWith("notif:")) throw new Error("crash: notif put failed");
    super.put(k, v);
  }
}

test("shape journal (P5S3): crash after notif-row put before main flush -> seq reuse overwrites orphan (Engine-parity window)", async () => {
  const { mod, dir } = await loadSpecialized(SENTINEL_LIKE, true);
  try {
    const Cls = (mod as Record<string, any>).Home;
    const kv = new FaultKv();
    const { ctx } = fakeCtx(kv);
    let now = 1_700_000_000_000;
    class Sub extends Cls {
      _now(): number { return now; }
    }
    const inst: any = new (Sub as any)(ctx, {});
    await inst._syncAlarm?.();
    now += 600001;
    await inst.alarm(); // alert seq1 + escalate seq2, persisted
    assert.deepEqual([...kv.map.keys()].filter((k) => k.startsWith("notif:")).sort(), ["notif:00000001", "notif:00000002"]);
    // Crash on the NEXT main persist: refire notify (seq3 row lands) then main put throws.
    kv.failMainPut = true;
    now += 600001;
    await assert.rejects(() => inst.alarm(), /crash: main put failed/);
    kv.failMainPut = false;
    // Hard kill: discard instance. Disk main still has notifSeq=2; orphan row seq3 exists.
    assert.ok(kv.map.get("notif:00000003"), "orphan row landed before crash");
    const inst2: any = new (Sub as any)(ctx, {});
    await inst2._syncAlarm?.();
    await inst2.alarm(); // same now: refire again, seq reused (3), overwrites orphan
    const res = await inst2.fetch(new Request("https://x/notifications?limit=1000"));
    const list = (await res.json()).notifications;
    assert.deepEqual(list.map((n: any) => n.seq), [1, 2, 3], "journal contiguous after recovery, no duplicates");
    assert.equal(list[2].kind, "alert");
    assert.equal(list[2].ts, now, "seq3 content is the post-recovery notify (orphan overwritten — documented Engine-parity window)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shape journal (P5S3): crash during legacy migration is idempotent on restart", async () => {
  const { mod, dir } = await loadSpecialized(SENTINEL_LIKE, true);
  try {
    const Cls = (mod as Record<string, any>).Home;
    const T = 1_700_000_000_000;
    const e1 = { ts: T, kind: "alert", expectation: "ping", message: "m1", targets: ["owner"], alertCount: 1, seq: 1 };
    const e2 = { ts: T, kind: "alert", expectation: "ping", message: "m2", targets: ["owner"], alertCount: 2, seq: 2 };
    const kv = new FaultKv();
    kv.put("main", {
      v: 1, lastSeen: 0, notifSeq: 2, notifications: [e1, e2],
      createdAt: T, lastAt: T, alerted: true, alertCount: 1, lastFiredAt: T, suspectFired: true, alarmNext: 0,
      dayIdx: 0, req: 0, writes: 0,
    });
    const { ctx } = fakeCtx(kv);
    class Sub extends Cls {
      _now(): number { return T; }
    }
    kv.failMainPut = true; // crash on the migration persist (after row writes)
    assert.throws(() => new (Sub as any)(ctx, {}), /crash: main put failed/);
    kv.failMainPut = false;
    const inst: any = new (Sub as any)(ctx, {}); // restart: migration re-runs idempotently
    await inst._syncAlarm?.();
    const res = await inst.fetch(new Request("https://x/notifications?limit=1000"));
    assert.deepEqual((await res.json()).notifications, [e1, e2], "no duplicates, order preserved after crash+restart");
    assert.equal([...kv.map.keys()].filter((k) => k.startsWith("notif:")).length, 2);
    assert.equal("notifications" in (kv.map.get("main") as object), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shape journal (P5S3): notif-row put failure leaves no phantom notification after restart", async () => {
  const { mod, dir } = await loadSpecialized(SENTINEL_LIKE, true);
  try {
    const Cls = (mod as Record<string, any>).Home;
    const kv = new FaultKv();
    const { ctx } = fakeCtx(kv);
    let now = 1_700_000_000_000;
    class Sub extends Cls {
      _now(): number { return now; }
    }
    const inst: any = new (Sub as any)(ctx, {});
    await inst._syncAlarm?.();
    kv.failNotifPut = true;
    now += 600001;
    await assert.rejects(() => inst.alarm(), /crash: notif put failed/);
    kv.failNotifPut = false;
    const inst2: any = new (Sub as any)(ctx, {}); // restart over same storage
    await inst2._syncAlarm?.();
    const res = await inst2.fetch(new Request("https://x/notifications?limit=1000"));
    assert.deepEqual((await res.json()).notifications, [], "no phantom notification from failed put");
    await inst2.alarm(); // healed: alert fires cleanly from seq 1
    const res2 = await inst2.fetch(new Request("https://x/notifications?limit=1000"));
    const list = (await res2.json()).notifications;
    assert.deepEqual(list.map((n: any) => n.seq), [1, 2]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("specialize: MemoryStore unused sanity (harness self-check)", () => {
  assert.ok(new MemoryStore());
});
