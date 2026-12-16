# Still PERF2 — sustained mixed-workload profile

Harness: `scripts/perf2.mjs` (built engine `dist/src/runtime/engine.js`, in-memory
store, fake clock; prints JSON). Snapshot: 2026-12-12 ~20:28 UTC, Node
v22.24.0 linux/x64. Line references are `src/` at that moment (the main agent
was editing `src/` concurrently; `SerialChain` landed just before the snapshot).
All numbers below are from the final full run (`node scripts/perf2.mjs`, ~10s
wall) unless labelled derived arithmetic. Local absolute values are CPU floors:
on workerd each `store.set` serializes its value into SQLite, so where that
differs qualitatively the counting-store sections report logical ops +
serialized (JSON) bytes — the platform cost is inferred from measured sizes.

This follows `docs/PERF-AUDIT.md`; its ranked fixes #1–#9 largely landed.
PERF2 targets what remains under *sustained* mixed load.

## Method

Median of 5 runs (`--quick` scales iterations ×0.25). Workloads, all via
`engine.handleEvent` unless noted:

- **(a) ping baseline** — Home-like, 1 state, interval expectation, unlimited
  budgets. 50k/run.
- **(b) ping + 15-node derived** — chain `d0 = base*mult+add`,
  `di = d(i-1)*mult + base` (i=1..14); every ping does `base = base+1`, i.e.
  invalidates all 15. `b1` = handleEvent only (invalidate, never read);
  `b2` = handleEvent + `getState()` (forces all 15 recomputations). 20k/run.
- **(c) parse-due email** — Invoice-like, 336-char typical email, steady state
  (warmup settles `paid=true` via amount proof, so each event parses + writes).
  20k/run. Direct `parseDueText` bench as attribution.
- **(d) slice 10k lines** — `slice 100 run processLine`, payload of 10,000
  `line-N` lines (98,889 chars), one op = full run (acceptance + alarm
  continuations to completion). 10 full runs/run.
- **(e) phi feed + alarm cycle** — one op = 60 ping feeds (58–62s gaps) + one
  `alarm()` at +180s silence (fires alert+escalate, 2 notifications/cycle —
  asserted in checks). 1,000 cycles/run. Attribution sub-bench: the
  per-feed `phiThresholdMs` pair (suspect+alert) vs a prototype measured
  in-script (hoisted Acklam coefficients + one shared `meanStd`; **not shipped
  code**, max abs diff vs current = 0.0 ms on the test intervals).

Store-op counting uses a wrapper counting gets/sets/deletes plus
`JSON.stringify` byte size per `set`, grouped by key prefix. The CPU profile
spawns `node --cpu-prof scripts/perf2.mjs --sustained --sustained-ms=3000`:
each cycle = 1 ping + 1 derived ping/read + 1 email + 1 phi feed
(+1 phi alarm per 60 cycles) + 1 slice chunk step per 20 cycles. The child
completed 366,592 cycles in 3,006ms (3,170 samples). Self time per function is
aggregated from `samples`/`timeDeltas` in the harness itself. Profile ranking
is mix-dependent; the per-workload benches are not.

Script self-checks (all pass in the snapshot run): ping state advances;
15-node derived monotonic with `d0 == base*mult+add`; email parses
`amount=1234.56, paid=true, due set`; slice processes exactly all lines;
phi alerts = 2.000/cycle; phi prototype diff = 0.

## Baseline vs workload (median of 5)

| Bench | µs/op | ops/s | Notes |
|---|---|---|---|
| (a) ping `handleEvent` | **0.265** | 3,769,401 | baseline (cf. PERF-AUDIT post-fix 0.289) |
| (b1) ping + invalidate 15 derived | **1.195** | 836,889 | 0.000 computations/event (lazy: write clears cache, computes nothing) |
| (b2) ping + `getState` recompute-15 | **5.128** | 194,993 | 15.00 computations/op, 14.00 cache hits/op |
| (a) `getState` derived-15 cache hit | **0.375** | 2,668,039 | allocation section; 0 computations/call |
| (c) parse-due email `handleEvent` | **0.855** | 1,170,141 | 336-char email |
| (c) `parseDueText` direct | **0.572** | 1,748,560 | engine overhead ≈ 0.28µs (derived delta) |
| (d) slice 10k lines, full run | **517.2 µs/run** | 1,933 runs/s | 0.0517 µs/line; 29 invocations/run (AIMD 100→400) |
| (e) phi cycle (60 feeds + 1 alarm) | **59.25 µs/cycle** | 16,877 cycles/s | ≈0.971 µs/feed incl. amortized alarm |
| (e2) phi threshold pair, current | **0.727** | 1,375,011 | per feed in engine; same process after (e) |
| (e3) phi threshold pair, prototype | **0.370** | 2,705,672 | hoisted coefficients + shared mean/std; −49% vs (e2) |

Derived deltas (arithmetic on the medians above): invalidation alone costs
1.195 − 0.265 = **0.93µs per derived ping** (78% of b1); recompute-on-read
adds 5.128 − 1.195 = **3.93µs per `getState`** for 15 nodes.

## Store ops (counting store, steady state)

| Path | gets | sets | deletes | serialized bytes |
|---|---|---|---|---|
| ping | 0/ev | 2/ev (state+exp meta) | 0 | 133 B/ev |
| derived ping + getState | 0/ev | 1/ev (state) | 0 | 3 B/ev |
| parse-due email | 0/ev | 1.001/ev (state) | 0 | 4 B/ev |
| phi cycle | 0.01/cycle | 125/cycle (60 state + 61 exp + 2 meta + 2 notif) | 0 | 22,637 B/cycle (exp meta 21,578 B of it — `intervals[20]` + cached thresholds serialize every feed) |
| slice 10k full run | 3/run | **632/run (630 × `slice:`)** | 0 | **74,944,071 B/run, 99.9999% `slice:`** |

## Allocation-sensitive ops

| Op | Measured |
|---|---|
| `listNotifications(1000)` at cap | 79.0 µs/call; JSON **103,894 B** |
| `listNotifications()` default limit 100 | 69.2 µs/call; JSON 10,293 B — 10× fewer rows saves only 12% (scan+sort dominates) |
| `MemoryStore.list("notif:")` at cap | 69.1 µs/call |
| `BlobKvStore.list("notif:", {limit:100})` | returns 100 rows but **fetches 1000 kv entries** (limit not forwarded, see hotspot #5) |
| `getState` derived-15, cache hit | 0.375 µs/call, 0 computations |
| Blob flush, ping path (`handleEvent` + `flush()`) | 1.507 µs/op total; blob = **196 B / 4 keys**; ~1.000 kv puts/op |
| Blob flush, aged synthetic blob | 121.4 µs per set+flush; blob = **16,869 B / 430 entries** (180 days × 2 budget day-keys + 50 states + 20 exps — synthetic, see hotspot #4) |
| Slice full `SliceState` JSON | **118,935 B** vs cursor-only hypothetical (`{hash,index,nextChunk,done}`) **51 B** — ratio 2,332× |
| Slice checkpoint writes | **630 `slice:` sets / 10k run ≈ 21.7 sets/invocation** (29 invocations), 74,943,984 B logical |

## CPU profile (sustained child, self time, top 10 of 3,413,130 µs total)

Profile lines are `dist/` lines; src refs at right.

| # | Function (dist) | Self % | Src ref | Reading |
|---|---|---|---|---|
| 1 | `evalDerived` engine.js:312 | 14.32% | `engine.ts:502` | derived recompute-on-read |
| 2 | `setState` engine.js:378 | 13.65% | `engine.ts:576` (loop `:590-601`) | invalidation scan per write |
| 3 | `hashPayload` engine.js:77 | 9.60% | `engine.ts:243` | FNV over 98,889-char slice payload per acceptance (see #7) |
| 4 | `evalExpr` engine.js:330 | 8.41% | `engine.ts:519` | expr tree walk per recompute |
| 5 | `(garbage collector)` | 6.47% | — | allocation pressure from the above |
| 6 | `getState` engine.js:295 | 6.09% | `engine.ts:484` | result-object + per-derived dispatch |
| 7 | `handleEvent` engine.js:427 | 5.71% | `engine.ts:634` | dispatch/feed/recomputeNextAlarm |
| 8 | `set` (MemoryStore) engine.js:6 | 5.44% | `engine.ts:82` | store writes (locally reference-cheap; see #1) |
| 9 | `parseDueText` engine.js:27 | 4.91% | `engine.ts:145` | email parsing (RegExp natives just below top 10) |
| 10 | `getField` engine.js:291 | 4.24% | `engine.ts:479` | `loadCaches` check + map get per ref |

`phiThresholdMs`/`normInv` rank below the top 10 in this mix; their cost is
quantified by the (e2)/(e3) attribution benches instead (hotspot #6).

## Ranked hotspots (remaining)

Ranking weighs platform (workerd/SQLite) impact first, then local CPU share.
Local µs alone would put derived invalidation first; the slice checkpoint
bytes are invisible locally (MemoryStore stores references) and catastrophic
on the platform, so they rank above it.

### 1. Slice checkpoints persist the full payload array every 16 items — `engine.ts:810-813` (also `:783`, `:823`)
`stepSlice` does `store.set(key, st)` where `st.items` is all 10,000 lines,
at acceptance (`:783`), every 16 items (`:810-813`), and again at every chunk
end (`:823`). `slice:` is not a blob prefix (`blobstore.ts:32`), so each set
is a direct KV put serializing the whole `SliceState` (`engine.ts:234`).
Measured per 10k run: **630 slice sets, 74,943,984 serialized bytes, ~21.7
sets/invocation** — ≈2.59 MB serialized per chunk invocation (derived:
total/invocations), inside the very invocation `slice` exists to keep
bounded. Locally this costs nothing visible (slice bench: 517µs/run on
reference-storing MemoryStore) — the counting store is what exposes it.

### 2. Derived invalidation rescans all deps per write — `engine.ts:587-601`
Every `setState` on a derived-ful actor allocates a `Set` and loops
`while(changed)` over **all** `derivedDeps`, spreading each dep-set into an
array (`[...deps].some(...)`, `:595`) per pass. Measured: +0.93µs per ping vs
baseline (b1 1.195µs vs a 0.265µs); `setState` is 13.65% of sustained self
time. The transitive closure `field → derived[]` is computable once in
`buildIndexes` (WeakMap-shared, `engine.ts:249`) at zero per-write cost.

### 3. Derived recompute-on-read walks the expr tree per node — `engine.ts:502-517`, `:484-499`
After invalidation, reading 15 chained derived costs 3.93µs (b2−b1) for
15 computations + 14 hits (each `getDerived` miss allocates a visiting `Set`,
`:499`; each `ref` pays `derivedByName.has` + `getField`'s `loadCaches`
check, `:527`, `:479`). `evalDerived`+`evalExpr`+`getState` = 28.8% of
sustained self time. Partly inherent (read-after-write of a 15-node chain
must evaluate ~15 exprs), but per-node dispatch/`Set` overhead is reducible
(e.g. compiled closures); cache-hit reads are already cheap (0.375µs).

### 4. Blob flush is O(blob) per event, and the blob grows without bound — `blobstore.ts:116-138`; `engine.ts:384`, `:432`
`flush()` spreads `Object.fromEntries(loadBlob())` into a fresh object and
rebuilds the cache `Map` (`blobstore.ts:118`, `:136`) on *every* event.
Fresh ping blob: 196B/4 keys, flush path 1.507µs/op total. Aged synthetic
blob (430 entries, 16,869B): **121.4µs per set+flush** (~80×). The growth is
real, not just synthetic: finite-budget counters land in the blob as
`budget:<day>:<kind>` keys (`engine.ts:384` dayKey, `:432` `flushCounters`
on alarm), `budget:` is a blob prefix (`blobstore.ts:32`), and nothing ever
deletes an old day's keys — 2 entries/day forever. The synthetic blob also
includes 50 states/20 exps to stress the copy; a sentinel-like actor still
accumulates the 360 budget entries over 180 days.

### 5. Notifications list scans+sorts everything; `limit` never reaches KV — `engine.ts:537`, `:93-99`; `blobstore.ts:85-108`
`listNotifications()` (default 100) costs 69.2µs vs 79.0µs for the full
1000 — the limit barely helps because `MemoryStore.list` spreads+filters+
sorts all keys (`engine.ts:93-99`). On the platform path,
`BlobKvStore.list` calls `kv.list({prefix, startAfter})` **without the
limit** (`blobstore.ts:92`), then merges and sorts (`:105`): measured
1,000 kv entries fetched to return 100. At the cap the JSON is 103,894B on
the single-threaded DO.

### 6. Phi feed recomputes both thresholds from scratch per ping — `engine.ts:660-663`; `phi.ts:81-85`, `:49-52`, `:20-26`
Each phi feed allocates a copied intervals array (`[...ints, gap].slice(-20)`,
`:660`), then calls `phiThresholdMs` twice (`:662-663`); each call recomputes
`meanStd` (two `reduce` passes over ≤20, `phi.ts:22-23`) and `normInv`
allocates four coefficient arrays per call (`phi.ts:49-52`). Measured pair:
**0.727µs/feed-store in sustained context vs 0.370µs for the hoisted/shared
prototype** (diff 0.0ms), i.e. ≈0.36µs/feed recoverable — ~37% of the
≈0.97µs/feed phi cycle cost. (Fresh-process isolated pair measures lower;
the in-process number after the (e) bench is the sustained-context figure.)

### 7. `hashPayload` scans the whole slice payload per acceptance — `engine.ts:243-252`, called `:772`
Profile self time 9.60% in a mix that starts a fresh 10k slice every ~580
cycles. Implied cost (derived: 291,150µs self / 632 completed slices in the
child) ≈0.46ms per 98,889-char acceptance — a large share of the slice
bench's local 517µs/run when the hook is a no-op. Amortized it is
0.046µs/line, and it guards mid-slice redelivery, so this ranks last; note
the hash is computed before the existing-slice check (`:772-774`) even when
no resume is possible.

### 8. (Context) GC 6.47% of sustained self time
Downstream of #2/#3/#6 allocations (Sets, spread dep arrays, coefficient
arrays, intervals copies, slice splits). No standalone fix; falls out of
fixing the allocators above.

## The one prioritized optimization: split slice checkpoints into payload + cursor

**Change:** persist the items array exactly once at acceptance (payload key);
make every-16 checkpoint and chunk-end writes persist only a cursor
`{hash, index, nextChunk, done}`; `getSliceState` (`engine.ts:748`) merges
payload+cursor on load, with a fallback that reads legacy full states for
in-flight slices deployed pre-change. In-memory `sliceCache` behavior is
unchanged; the every-16-items replay window is preserved (cursor writes are
still per-16, just ~51B instead of ~119KB).

**Expected impact (from measured sizes, not estimates):** per 10k-line run,
`slice:` logical write bytes go from **74,943,984 B → ~151 KB**
(118,935 B payload once + 629 cursor puts × ~51 B; arithmetic on measured
JSON sizes) — roughly **500× fewer serialized bytes**, and per-invocation
serialization drops from ≈2.59 MB to ≈5 KB. That is the difference between
a chunk invocation whose storage serialization alone can blow the 10ms CPU
wall it is trying to respect, and one whose storage cost is noise. Local
`MemoryStore` µs/op will barely move (reference puts) — the acceptance
metric must be counting-store bytes and checkpoint value size, verified on
workerd chunk latency.

**Risk: MED.** Two-key writes are not atomic: order payload-then-cursor and
only respond after both (acceptance already persists before responding,
`:783`), so a crash mid-acceptance loses an unacknowledged slice — same
window as today. The subtler risks are wake-time merge cost (payload loaded
once per wake, cached after) and migration of in-flight legacy states
(fallback read path; old states self-expire on completion). No change to
AIMD, hash/resume semantics, or the Workflows slice backend. Test surface:
existing slice tests plus a counting-store assertion that no checkpoint put
exceeds ~1KB and a crash-resume test mid-slice.

Why this over the derived-invalidation fix (#2, the top local-CPU item)?
#2 saves ≤0.93µs on derived-heavy events; the checkpoint fix removes ~3
orders of magnitude of platform serialization from every chunk of every
slice. It is also the hotspot the previous audit's local harness could not
see at all.

## Reproduce

```bash
npm run build && node scripts/perf2.mjs            # JSON incl. CPU profile (~10s)
node scripts/perf2.mjs --quick --no-cpu-prof       # faster smoke run
node scripts/perf2.mjs --sustained --sustained-ms=3000   # the profiled loop alone
```
