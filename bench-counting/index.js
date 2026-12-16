// Workerd counting-KV rig (Phase 4 E0): performs counted synchronous
// Durable Object kv operations inside workerd at Still-relevant row
// sizes and reports ops, serialized (JSON) bytes, and wall time.
// This measures PLATFORM storage costs (SQLite put/get/list +
// serialization); it does not instrument Still itself. Label rig:
// [LOCAL-WORKERD] when run via scripts/paired-bench.mjs --mode counting.
import { DurableObject } from "cloudflare:workers";

function makeSpecs() {
  const small = {
    v: 1, lastSeen: 1700000000000, notifSeq: 42,
    createdAt: 1700000000000, lastAt: 1700000000000, alerted: false,
    alertCount: 0, lastFiredAt: 0, suspectFired: false, alarmNext: 1700000600000,
    dayIdx: 19683, req: 123, writes: 456,
  };
  const seen = Array.from({ length: 1024 }, (_, i) => `queue:src:consumer:fx:sfx1:inst:${String(i).padStart(10, "0")}`);
  const blob58 = { v: 1, lastSeen: 1700000000000, notifSeq: 42, fxSeen: { scope: "q", ids: seen } };
  const done = Array.from({ length: 1024 }, (_, i) => ({
    k: `slice:${"ab".repeat(24)}:${i}`,
    t: 1700000000000,
    w: 1,
  }));
  const row98 = { pending: [], done };
  const notifRow = (seq) => ({
    ts: 1700000000000, kind: "alert", expectation: "ping",
    message: "silence: no 'ping' for 600001ms", targets: ["owner", "neighbour"],
    alertCount: 1, seq,
  });
  // Phase 4 E3: fxSeen at cap, v1 raw ids vs v2 grouped encoding
  // (encode replica mirrors src/runtime/effects.ts fxSeenEncode).
  const fxIds = Array.from({ length: 1024 }, (_, i) => `sfx1.Home.kitchen.${"ab".repeat(16)}.${100000 + i}`);
  const fxV1 = { ids: fxIds };
  const fxGroups = [];
  const fxGidx = new Map();
  const fxEntries = fxIds.map((id) => {
    const dot = id.lastIndexOf(".");
    const group = id.slice(5, dot);
    let gi = fxGidx.get(group);
    if (gi === undefined) { gi = fxGroups.length; fxGidx.set(group, gi); fxGroups.push(group); }
    return [gi, Number(id.slice(dot + 1))];
  });
  const fxV2 = { v: 2, g: fxGroups, e: fxEntries };
  // Flat variant: one mixed array [gi, seq, gi, seq, ...] (foreign ids
  // would appear as bare strings in their arrival positions).
  const fxFlat = [];
  for (const [gi, seq] of fxEntries) fxFlat.push(gi, seq);
  const fxV2Flat = { v: 2, g: fxGroups, e: fxFlat };
  // Packed-string variant: one string "gi.seq,gi.seq,...".
  const fxV2Str = { v: 2, g: fxGroups, e: fxEntries.map(([gi, seq]) => `${gi}.${seq}`).join(",") };
  // Phase 5 Stage A: journal persistence patterns (shape in-row vs separate rows).
  const journalEntry = (seq) => ({
    ts: 1700000000000, kind: "alert", expectation: "ping",
    message: "silence: no 'ping' for 600001ms", targets: ["owner", "neighbour"],
    alertCount: 1, seq,
  });
  const journalMainBase = {
    v: 1, lastSeen: 1700000000000, notifSeq: 1000,
    createdAt: 1700000000000, lastAt: 1700000000000, alerted: true,
    alertCount: 1, lastFiredAt: 1700000000000, suspectFired: true, alarmNext: 0,
    dayIdx: 19683, req: 10, writes: 20,
  };
  const journalArr = (n) => Array.from({ length: n }, (_, i) => journalEntry(i + 1));
  const journalInrow = (n) => ({ ...journalMainBase, notifications: journalArr(n) });
  return {
    small, blob58, row98, notifRow, fxV1, fxV2, fxV2Flat, fxV2Str,
    journalEntry, journalMainBase, journalArr,
    fxInrow0: journalInrow(0), fxInrow100: journalInrow(100), fxInrow1000: journalInrow(1000),
  };
}

const key8 = (seq) => `notif:${String(seq).padStart(8, "0")}`;

export class Counter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.kv = ctx.storage.kv;
    this.specs = makeSpecs();
  }

  async fetch(request) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== "bench") return new Response("Counter. POST /bench/run?spec=<name>&n=<count>", { status: 404 });
    const spec = url.searchParams.get("spec") ?? "small";
    const n = Math.min(100000, Math.max(1, Number(url.searchParams.get("n") ?? 1000) || 1000));
    const kv = this.kv;
    const ops = { gets: 0, puts: 0, deletes: 0, lists: 0, listRows: 0 };
    const bytes = { putJson: 0, getJson: 0 };
    const jsonLen = (v) => (v === undefined ? 0 : JSON.stringify(v).length);
    const put = (k, v) => { ops.puts++; bytes.putJson += jsonLen(v); kv.put(k, v); };
    const get = (k) => { ops.gets++; const v = kv.get(k); bytes.getJson += jsonLen(v); return v; };
    const specs = this.specs;

    // Seed phase (untimed): list spec needs its 1000 rows present.
    if (spec === "list1000") {
      for (let i = 1; i <= 1000; i++) kv.put(key8(i), specs.notifRow(i));
    }

    const t0 = performance.now();
    if (spec === "small" || spec === "blob58" || spec === "row98" || spec === "fxseen-v1" || spec === "fxseen-v2" || spec === "fxseen-v2flat" || spec === "fxseen-v2str" || spec === "journal-inrow-0" || spec === "journal-inrow-100" || spec === "journal-inrow-1000") {
      const value = spec === "small" ? specs.small
        : spec === "blob58" ? specs.blob58
        : spec === "row98" ? specs.row98
        : spec === "fxseen-v1" ? specs.fxV1
        : spec === "fxseen-v2" ? specs.fxV2
        : spec === "fxseen-v2flat" ? specs.fxV2Flat
        : spec === "fxseen-v2str" ? specs.fxV2Str
        : spec === "journal-inrow-0" ? specs.fxInrow0
        : spec === "journal-inrow-100" ? specs.fxInrow100 : specs.fxInrow1000;
      const key = spec === "small" ? "blob:main" : spec === "blob58" ? "blob:fxseen" : spec === "row98" ? "fxintent:main" : spec.startsWith("journal-") ? "main" : "meta:fxseen-bench";
      for (let i = 0; i < n; i++) {
        put(key, value);
        get(key);
      }
    } else if (spec === "journal-rows") {
      for (let i = 0; i < n; i++) {
        const seq = 1000 + i * 2;
        put(key8(seq), specs.journalEntry(seq));
        put(key8(seq + 1), specs.journalEntry(seq + 1));
        put("main", { ...specs.journalMainBase, notifSeq: seq + 1 });
        get("main");
      }
    } else if (spec === "journal-alarm-inrow") {
      const arr = specs.journalArr(1000);
      let seq = 1000;
      for (let i = 0; i < n; i++) {
        arr.push(specs.journalEntry(++seq), specs.journalEntry(++seq));
        if (arr.length > 1000) arr.splice(0, arr.length - 1000);
        put("main", { ...specs.journalMainBase, notifications: arr, notifSeq: seq });
      }
    } else if (spec === "journal-alarm-rows") {
      let seq = 1000;
      for (let i = 0; i < n; i++) {
        put(key8(++seq), specs.journalEntry(seq));
        put(key8(++seq), specs.journalEntry(seq));
        if (seq - 1000 >= 1) {
          ops.deletes++; kv.delete(key8(seq - 1000));
          ops.deletes++; kv.delete(key8(seq - 999));
        }
        put("main", { ...specs.journalMainBase, notifSeq: seq });
      }
    } else if (spec === "notif") {
      for (let i = 0; i < n; i++) {
        put(key8(1), specs.notifRow(1));
        if (i % 2 === 0) { ops.deletes++; kv.delete(key8(1)); }
      }
    } else if (spec === "list1000") {
      for (let i = 0; i < n; i++) {
        ops.lists++;
        const rows = kv.list({ prefix: "notif:" });
        // workerd list() returns a ListIterator of [key, value] entries;
        // handle Map, array-of-pairs, and iterator forms.
        if (rows instanceof Map) ops.listRows += rows.size;
        else if (Array.isArray(rows)) ops.listRows += rows.length;
        else { for (const _entry of rows) ops.listRows++; }
      }
    } else {
      return new Response(`unknown spec ${spec}`, { status: 400 });
    }
    const ms = performance.now() - t0;
    const totalOps = ops.gets + ops.puts + ops.deletes + ops.lists;
    let listDebug = undefined;
    if (spec === "list1000") {
      const rows = kv.list({ prefix: "notif:" });
      const firstKeys = [];
      if (rows instanceof Map) firstKeys.push(...[...rows.keys()].slice(0, 3));
      else for (const e of rows) { firstKeys.push(Array.isArray(e) ? e[0] : String(e)); if (firstKeys.length >= 3) break; }
      listDebug = {
        ctorName: rows?.constructor?.name ?? typeof rows,
        isMap: rows instanceof Map,
        sampleKeys: firstKeys,
      };
    }
    return Response.json({
      spec, n, ms: +ms.toFixed(3),
      usPerIter: +(ms * 1000 / n).toFixed(3),
      usPerOp: totalOps ? +(ms * 1000 / totalOps).toFixed(3) : 0,
      ops, bytes, listDebug,
      sampleJsonBytes: spec === "small" ? jsonLen(specs.small) : spec === "blob58" ? jsonLen(specs.blob58) : spec === "row98" ? jsonLen(specs.row98) : spec === "fxseen-v1" ? jsonLen(specs.fxV1) : spec === "fxseen-v2" ? jsonLen(specs.fxV2) : spec === "fxseen-v2flat" ? jsonLen(specs.fxV2Flat) : spec === "fxseen-v2str" ? jsonLen(specs.fxV2Str) : spec === "journal-inrow-0" ? jsonLen(specs.fxInrow0) : spec === "journal-inrow-100" ? jsonLen(specs.fxInrow100) : spec.startsWith("journal") ? jsonLen(specs.fxInrow1000) : jsonLen(specs.notifRow(1)),
    });
  }
}

export default {
  async fetch(request, env) {
    const stub = env.COUNTER.getByName("bench");
    return stub.fetch(`https://bench.internal${new URL(request.url).pathname}${new URL(request.url).search}`, request);
  },
};
