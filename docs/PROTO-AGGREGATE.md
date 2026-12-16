# Prototype: declarative cross-actor aggregates — push deltas to an aggregator, or fan out per query?

Date: 2026-12-12 · Prototype: [`scripts/proto-aggregate.mjs`](../scripts/proto-aggregate.mjs)
(`node scripts/proto-aggregate.mjs`, prints JSON only, exits non-zero on any
correctness failure; standalone — no `npm run build` needed) · Status:
**measured verdict below; no `src/` changes made** — this document recommends an
opt-in `aggregate` declaration (AreaWatch-shaped companion DO), gated on a
read:write crossover, with the pre-registered win bar met on invocations.

## TL;DR verdict

**The pre-registered win bar passes, conditionally.** At read:write = 1:1 with
N=50 members, the maintained aggregate uses **50× fewer total extra cross-actor
invocations per query** (baseline 50 member reads/query → Still 1 aggregator
push/query; member-read invocations 50 → 0), answers are exact in immediate-push
mode, and all 10 duplicate/stale/restart/crash checks pass. Query latency proxy
improves 7.43ms → 0.22ms warm (≈34×, local workerd rig §4.5).

But the win is **not free, and it inverts on the write path**:

- Every member write pays one persisted push to the aggregator: modeled
  +2.41ms/write (local rig: an RPC plus a storage-row put) and **+1 storage row
  written per write** on the aggregator. The aggregator is a single DO, so its
  input gate serializes pushes (measured burst of 50 persisted pushes:
  ≈106ms, throughput ceiling ≈415 pushes/s local).
- **Crossover (modeled latency, immediate push): writes:reads ≈ 2.99:1.**
  Push wins when reads ≳ writes/3, loses when writes ≳ 3× reads. At
  write-heavy 10:1 (writes:reads) it is 3.3× *slower* in modeled total latency
  (12,160ms vs 3,715ms over the workload) despite 5× fewer invocations.
- Coalescing pushes (one per member per window) moves the crossover to
  ≈8.8 writes:read at a 1s window, but the aggregate is then **almost never
  exactly current** in a busy system (exact at 0.1% of queries; mean 32 of 50
  members lagging at a query instant) — coalescing is a declared staleness
  contract, not a free optimization.

**Recommendation: adopt only as opt-in syntax** (exactly like `area quorum`:
no declaration → no companion DO, no per-write cost), for aggregates whose
expected shape is read-heavy (dashboard/API polling over sensor fleets), with
the adoption criterion in §7. Do not make it a default. Unlike single-actor
`derived` (rejected for push in `PROTO-INCREMENTAL.md`), the economics here are
different because pull-per-query crosses actor boundaries: pull costs N RPCs,
push costs 1 RPC per write — the question is purely the read:write ratio.

---

## 1. Question and method

Still today has one cross-actor aggregation-shaped mechanism: `area quorum`
(SPEC §Area quorum; `examples/e2e.still`). The generated `<Actor>AreaWatch`
companion DO (`src/runtime/do-base.ts:346`) is a singleton (`getByName("default")`)
fed by the Worker via `waitUntil(handleAreaPing(instance))` on every fed event
(throttled per instance in the Worker, `src/compiler.ts:497-500`), storing a
`members` map and answering `/area/<actor>/state`. It maintains *silence*
status, not a numeric aggregate over a field — but it proves the shape:
per-actor-class singleton companion DO + background push per event + local query.

**Question:** can Still maintain `mean/sum/count/max/min(state.x)` over all
instances of an actor *incrementally* — members push `(seq, absolute value)`
deltas to an aggregator DO that dedupes by persisted per-member `lastSeq` — so
queries are O(1) local reads, replacing the hand-written TS pattern of
fan-out RPC to every member per query?

### Prototype design (`scripts/proto-aggregate.mjs`)

All counts are deterministic (seeded RNG, simulated persisted row stores with
`structuredClone` on put/get so restarts genuinely reload state). Three models
over the same 50 members, one numeric field each:

- **baseline** — honest optimized TS: writes land on members (common cost,
  excluded); each query fans out *in parallel* to all 50 members and aggregates
  the replies. No maintained state, no caching tricks.
- **stillImmediate** — member write flushes `(value, seq, pending=seq)` into
  its single blob row **before** pushing (commit point); aggregator applies
  idempotently (`seq > lastSeq` else ack-and-ignore, zero rows), persists its
  whole state as **one blob row** per applied delta, acks; member clears
  pending lazily piggybacked on its next blob flush (0 extra member rows — a
  crash before the lazy clear replays the delta and is deduped). Query reads
  local maintained state; `max`/`min` rescan the 50-entry per-member table in
  the aggregator (local CPU, zero invocations).
- **stillCoalesced(window)** — member debounces: at most one push per member
  per window, carrying the *latest absolute value*. Correctness-under-gaps
  relies on absolute values (a seq jump 2→9 is one application), which is why
  the protocol pushes state, not diffs.

Counting taxonomy (common costs excluded and labelled): write events and the
query's own arrival invocation happen in all models. Reported extras are
member-read invocations (fan-out), aggregator push invocations, aggregator
rows written (1/applied push), member rows written (1/write in *all* models —
the pending journal piggybacks the existing blob row), and member blob reads
(baseline fan-out, counted at 1/member/query = post-wake load upper bound;
a warm member serves from its per-wake cache at 0 storage reads — see §5).

### Workloads and ratio justification

Timeline: 5,000 writes over a simulated 50s (global write every 10ms; per
member ≈ every 500ms), reads uniform on the same timeline, merged by time.
Values are per-member random walks; initial registration pushes (50) are
snapshotted out of the main counters.

| Label | reads:write | Shape it represents |
|---|---:|---|
| writeHeavy | 1:10 | sensor fleet pinging constantly, aggregate checked occasionally (alerts/page-loads) — the prompt's write-heavy 10:1 |
| balanced | 1:1 | write per event, read per event-ish (live dashboard at write cadence) |
| readHeavy | 10:1 | dashboard/API polls many times per write — the prompt's read-heavy 1:10 |

Plus a crossover sweep (writes=1,000) at reads:write =
0.02…50, and coalesced runs at 1s/5s windows. Correctness is checked at every
query (exact-frac) and by 10 targeted scenarios (§4.1).

### Latency-model rig (honest statement)

Modeled latencies use constants measured on a **real local workerd run**
(temp app under `/tmp/agg-rpc-test/`, `wrangler dev --local`, wrangler 4.173.1,
workerd 1.20261208.1, SQLite DO storage, warm DOs, 2026-12-12; batch-total
timing over 100–200 ops, medians over 5–30 reps where noted). Local Node
micro-timings (aggregator apply ≈27µs/op incl. simulated clone-persist,
warm query ≈1–2.5µs/op) are reported in the JSON under `localMicro` and are
never mixed into modeled totals. Invocation/row *counts* are rig-independent
and are the primary evidence; millisecond figures are loopback/colocated
proxies — production DO-to-DO latency and storage-put cost will differ, cold
wakes are unmeasured here (they would penalize the 50-wake fan-out more than
the 1-wake aggregator). §4.5 lists every raw measurement.

---

## 2. Research synthesis

| System / literature | What it contributes here | Cost / lesson |
|---|---|---|
| Gupta–Mumick–Subrahmanian, *Maintaining Views Incrementally* (SIGMOD'93) | The **counting algorithm**: maintain a count per derived tuple so insertions/deletions are O(change); aggregates over maintained state | Per-tuple state ∝ data — here: one `(seq,value)` row per member in the aggregator; that *is* the counting state, specialized to latest-value-per-key |
| Differential Dataflow / Materialize IVM | `(data, time, diff)` deltas; work ∝ change; continuously fresh views | Persisted outputs drift across upgrades — Materialize needs a **correction buffer** diffing desired vs persisted (hydration spike = both snapshots). Our aggregator stores per-member values, so it can *recompute* sum/max from source-of-truth rows instead of trusting a drifted accumulator |
| Feldera / DBSP (VLDB'23) | Any query auto-compiles to an incremental circuit (`ΔDB → ΔV`) with a delay operator | Proves the compiler *could* derive delta circuits — but Still's aggregate is one fixed circuit (subtract old, add new); hand-deriving it is the whole job |
| Salsa durable revisions (rust-analyzer) | Version stamps per input; O(1) invalidation; durability levels skip subgraphs | Cross-actor analogue: per-member `seq` is a durable revision. Single-actor derived rejected push because pull was already count-optimal *in-process*; across RPC boundaries pull costs N network hops, which flips the calculus (§5) |
| Orleans grains + streams | Virtual actors are turn-based (one turn at a time — the DO input gate serializes our pushes the same way); streams give at-least-once delivery + sequence tokens, dedupe at consumer | Validates the protocol shape (at-least-once push + seq dedupe ≈ exactly-once *effect*) and warns the aggregator is a serialized bottleneck by construction |
| Cloudflare DO pricing (fetched §Sources) | Each RPC method call = one billed request (RPC session); SQLite rows written billed (free 100k/day), ≥setAlarm = 1 row | The meters that matter: baseline pays N requests/query; Still pays 1 request + 1 row/write. Row quota is account-wide, so aggregator rows compete with member blob rows |

Beyond a hand-rolled cache dict, the literature's consistent answer is:
maintained views win when *reads of the view are frequent relative to writes
of the base data*, and they always pay per-change maintenance + persisted
per-key state. This prototype is that theorem measured at N=50 on Still's
actual substrate.

---

## 3. Architecture sketch

```
 member DOs (Device instances)            AggregateWatch DO (singleton "default")
 ─────────────────────────────            ─────────────────────────────────────
 on event: engine writes state.x
   → blob flush: {value, seq++, pending=(seq,value)}   ← commit point (1 row)
   → push(seq,value) ──── RPC ───────────────────────→ applyAggDelta(id,seq,value)
   ← ack ───────────────── (applied | dup/stale,           seq<=lastSeq ? ignore (0 rows)
                            both ack)                      : sum+=v−old; store; persist 1 row
 crash before ack → pending survives in blob →
   replay on wake/alarm (deduped by seq)                  query: local — sum/count O(1),
 query route /aggregate/<actor>/state ──────────────────→ max/min scan members table
```

Protocol invariants the prototype checks:

1. **Persist-before-push.** Seq allocation and the pending value are flushed
   in the member's blob row before any RPC. A crash can neither lose a pending
   delta nor reuse a seq the aggregator has seen (reuse would be silently
   deduped forever — the ordering is load-bearing).
2. **Absolute values, not diffs.** Gaps (coalescing, dropped intermediate
   pushes) are safe; out-of-order delivery resolves to the highest seq.
3. **Idempotent apply.** Duplicate/stale ⇒ ack, no state change, no row.
4. **One-row aggregator persist.** Whole `{sum,count,members}` in one blob
   row per applied delta (Still's row-diet pattern, `blobstore.ts`). A 3-row
   variant measured the same time locally (2.55ms vs 2.41ms) but triples the
   billed rows — rows are the meter, not local wall time.
5. **Lazy pending clear.** `ackedSeq` piggybacks the next member blob flush;
   zero extra member rows steady-state. (An eager clear would cost +1 row per
   push for no correctness gain — replay-then-dedupe is cheaper.)

---

## 4. Measured results

### 4.1 Correctness gate (10/10 pass; script exits 1 otherwise — verified with a sabotaged copy)

| Check | Result |
|---|---|
| Duplicate delta (exact retry, ack lost) applied once, 0 extra rows | sum stays 10 |
| Stale (seq 3 after seq 5) and out-of-order (seq 4 after 5) ignored | sum stays 100 |
| Seq gap 2→9 (coalesced jump) accepted exactly once | sum = 90 |
| Aggregator restart mid-stream: persisted seqs survive, pre-restart dup still deduped | sum=35, count=2 |
| Member crash **before push**: pending journal replayed after member restart | sum = 42 recovered |
| Member crash **after apply, ack lost**: replay deduped, applied once, 0 rows | sum = 7 |
| Pending `(seq,value)` persisted before push attempt (commit point) | blob seq=2, pendingSeq=2 |
| Member removal subtracts; stale removal ignored; re-add at newer seq works | sum=15, count=2 |
| Float drift: 2,000 updates, maintained vs fresh sum | diff 2.6e-18 |
| Randomized 550-write stream incl. mid-stream aggregator restart: sum/count/mean/max/min ≡ reference | exact |

### 4.2 Main workloads (N=50, 5,000 writes; modeled ms from §4.5 constants)

| Workload | Model | Member-read invocations | Push invocations (agg side) | Total extra invocations /query | Agg rows written | Queries exact | Modeled total extra latency | Query latency proxy |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| writeHeavy 1:10 (500 reads) | baseline | 25,000 | 0 | 50 | 0 | 100% | 3,715ms | 7.43ms |
| | stillImmediate | 0 | 5,000 | 10 | 5,000 | 100% | **12,160ms — loses 3.3×** | 0.22ms |
| balanced 1:1 (5,000 reads) | baseline | 250,000 | 0 | 50 | 0 | 100% | 37,150ms | 7.43ms |
| | stillImmediate | 0 | 5,000 | 1 (**50× fewer**) | 5,000 | 100% | **13,150ms — wins 2.8×** | 0.22ms |
| readHeavy 10:1 (50,000 reads) | baseline | 2,500,000 | 0 | 50 | 0 | 100% | 371,500ms | 7.43ms |
| | stillImmediate | 0 | 5,000 | 0.1 (**500× fewer**) | 5,000 | 100% | **23,050ms — wins 16×** | 0.22ms |

Member rows written are 5,000 in every row (the common write path; pending
piggybacks). Member blob reads (baseline upper bound): 25,000 / 250,000 /
2,500,000 respectively; Still: 0. Member invocations per simulated second at
balanced: baseline 5,000/s vs Still 0 member reads (100 agg pushes/s).

Per-query *latency* always favors Still (0.22ms vs 7.43ms warm); per-write
*added* latency is 2.41ms vs 0. Whether that trade pays is purely the ratio —
next table.

### 4.3 Crossover sweep (writes=1,000 per point; modeled totals)

Modeled per query: baseline `7.43ms`; Still immediate `0.22 + (writes/read × 2.41)ms`.
Break-even: writes/read = (7.43 − 0.22)/2.41 = **2.99**. Invocation break-even
is far away: writes/read = 50 (total extra invocations tie at exactly 50:1).

| reads:write | writes:read | Baseline modeled | Still modeled | Latency winner | Still total invoc./query |
|---:|---:|---:|---:|---|---:|
| 0.02 | 50 | 148.6ms | 2,414.4ms | baseline | 50 (= tie) |
| 0.05 | 20 | 371.5ms | 2,421ms | baseline | 20 |
| 0.1 | 10 | 743ms | 2,432ms | baseline | 10 |
| 0.2 | 5 | 1,486ms | 2,454ms | baseline | 5 |
| **0.34** | **2.94** | 2,526.2ms | **2,484.8ms** | **Still (first win)** | 2.94 |
| 0.5 | 2 | 3,715ms | 2,520ms | Still | 2 |
| 1 | 1 | 7,430ms | 2,630ms | Still | 1 |
| 2 | 0.5 | 14,860ms | 2,850ms | Still | 0.5 |
| 5 | 0.2 | 37,150ms | 3,510ms | Still | 0.2 |
| 10 | 0.1 | 74,300ms | 4,610ms | Still | 0.1 |
| 50 | 0.02 | 371,500ms | 13,410ms | Still | 0.02 |

### 4.4 Coalesced pushes (debounced per member; absolute latest value)

| Window | Ratio | Pushes (of 5,000 writes) | Agg rows | Modeled total | Queries exact | Mean lagging members at stale query (max) | Verdict |
|---|---|---:|---:|---:|---:|---:|---|
| 1s | balanced 1:1 | 1,692 (0.338/write) | 1,692 | 5,177.7ms (beats immediate 13,150 & baseline 37,150) | **0.1%** | 32.1 / 50 (42) | fast, almost never current |
| 1s | writeHeavy 1:10 | 1,692 | 1,692 | 4,187.7ms (still loses to baseline 3,715) | 0.6% | 32.1 / 50 (40) | loses even coalesced |
| 5s | balanced 1:1 | 480 (0.096/write) | 480 | 2,256.8ms | 0.06% | 44.1 / 50 (50) | staleness ≈ window |
| 5s | writeHeavy 1:10 | 480 | 480 | 1,266.8ms (wins) | 0% | 43.7 / 50 (50) | wins only by being stale |

Why exact-frac collapses: with per-member writes every ~500ms and a 1s
trailing window, at a random query instant ~32 of 50 members have an
unflushed write. Coalescing is correct only as an explicit *staleness bound*
(§6): the aggregate may lag by up to `window + flight` per member. Modeled
crossover with the measured 1s factor (0.338 pushes/write):
writes/read ≈ 2.99/0.338 ≈ **8.8** — but only under the staleness contract.

### 4.5 workerd rig: raw measurements (warm, local loopback)

| Measurement | Mean/median | Notes |
|---|---:|---|
| Single member read RPC (sequential) | **0.24ms/op** | 200-op batch mean; RPC floor |
| Aggregator query RPC (warm, in-memory) | **0.22ms/op** | same floor |
| Fan-out 50 parallel (`Promise.all`) | **7.43ms mean / 7ms median** (30 reps) | the baseline query cost; fetch-based variant 7.2ms mean ≈ same |
| Fan-out 50 sequential | 11.0ms | ≈ 50 × 0.24 quantized up |
| Push, RPC only (no persist) | 0.24ms/op | loses state on restart — not shippable alone |
| Push + persist, **1 blob row** | **2.52ms, 2.29ms** (2 runs; model uses 2.41) | storage-put bound, not RPC bound |
| Push + persist, 3 rows / SQL 2-stmt | 2.69/2.41ms · 2.45/2.30ms | same time, more billed rows — blob wins on rows |
| Member write, 1 put | 2.26 / 2.18ms | common to both models |
| Burst: 50 parallel persisted pushes → 1 aggregator | **≈106ms** | serialized input gate × puts; ceiling ≈415/s |
| Burst: 50 parallel mem-only pushes → 1 aggregator | 8ms | serialization alone is not the cost; persistence is |

Honest caveats: (i) local SQLite puts hit local disk — the ~2.4ms put floor
is a rig artifact in magnitude (production values differ) but the *ordering*
(storage ≫ RPC) is structural: a persisted push cannot beat one storage
transaction. (ii) `performance.now()` quantizes to ~1ms in workerd, hence
batch-total means. (iii) Cold wakes unmeasured: fan-out to 50 hibernated
members would cost strictly more than 7.43ms (50 wakes vs 1), so the latency
crossover 2.99 is conservative in Still's favor. (iv) Fan-out was measured
Worker→members; aggregator→member RPCs in production code are the same
primitive. Re-measure pushed-put cost in a deployed environment before any
default-on decision (§7).

---

## 5. Where each approach wins and loses

**Baseline fan-out.** Wins: zero write-path cost, zero extra rows, exact at
query time (modulo torn reads during the fan-out itself — members keep
writing while being read; the maintained snapshot is actually *more* atomic:
one serialized DO). Loses: N invocations and N wakes per query, forever,
regardless of how often the answer is unchanged; query latency 7.43ms warm
local (more cold), scaling linearly in N.

**Still immediate push.** Wins: O(1) queries (0.22ms, 50→0 member invocations),
exact whenever all prior pushes have acked, durable dedupe across both sides'
crashes. Loses: +2.41ms modeled per write, +1 agg row/write (account-wide
100k rows/day free quota — a 50-member fleet writing 1/min/member already
writes 72,000 member blob rows/day; aggregates add up to another 72,000),
single-DO throughput ceiling (~415 applied pushes/s local; beyond it, lag
grows without bound), and a hot singleton per actor class.

**Still coalesced.** Wins: pushes/rows scale with *distinct members per
window*, not writes (0.338/write at 1s here). Loses: exactness — expect
essentially every query to lag somewhere in a busy fleet; only honest under
a declared `every <dur>` staleness contract.

Sensitivity worth stating: the latency crossover scales with
`fanout50 / pushPersist`. If production puts are cheaper (say 0.5ms), the
crossover moves to ≈14 writes:read; if fan-out cold-wakes dominate, further
in Still's favor. The *invocation* result (50× at 1:1) is constant-free.

---

## 6. Proposed language surface and failure semantics

Grammar sketch in SPEC style (new member, AreaWatch precedent — opt-in,
companion generated only when declared):

```
member      := budget | state | derived | on | expect | area | uses | aggregate
aggregate   := "aggregate" IDENT ":" "Number" "=" aggop "(" "state" "." IDENT ")"
               "over" "area" ("every" duration)? ("idle" duration)? ";"?
aggop       := "mean" | "sum" | "count" | "max" | "min"
```

```still
actor Climate {
  budget cpu 8ms;
  area quorum 3;
  state tempC: Number = 200;
  on reading -> state.tempC += 1;
  expect reading every 1m else alert after 5m escalate [owner];

  aggregate avgTemp: Number = mean(state.tempC) over area;
  aggregate peakTemp: Number = max(state.tempC) over area every 5s;
}
```

Semantics:

- Declaring `aggregate` on actor `A` generates a singleton
  `<A>AggregateWatch` DO (binding `<A>_AGGREGATE`, instance `"default"`),
  exactly as `area quorum` generates `<A>AreaWatch`. No declaration → no
  companion, no per-write cost. Multiple aggregates over the same field share
  one push stream (one `(seq,value)` per write feeds all ops).
- Every write to the referenced field — `on` actions and custom
  `setField` hooks alike — allocates a per-member seq, persists
  `(value, seq, pending)` in the member's blob row, and pushes the **absolute
  value** to the aggregator (RPC, background with alarm retry). At-least-once
  delivery + seq dedupe = exactly-once *effect*.
- Query: `GET /aggregate/<actor>/state` (auth like other routes) returns per
  aggregate `{value, sum, count, members, seqWatermarks}`.
  `count` = members with an applied, non-removed delta.
- **Exactness.** Immediate (no `every`): the answer is exact iff every member
  write issued before the query has been applied — i.e. it may lag only by
  in-flight pushes (RPC + aggregator queue, ~ms at non-saturating rates) and
  by members crashed with unreplayed pending (bounded by their next
  wake/alarm/event replay). With `every <dur>`: bounded staleness — worst
  case lag per member is `dur + flight`; it is exact only at instants with no
  pending member (rare in busy fleets, §4.4), and the response's per-member
  `seqWatermarks` make the lag *inspectable*, not hidden.
- **Membership.** A member joins on first applied push (initial value push on
  first wake). With `idle <dur>`, the aggregator's alarm drops members silent
  past it (subtracts their last value, retains a tombstone seq for dedupe) —
  the AreaWatch prune analogue. Without `idle`, a dead member's last value
  persists in the aggregate (documented, like a stuck sensor reading).
- **Known limitation (v1):** if a member's storage is wiped and it reuses the
  same instance name, its seq restarts at 1 and the aggregator would dedupe
  its new writes against the old seqs. Mitigation sketch: pushes carry a
  persisted boot epoch; `(epoch, seq)` is the dedupe key, and a first push
  with a fresh epoch at seq 1 re-registers (replacing the old contribution).
  Cost: one extra field in the same blob row. Flagged, not prototyped.

Checker rules: field must exist and be `Number` (or `Time`, numeric);
aggregate names must not collide with state/derived names; `every` > 0;
warn if the field is never written by any handler (aggregate would be a
constant — still legal via initial push).

---

## 7. Implementation plan (if adopted) and adoption criterion

Precise touch points, following the `area` precedent end-to-end:

| File | Change | ~LOC |
|---|---|---:|
| `src/ast.ts` | `AggregateDecl` + `ActorDecl.aggregates[]` (beside `areaQuorum`, line 112) | 15 |
| `src/parser.ts` | `aggregate` member parsing (beside area parsing, ~line 163) | 50 |
| `src/checker.ts` | field exists/numeric, name collisions, window>0 checks | 40 |
| `src/runtime/engine.ts` | `ActorConfig.aggregates?`; in `setField`/`setState`: seq++/pending under `meta:agg:*` keys (already blob-prefixed in `blobstore.ts:32` — likely **zero** blobstore change); `noteAggAck()` + `pendingAggregates()` accessors for the adapter | 70 |
| `src/runtime/aggregate.ts` (new) | storage-agnostic pure core: `applyDelta/applyRemove/computeAggregate` over persisted state — mirrors `area.ts` | 140 |
| `src/runtime/do-base.ts` | `AggregateWatch` class (beside `AreaWatch`, line 346): RPC `applyAggDelta/applyRemove/getAggregate`, `/state`+`/notifications`-style fetch route, optional idle-prune alarm, one-row blob persist. `StillActorBase`: post-event pending push via `env[<ACTOR>_AGGREGATE]` stub, `replayPendingAggregates()` on wake (pattern of `replayPendingWebhooks`, line 69), retry/coalesce deadlines folded into `syncAlarm` | 220 |
| `src/runtime/do.ts`, `do-lite.ts`, `do-ai.ts`, `do-bindings.ts` | re-export `AggregateWatch` like `AreaWatch` | 5 |
| `src/compiler.ts` | `toActorConfig` aggregates; generate `<Actor>AggregateWatch extends AggregateWatch` with `__aggregateConfig` (pattern lines 346–353); wrangler binding + migration class (lines 564–570); Worker route `/aggregate/<actor>/state` with existing auth (pattern lines 458–464) | 130 |
| `SPEC.md` | grammar + semantics section (adoption only) | 40 |
| tests + `scripts/e2e-aggregate.sh` | parser/checker unit, core dedup unit, engine pending unit, workerd e2e: 50 instances, dup injection (call apply twice), agg restart via eviction | ~300 |

**Estimate: ~700–900 lines** production + tests. Half of it is the compiler
plumbing that already exists for AreaWatch; the novel runtime core is small.

Open design points to resolve before building: (1) boot-epoch rule for wiped
members (§6); (2) sharding beyond ~400 applied pushes/s/aggregator (hash
members to k aggregators + tree-reduce on query — v2, only if a real fleet
needs it); (3) whether push RPCs count against the member's `requests/day`
budget (recommend: no — compiler-generated traffic, like area pings today);
(4) `max`/`min` at very large N: local scan is O(N) CPU per query — fine at
50, consider a histogram if N ≫ 10⁴.

**Adoption criterion (all required, measured in a deployed env, not local):**
(i) target programs' read:write ≥ 1:3 in production telemetry (the modeled
latency crossover), or a declared `every` window accepting bounded staleness;
(ii) sustained applied-push rate ≤ 50% of the measured aggregator ceiling in
that environment; (iii) aggregator rows/day + member rows/day within the
account's row quota (free: 100,000/day); (iv) §4.1's failure cases pass in the
workerd e2e. Until (i) is re-measured with production put latencies, ship
opt-in only. Revisit triggers: a built-in dashboard route polling aggregates,
or derived expressions over aggregates creating a live consumer.

---

## 8. Verdict against the pre-registered win bar

Bar: *at read:write ≥ 1:1, ≥3× fewer member invocations per query-second at
equal correctness, AND duplicate/stale/restart cases pass.*

- Balanced 1:1: member invocations/query 50 → 0; total extra cross-actor
  invocations/query 50 → 1 (**50× ≥ 3×**); member invocations per simulated
  second 5,000/s → 0 (aggregator pushes 100/s). Read-heavy 10:1: 50 → 0.1
  per query (500×).
- Equal correctness: immediate mode exact at 100% of queries in all
  workloads; 10/10 targeted failure checks pass (dup, stale, out-of-order,
  gap, both-side crashes, both restarts, removal, float drift).
- **Bar: PASS → Still wins on the pre-registered criterion**, with the
  §5/§7 conditions: the win is invocation- and query-latency-real, but it is
  purchased with per-write persisted pushes (+1 row/write, serialized
  aggregator), and it inverts below read:write ≈ 1:3. Hence: **adopt as
  opt-in syntax for read-heavy aggregates; reject as a default.** The
  crossover data above — not the headline 50× — is what should gate any
  program's use of the feature.

## 9. Reproduction

```bash
cd /home/ubuntu/still
node scripts/proto-aggregate.mjs   # JSON only; 10 correctness checks gate exit code
```

Key outputs: `workloads.*.{baseline,stillImmediate}.*`, `workerdRig.*`
(incl. `crossoverWritesPerReadImmediate`), `crossoverSweep[]`, `coalesced.*`,
`correctness.checks[]`, `winBar`. The workerd constants in §4.5 came from a
throwaway rig (`wrangler dev --local`, two DO classes, batch-total timing)
kept outside the repo per prototype scope; the table above is its full
record — re-creating it takes ~30 lines once the RPC/storage split is known.

## Sources

Primary sources fetched for this document (see §2 for per-system claims):

- IVM counting algorithm: Gupta, Mumick, Subrahmanian, *Maintaining views
  incrementally*, SIGMOD 1993 — <https://dl.acm.org/doi/10.1145/170035.170066>
- Materialize self-correcting materialized views (differential IVM, correction
  buffer cost): <https://materialize.com/blog/self-correcting-materialized-views/>
- DBSP / Feldera: <https://docs.feldera.com/vldb23.pdf> ·
  <https://www.feldera.com/>
- Salsa durable incrementality (version vectors, early cutoff):
  <https://rust-analyzer.github.io/blog/2023/07/24/durable-incrementality.html> ·
  <https://github.com/salsa-rs/salsa>
- Orleans streams (at-least-once providers, sequence tokens) and grains
  (turn-based single-threaded activations):
  <https://learn.microsoft.com/en-us/dotnet/orleans/streaming/> ·
  <https://dotnet.github.io/orleans/docs/overview/>
- Cloudflare Durable Objects pricing (RPC session = billed request; SQLite
  rows written 100,000/day free): <https://developers.cloudflare.com/durable-objects/platform/pricing/>
- Still-internal: `SPEC.md` §Area quorum; `src/runtime/do-base.ts`
  (`AreaWatch`, `replayPendingWebhooks`); `src/runtime/area.ts`;
  `src/runtime/blobstore.ts` (row diet); `src/compiler.ts` (AreaWatch
  generation/routes); `docs/PROTO-INCREMENTAL.md` (the single-actor push
  rejection this question differs from); `examples/e2e.still`
