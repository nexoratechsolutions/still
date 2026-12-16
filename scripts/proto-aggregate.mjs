#!/usr/bin/env node
/**
 * Prototype: declarative CROSS-ACTOR aggregates for Still.
 *
 * Question: can Still maintain an aggregate (sum/count/mean/max/min of a
 * numeric field over all instances of an actor) INCREMENTALLY — members push
 * (seq, absolute value) deltas to a singleton aggregator DO, which dedupes by
 * persisted per-member lastSeq — so queries are O(1) local reads instead of
 * the TypeScript fan-out pattern (aggregator RPCs every member per query)?
 *
 * Models (N=50 members, one numeric field each):
 *   baseline       — honest optimized TS: per query, parallel fan-out RPC to
 *                    all N members, aggregate the replies. Writes cost nothing
 *                    extra (the write event lands on the member either way).
 *   stillImmediate — member write flushes (value, seq, pending) in its single
 *                    blob row BEFORE pushing; aggregator applies idempotently
 *                    (seq > lastSeq), persists ONE blob row per applied push,
 *                    acks; member clears pending lazily (piggybacked on the
 *                    next blob flush, so 0 extra member rows; a crash before
 *                    the lazy clear replays the delta and the aggregator
 *                    dedupes it). Query = local read of maintained state.
 *   stillCoalesced — same, but the member debounces pushes: at most one push
 *                    per member per coalesce window (trailing, latest value
 *                    wins — correct because pushes carry ABSOLUTE values,
 *                    not diffs). Trades bounded staleness for fewer pushes.
 *
 * Latency proxies use measured warm costs from a real local workerd rig
 * (wrangler dev --local, workerd 1.20261208.1, SQLite DO storage, /tmp rig,
 * 2026-12-12; constants in WORKERD below, provenance in comments). Local
 * Node timings are reported separately and never mixed into modeled totals.
 *
 * Prints ONLY JSON to stdout. Exit non-zero if any correctness check fails.
 */
const N = 50;
const WRITES_MAIN = 5000;
const T_MS_PER_WRITE = 10; // simulated timeline: 5000 writes over 50 s

// ---- measured workerd constants (warm, local loopback; see PROTO doc) ----
// Rig: `wrangler dev --local` (wrangler 4.173.1, workerd 1.20261208.1),
// SQLite-backed DOs, values via RPC methods; batch-total timing (K ops /
// elapsed) for sub-ms resolution; 100-200 reps per mean. Two runs agreed
// within ~10% on storage writes. Loopback/colocated understates prod RPC.
const WORKERD = {
  rig: "wrangler dev --local workerd 1.20261208.1 (wrangler 4.173.1), SQLite DO storage on local disk, warm DOs, 2026-12-12, batch-total means over 100-200 ops",
  singleMemberReadMs: 0.24, // sequential warm RPC getValue, 200-op batch mean
  aggQueryRpcMs: 0.22, // warm RPC getAgg (in-memory state, no storage read)
  fanoutParallel50MsMean: 7.43, // Promise.all over 50 members, 30 reps mean (median 7)
  fanoutSequential50MsMean: 11.0, // 15 reps mean
  pushPersisted1RowMs: 2.41, // applyDelta + ONE blob-row put: runs 2.52 / 2.29
  pushPersisted3RowsMs: 2.55, // naive 3-put variant: runs 2.69 / 2.41 (rows differ, time ~same)
  pushMemOnlyMs: 0.24, // RPC floor with no persistence (loses state on restart)
  memberWritePersistMs: 2.26, // one storage put on a member: runs 2.26 / 2.18
  pushBurst50PersistedMs: 106, // 50 parallel pushes to ONE aggregator: serialized gate + puts
  pushBurst50MemOnlyMs: 8,
};
WORKERD.pushThroughputPersistedPerSec = Math.round(1000 / WORKERD.pushPersisted1RowMs);
// writes-per-read at which immediate-push modeled latency == fan-out modeled latency:
//   reads*7.43 == pushes*2.41 + reads*0.22, pushes/writes-per-read = writes
WORKERD.crossoverWritesPerReadImmediate =
  (WORKERD.fanoutParallel50MsMean - WORKERD.aggQueryRpcMs) / WORKERD.pushPersisted1RowMs;

// ---------------------------------------------------------------- utilities
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const r6 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? x : Math.round(x * 1e6) / 1e6);
const clone = (v) => structuredClone(v);

/** Simulated persisted row store. put = 1 row written; get = 1 row read. */
class RowStore {
  constructor() { this.map = new Map(); this.rowsWritten = 0; this.rowsRead = 0; }
  put(k, v) { this.map.set(k, clone(v)); this.rowsWritten++; }
  get(k) { this.rowsRead++; const v = this.map.get(k); return v === undefined ? undefined : clone(v); }
}

// ------------------------------------------------------------------- member
/**
 * One member actor instance. Its whole state lives in ONE blob row
 * (Still's BlobKvStore diet): {value, seq, pendingSeq, pendingValue, ackedSeq}.
 * The write path flushes that row (value+seq+pending) BEFORE any push RPC —
 * the flush is the commit point, so a crash can neither lose a pending delta
 * nor reuse a seq the aggregator has already seen. `ackedSeq` in the blob is
 * only refreshed piggybacked on the NEXT write's flush (0 extra rows to
 * clear); a crash in between replays the pending delta and is deduped.
 */
class Member {
  constructor(id, store, contributes) {
    this.id = id; this.store = store; this.contributes = contributes;
    this.state = store.get("blob:main") ?? { value: 0, seq: 0, pendingSeq: 0, pendingValue: null, ackedSeq: 0 };
    this.ackedInMem = this.state.ackedSeq;
    this.flushAt = null; // coalescing schedule (simulated alarm)
  }
  flush() { this.state.ackedSeq = this.ackedInMem; this.store.put("blob:main", this.state); }
  write(v) {
    this.state.value = v; this.state.seq++;
    if (this.contributes) { this.state.pendingSeq = this.state.seq; this.state.pendingValue = v; }
    this.flush(); // 1 row, same as the baseline member write (pending piggybacks)
  }
  hasPending() { return this.contributes && this.state.pendingSeq > this.ackedInMem; }
  /** Push pending delta. Returns aggregator result; ack advances in-memory only. */
  pushTo(agg, counters) {
    const res = agg.applyDelta(this.id, this.state.pendingSeq, this.state.pendingValue);
    counters.pushInvocations++;
    if (res.ack) this.ackedInMem = this.state.pendingSeq;
    return res;
  }
  /** Baseline fan-out read: warm member serves from per-wake cache; count the
   *  blob row read as 1 (post-wake load) — an upper bound, flagged in docs. */
  readForFanout(counters) { counters.memberReadInvocations++; counters.memberBlobReads++; return this.state.value; }
  /** Simulate crash+restart: discard this object, rebuild from the same store. */
  restart() { return new Member(this.id, this.store, this.contributes); }
}

// --------------------------------------------------------------- aggregator
/**
 * Singleton aggregator DO (the AreaWatch analogue). Persisted state is ONE
 * blob row: {sum, count, members:{id:{seq,value}|{seq,removed:true}}}.
 * applyDelta is idempotent: seq <= lastSeq -> ack, no row written.
 * max/min are recomputed from the per-member table on query (local O(N)
 * scan, zero invocations); sum/count/mean are O(1).
 */
class Aggregator {
  constructor(store) {
    this.store = store;
    this.state = store.get("agg:blob") ?? { sum: 0, count: 0, members: {} };
    this.stats = { received: 0, applied: 0, dupIgnored: 0, staleIgnored: 0, removesApplied: 0 };
  }
  persist() { this.store.put("agg:blob", this.state); } // exactly 1 row per applied change
  applyDelta(id, seq, value) {
    this.stats.received++;
    const m = this.state.members[id];
    if (m && seq <= m.seq) {
      if (seq === m.seq && !m.removed && m.value === value) this.stats.dupIgnored++;
      else this.stats.staleIgnored++;
      return { applied: false, ack: true, reason: "dup-or-stale" };
    }
    if (!m || m.removed) this.state.count++;
    this.state.sum += value - (m && !m.removed ? m.value : 0);
    this.state.members[id] = { seq, value };
    this.persist();
    this.stats.applied++;
    return { applied: true, ack: true };
  }
  applyRemove(id, seq) {
    this.stats.received++;
    const m = this.state.members[id];
    if (m && seq <= m.seq) { this.stats.staleIgnored++; return { applied: false, ack: true }; }
    if (m && !m.removed) { this.state.sum -= m.value; this.state.count--; }
    this.state.members[id] = { seq, removed: true };
    this.persist();
    this.stats.removesApplied++;
    return { applied: true, ack: true };
  }
  query() {
    let max = null, min = null;
    for (const m of Object.values(this.state.members)) {
      if (m.removed) continue;
      if (max === null || m.value > max) max = m.value;
      if (min === null || m.value < min) min = m.value;
    }
    const { sum, count } = this.state;
    return { sum, count, mean: count ? sum / count : null, max, min };
  }
  /** Simulate aggregator restart: new object over the same store. */
  restart() { return new Aggregator(this.store); }
}

function referenceAgg(values) {
  if (!values.length) return { sum: 0, count: 0, mean: null, max: null, min: null };
  let sum = 0, max = -Infinity, min = Infinity;
  for (const v of values) { sum += v; if (v > max) max = v; if (v < min) min = v; }
  return { sum, count: values.length, mean: sum / values.length, max, min };
}
const aggEqual = (a, b) => a.sum === b.sum && a.count === b.count && a.max === b.max && a.min === b.min;

// --------------------------------------------------------- workload runner
function runWorkload({ readsPerWrite, writes, mode, windowMs = 0, seed = 20261212 }) {
  const rng = mulberry32(seed);
  const contributes = mode !== "baseline";
  const memberStores = Array.from({ length: N }, () => new RowStore());
  const members = memberStores.map((s, i) => new Member("m" + i, s, contributes));
  const counters = { pushInvocations: 0, memberReadInvocations: 0, memberBlobReads: 0 };
  const aggStore = new RowStore();
  const agg = contributes ? new Aggregator(aggStore) : null;

  // setup: initial values (members exist before the workload window)
  for (let i = 0; i < N; i++) {
    const v = Math.floor(rng() * 1000);
    members[i].write(v);
  }
  if (agg) for (const m of members) m.pushTo(agg, counters); // registration pushes (setup)
  const snap = () => ({
    aggRowsWritten: aggStore.rowsWritten, memberRowsWritten: memberStores.reduce((a, s) => a + s.rowsWritten, 0),
    pushInvocations: counters.pushInvocations, memberReadInvocations: counters.memberReadInvocations,
    memberBlobReads: counters.memberBlobReads,
    aggApplied: agg ? agg.stats.applied : 0, aggDup: agg ? agg.stats.dupIgnored : 0, aggStale: agg ? agg.stats.staleIgnored : 0,
  });
  const before = snap();

  const T = writes * T_MS_PER_WRITE;
  const writeEvents = Array.from({ length: writes }, () => ({ t: rng() * T, m: Math.floor(rng() * N) })).sort((a, b) => a.t - b.t);
  const nReads = Math.round(writes * readsPerWrite);
  const readEvents = Array.from({ length: nReads }, () => ({ t: rng() * T })).sort((a, b) => a.t - b.t);
  let wi = 0, ri = 0;
  let exactQueries = 0, staleQueries = 0, maxLaggingMembers = 0, lagSumAtStaleQueries = 0;
  const flushDue = (t) => {
    if (mode !== "stillCoalesced") return;
    for (const m of members) if (m.flushAt !== null && m.flushAt <= t) { m.flushAt = null; if (m.hasPending()) m.pushTo(agg, counters); }
  };
  while (wi < writeEvents.length || ri < readEvents.length) {
    const takeWrite = ri >= readEvents.length || (wi < writeEvents.length && writeEvents[wi].t <= readEvents[ri].t);
    if (takeWrite) {
      const ev = writeEvents[wi++];
      flushDue(ev.t);
      const m = members[ev.m];
      const step = Math.floor(rng() * 21) - 10;
      m.write(m.state.value + step);
      if (mode === "stillImmediate") m.pushTo(agg, counters);
      else if (mode === "stillCoalesced" && m.flushAt === null) m.flushAt = ev.t + windowMs;
    } else {
      const ev = readEvents[ri++];
      flushDue(ev.t);
      let got, ref;
      if (mode === "baseline") {
        const vals = members.map((m) => m.readForFanout(counters));
        got = referenceAgg(vals); ref = got;
      } else {
        got = agg.query();
        ref = referenceAgg(members.map((m) => m.state.value));
      }
      if (aggEqual(got, ref)) exactQueries++;
      else {
        staleQueries++;
        let lag = 0;
        for (const m of members) {
          const a = agg.state.members[m.id];
          if (!a || a.removed || a.value !== m.state.value) lag++;
        }
        if (lag > maxLaggingMembers) maxLaggingMembers = lag;
        lagSumAtStaleQueries += lag;
      }
    }
  }
  flushDue(Infinity);
  const finalRef = referenceAgg(members.map((m) => m.state.value));
  const finalOk = mode === "baseline" ? true : aggEqual(agg.query(), finalRef);
  const after = snap();

  const mainRowsAgg = after.aggRowsWritten - before.aggRowsWritten;
  const mainRowsMembers = after.memberRowsWritten - before.memberRowsWritten;
  const pushes = after.pushInvocations - before.pushInvocations;
  const memberReads = after.memberReadInvocations - before.memberReadInvocations;
  const readsDone = nReads;
  const modeled =
    mode === "baseline"
      ? { totalExtraMs: r6(readsDone * WORKERD.fanoutParallel50MsMean), queryLatencyMsPerQuery: WORKERD.fanoutParallel50MsMean, writePathAddedMsPerWrite: 0 }
      : {
          totalExtraMs: r6(pushes * WORKERD.pushPersisted1RowMs + readsDone * WORKERD.aggQueryRpcMs),
          queryLatencyMsPerQuery: WORKERD.aggQueryRpcMs,
          writePathAddedMsPerWrite: WORKERD.pushPersisted1RowMs,
        };
  const simSeconds = T / 1000;
  return {
    mode, readsPerWrite, windowMs: mode === "stillCoalesced" ? windowMs : null,
    writes, reads: readsDone, simSeconds,
    memberReadInvocations: memberReads,
    memberInvocationsPerQuery: readsDone ? r6(memberReads / readsDone) : null,
    memberInvocationsPerSimSecond: r6(memberReads / simSeconds),
    pushInvocationsAggrSide: pushes,
    pushInvocationsPerWrite: writes ? r6(pushes / writes) : null,
    totalExtraCrossActorInvocations: memberReads + pushes,
    totalExtraInvocationsPerQuery: readsDone ? r6((memberReads + pushes) / readsDone) : null,
    rowsWrittenAggregator: mainRowsAgg,
    rowsWrittenMembersTotal: mainRowsMembers,
    rowsWrittenAggregatorPerWrite: writes ? r6(mainRowsAgg / writes) : null,
    memberBlobReadsUpperBound: after.memberBlobReads - before.memberBlobReads,
    aggStats: agg ? { applied: after.aggApplied - before.aggApplied, dupIgnored: after.aggDup - before.aggDup, staleIgnored: after.aggStale - before.aggStale } : null,
    queriesExact: exactQueries, queriesStale: staleQueries,
    queriesExactFrac: readsDone ? r6(exactQueries / readsDone) : null,
    maxLaggingMembersAtQuery: mode === "baseline" ? 0 : maxLaggingMembers,
    meanLaggingMembersAtStaleQuery: staleQueries ? r6(lagSumAtStaleQueries / staleQueries) : 0,
    finalEqualsReference: finalOk,
    ...modeled,
  };
}

// -------------------------------------------------------- correctness gate
function correctness() {
  const checks = [];
  const check = (name, pass, detail) => checks.push({ name, pass: !!pass, detail });
  const mkAgg = () => new Aggregator(new RowStore());
  const mkMember = (id, contributes = true) => new Member(id, new RowStore(), contributes);

  { // duplicate delivery applied once
    const agg = mkAgg(); const m = mkMember("m0");
    m.write(10); m.pushTo(agg, { pushInvocations: 0 });
    const rows = agg.store.rowsWritten;
    const res = agg.applyDelta("m0", m.state.pendingSeq, 10); // exact retry (ack lost)
    check("duplicate delta applied once", !res.applied && agg.query().sum === 10 && agg.store.rowsWritten === rows,
      `sum=${agg.query().sum} rowsWrittenBefore=${rows} after=${agg.store.rowsWritten}`);
  }
  { // stale / out-of-order ignored; later absolute value wins
    const agg = mkAgg();
    agg.applyDelta("m0", 5, 100);
    const stale = agg.applyDelta("m0", 3, 999);
    const ooo = agg.applyDelta("m0", 4, 555);
    check("stale and out-of-order deltas ignored", !stale.applied && !ooo.applied && agg.query().sum === 100,
      `sum=${agg.query().sum} (seq5 value kept)`);
  }
  { // gap accepted (coalesced jump) — absolute values make gaps safe
    const agg = mkAgg();
    agg.applyDelta("m0", 2, 20);
    const gap = agg.applyDelta("m0", 9, 90);
    check("seq gap (coalesced jump) accepted once", gap.applied && agg.query().sum === 90, `sum=${agg.query().sum}`);
  }
  { // aggregator restart mid-stream: persisted seqs survive, dup still deduped
    const store = new RowStore(); let agg = new Aggregator(store);
    agg.applyDelta("m0", 1, 10); agg.applyDelta("m1", 1, 20);
    agg = agg.restart();
    const dup = agg.applyDelta("m0", 1, 10);
    const nxt = agg.applyDelta("m0", 2, 15);
    const q = agg.query();
    check("aggregator restart mid-stream (state + dedup survive)", !dup.applied && nxt.applied && q.sum === 35 && q.count === 2 && q.max === 20,
      `sum=${q.sum} count=${q.count} max=${q.max}`);
  }
  { // member crash BEFORE push: pending journal (blob row) replays after restart
    const agg = mkAgg(); const store = new RowStore();
    let m = new Member("m0", store, true);
    m.write(42); // flushes pending; crash before pushTo
    m = m.restart();
    m.pushTo(agg, { pushInvocations: 0 });
    check("member crash before push -> pending replayed", agg.query().sum === 42 && m.hasPending() === false,
      `sum=${agg.query().sum}`);
  }
  { // member crash AFTER aggregator applied but ack lost: replay deduped (applied once)
    const agg = mkAgg(); const store = new RowStore();
    let m = new Member("m0", store, true);
    m.write(7); m.pushTo(agg, { pushInvocations: 0 }); // applied; ackedSeq persisted only lazily
    m = m.restart(); // ackedSeq reverts to persisted blob value -> will replay
    const rows = agg.store.rowsWritten;
    const res = m.pushTo(agg, { pushInvocations: 0 });
    check("member crash after apply, ack lost -> replay deduped", !res.applied && agg.query().sum === 7 && agg.store.rowsWritten === rows,
      `sum=${agg.query().sum} replayApplied=${res.applied}`);
  }
  { // ordering guard: seq allocated+persisted before push, so a wiped-seq reuse cannot happen
    const store = new RowStore(); const agg = mkAgg();
    let m = new Member("m0", store, true);
    m.write(1); m.pushTo(agg, { pushInvocations: 0 });
    m.write(2); // seq=2 flushed before any push attempt
    const persisted = store.map.get("blob:main");
    check("pending persisted before push (seq commit point)", persisted.seq === 2 && persisted.pendingSeq === 2 && persisted.pendingValue === 2,
      `persisted seq=${persisted.seq} pendingSeq=${persisted.pendingSeq}`);
  }
  { // member removal subtracts; stale removal ignored; re-add with newer seq works
    const agg = mkAgg();
    agg.applyDelta("m0", 1, 50); agg.applyDelta("m1", 1, 10);
    const rm = agg.applyRemove("m0", 2);
    const staleRm = agg.applyRemove("m0", 1);
    const re = agg.applyDelta("m0", 3, 5);
    const q = agg.query();
    check("member removal / stale removal / re-add", rm.applied && !staleRm.applied && re.applied && q.sum === 15 && q.count === 2,
      `sum=${q.sum} count=${q.count}`);
  }
  { // float drift: maintained sum tracks fresh-sum reference within tight tolerance
    const rng = mulberry32(7); const agg = mkAgg(); const vals = new Map();
    for (let k = 0; k < 2000; k++) {
      const id = "m" + Math.floor(rng() * 20);
      const v = (vals.get(id) ?? 0) + (rng() - 0.5) * 0.001;
      vals.set(id, v);
      agg.applyDelta(id, k + 1, v); // per-id seq here is global-monotonic per id subset; use seq counter below instead
    }
    // NOTE: checker above reuses global k as seq per member — still strictly increasing per member, valid.
    const ref = referenceAgg([...vals.values()]);
    const got = agg.query();
    check("float maintained sum vs fresh sum (2000 updates)", Math.abs(got.sum - ref.sum) < 1e-9 * Math.max(1, Math.abs(ref.sum)),
      `maintained=${got.sum} fresh=${ref.sum} diff=${Math.abs(got.sum - ref.sum)}`);
  }
  { // randomized equivalence, immediate mode, final state
    const rng = mulberry32(99); let agg = mkAgg();
    const members = Array.from({ length: N }, (_, i) => mkMember("m" + i));
    const c = { pushInvocations: 0 };
    for (const m of members) { m.write(Math.floor(rng() * 100)); m.pushTo(agg, c); }
    for (let k = 0; k < 500; k++) {
      const m = members[Math.floor(rng() * N)];
      m.write(m.state.value + Math.floor(rng() * 21) - 10);
      m.pushTo(agg, c);
      if (k === 250) agg = agg.restart();
    }
    const ref = referenceAgg(members.map((m) => m.state.value));
    check("randomized stream equivalence (incl. mid-stream agg restart)", aggEqual(agg.query(), ref),
      `agg=${JSON.stringify(agg.query())} ref=${JSON.stringify(ref)}`);
  }
  return checks;
}

// ------------------------------------------------------------ local micro
function localMicro() {
  const agg = new Aggregator(new RowStore());
  for (let i = 0; i < N; i++) agg.applyDelta("m" + i, 1, i * 3 + 1);
  const bench = (fn, reps) => {
    for (let i = 0; i < 50; i++) fn(i);
    const ts = [];
    for (let run = 0; run < 5; run++) {
      const t0 = performance.now();
      for (let k = 0; k < reps; k++) fn(k);
      ts.push((performance.now() - t0) / reps * 1000);
    }
    ts.sort((a, b) => a - b);
    return r6(ts[2]); // median µs/op
  };
  let seq = 100;
  const applyUs = bench((k) => agg.applyDelta("m" + (k % N), ++seq, k), 400);
  const queryUs = bench(() => agg.query(), 400);
  const members = Array.from({ length: N }, (_, i) => i * 3 + 1);
  const fanoutUs = bench(() => { let s = 0; for (const v of members) s += v; return s; }, 400);
  return {
    note: "Node v" + process.version.slice(1) + " local logic only (includes structuredClone row persist); RPC/storage-millisecond costs are in workerdRig, not here",
    aggApplyPersistedUsPerOp: applyUs,
    aggQueryWarmUsPerOp: queryUs,
    fanoutLocalLoopUsPerQuery: fanoutUs,
  };
}

// --------------------------------------------------------------------- main
const checks = correctness();
const micro = localMicro();

const MAIN_RATIOS = [
  { label: "writeHeavy_read1per10writes", readsPerWrite: 0.1 },
  { label: "balanced_read1per1write", readsPerWrite: 1 },
  { label: "readHeavy_read10per1write", readsPerWrite: 10 },
];
const workloads = {};
for (const { label, readsPerWrite } of MAIN_RATIOS) {
  workloads[label] = {
    baseline: runWorkload({ readsPerWrite, writes: WRITES_MAIN, mode: "baseline" }),
    stillImmediate: runWorkload({ readsPerWrite, writes: WRITES_MAIN, mode: "stillImmediate" }),
  };
}
const coalesced = {};
for (const windowMs of [1000, 5000]) {
  coalesced[`window${windowMs}ms`] = {
    balanced: runWorkload({ readsPerWrite: 1, writes: WRITES_MAIN, mode: "stillCoalesced", windowMs }),
    writeHeavy: runWorkload({ readsPerWrite: 0.1, writes: WRITES_MAIN, mode: "stillCoalesced", windowMs }),
  };
}

// crossover sweep (smaller writes for runtime; counts scale linearly)
const sweepRatios = [0.02, 0.05, 0.1, 0.2, 0.34, 0.5, 1, 2, 5, 10, 50];
const crossoverSweep = sweepRatios.map((r) => {
  const b = runWorkload({ readsPerWrite: r, writes: 1000, mode: "baseline", seed: 4242 });
  const s = runWorkload({ readsPerWrite: r, writes: 1000, mode: "stillImmediate", seed: 4242 });
  return {
    readsPerWrite: r, writesPerRead: r6(1 / r),
    baselineTotalExtraMs: b.totalExtraMs, stillImmediateTotalExtraMs: s.totalExtraMs,
    stillWinsModeledLatency: s.totalExtraMs < b.totalExtraMs,
    baselineTotalExtraInvocationsPerQuery: b.totalExtraInvocationsPerQuery,
    stillTotalExtraInvocationsPerQuery: s.totalExtraInvocationsPerQuery,
    stillWinsInvocations: s.totalExtraInvocationsPerQuery < b.totalExtraInvocationsPerQuery,
    stillQueriesExactFrac: s.queriesExactFrac,
  };
});
const firstWinningSweep = crossoverSweep.find((x) => x.stillWinsModeledLatency);
const coalescedFactor = coalesced["window1000ms"].balanced.pushInvocationsPerWrite !== null
  ? coalesced["window1000ms"].balanced.pushInvocationsPerWrite : null;

const bal = workloads.balanced_read1per1write;
const winBar = {
  criterion: "at read:write >= 1:1, >=3x fewer member invocations per query at equal correctness, AND duplicate/stale/restart cases pass",
  atBalanced1to1: {
    baselineMemberInvocationsPerQuery: bal.baseline.memberInvocationsPerQuery,
    stillMemberInvocationsPerQuery: bal.stillImmediate.memberInvocationsPerQuery,
    baselineTotalExtraInvocationsPerQuery: bal.baseline.totalExtraInvocationsPerQuery,
    stillTotalExtraInvocationsPerQuery: bal.stillImmediate.totalExtraInvocationsPerQuery,
    totalExtraReductionFactor: bal.baseline.totalExtraInvocationsPerQuery && bal.stillImmediate.totalExtraInvocationsPerQuery
      ? r6(bal.baseline.totalExtraInvocationsPerQuery / bal.stillImmediate.totalExtraInvocationsPerQuery) : null,
    stillQueriesExactFrac: bal.stillImmediate.queriesExactFrac,
  },
  atReadHeavy10to1: {
    baselineTotalExtraInvocationsPerQuery: workloads.readHeavy_read10per1write.baseline.totalExtraInvocationsPerQuery,
    stillTotalExtraInvocationsPerQuery: workloads.readHeavy_read10per1write.stillImmediate.totalExtraInvocationsPerQuery,
    stillQueriesExactFrac: workloads.readHeavy_read10per1write.stillImmediate.queriesExactFrac,
  },
  correctnessPassed: checks.every((c) => c.pass),
};
winBar.pass =
  winBar.correctnessPassed &&
  winBar.atBalanced1to1.totalExtraReductionFactor >= 3 &&
  winBar.atBalanced1to1.stillQueriesExactFrac === 1 &&
  winBar.atReadHeavy10to1.stillQueriesExactFrac === 1;

const out = {
  prototype: "proto-aggregate",
  question: "cross-actor incremental aggregate (push deltas, seq-deduped aggregator) vs fan-out-per-query",
  date: "2026-12-12",
  node: process.version,
  N,
  workerdRig: {
    ...WORKERD,
    crossoverWritesPerReadCoalesced1000ms: coalescedFactor ? r6(WORKERD.crossoverWritesPerReadImmediate / coalescedFactor) : null,
    coalescedPushesPerWriteWindow1000ms: coalescedFactor,
    firstWinningRatioInSweep: firstWinningSweep ? { readsPerWrite: firstWinningSweep.readsPerWrite, writesPerRead: firstWinningSweep.writesPerRead } : null,
  },
  correctness: {
    passed: checks.filter((c) => c.pass).length,
    failed: checks.filter((c) => !c.pass).length,
    checks,
  },
  workloads,
  coalesced,
  crossoverSweep,
  localMicro: micro,
  winBar,
};

console.log(JSON.stringify(out, null, 2));
if (out.correctness.failed > 0) process.exit(1);
