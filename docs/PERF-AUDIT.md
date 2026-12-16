# Still performance audit — memory, CPU, latency, boot

Benchmark harness: `scripts/perf-audit.mjs` (built engine `dist/src/runtime/engine.js`,
in-memory `MemoryStore`, fake clock; configs mirror `examples/sentinel.still` —
Home ping-watch + Invoice — and the derived-value example from `scripts/compare.mjs`).
Snapshot: 2026-12-12 ~19:24 UTC, Node v22.24.0 linux/x64. Line references are to the
tree at that moment (the main agent was editing `src/` concurrently; see §6 — a few
findings landed mid-audit and are marked ✅ addressed). Absolute numbers are local
CPU-only floors: on workerd each `store.set` is a SQLite write, which dominates
real DO latency (see finding #1).

## Benchmark numbers (median of runs, final run)

| Bench | Median | Throughput | Notes |
|---|---|---|---|
| ping `handleEvent` (Home-like, unlimited budgets) | **0.405 µs/event** | 2,467,831 ops/s | 20k×5 runs, fake clock +1s/event |
| `alarm()` no-op (healthy) | **0.176 µs/call** | 5,686,702 ops/s | 20k×5 |
| `getState()` with derived cache hit | **0.072 µs/call** | 13,968,109 ops/s | 1 cache hit/call, 0 computations/call (primed) |
| `parseDueText` ISO-date email (336 chars) | **1.194 µs** | 837,276 ops/s | `$1,234.56 … 2026-12-31` |
| `parseDueText` month-name email (342 chars) | **1.358 µs** | 736,360 ops/s | `31 December 2026` |
| `parseDueText` no-date email (124 chars) | **0.635 µs** | 1,575,397 ops/s | amount only |
| `MemoryStore.list("notif:")` at cap (1000) | **73.5 µs/call** | 13,602 ops/s | returns 1000 entries |
| `Engine.listNotifications()` at cap | **77.1 µs/call** | 12,978 ops/s | JSON at cap = **103,894 bytes** |
| Cold wake: `new Engine` + `init()` (initialized store, Home) | **0.431 µs** | 2,322,041 ops/s | CPU floor only; real wake adds isolate start + SQLite reads |
| First-ever `init()` (empty store) | **1.468 µs** | 681,188 ops/s | writes initial state/meta |

Store-operation counts (counting wrapper, steady state — the load-bearing numbers):

| Path | gets/event | sets/event | deletes/event |
|---|---|---|---|
| ping, unlimited budgets | 0 | **2** (state + expectation meta) | 0 |
| ping, finite budgets (sentinel Home: 1500 req/day, 100k writes/day) | 0 | **4** (+ requests & writes budget counters) | 0 |
| `alarm()` no-op | 0 | 0 | 0 |
| `getState()` steady | 0 | 0 | 0 |
| Cold-wake `init()` (Home: 1 state, 1 expectation) | **3** (`meta:initialized` + state + exp), 0 sets | | |

Run-to-run variance under concurrent load was up to ~2× on short benches
(e.g. an earlier pre-fix snapshot measured ping at 1.43 µs/op); treat ±30% as noise.

## Per-path findings

### Engine.handleEvent (`src/runtime/engine.ts` `handleEvent`, ~L440)

- Steady-state ping is 0 gets + 2 sets (unlimited) / 4 sets (finite budgets). The
  header comment (~L15) claims "3 small writes" — stale; finite-budget ping does 4.
- With finite budgets, `dayKey` (~L245) is called 6×/ping (budgetCount + bumpBudget's
  own dayKey + budgetCount-inside-bump, ×2 counters), each doing `now()` +
  `Math.floor` + a string-concat allocation. `bumpBudget` (~L264) already
  early-returns for unlimited budgets ✅.
- `setState` (~L398) allocates a `Set` for derived invalidation on **every** write,
  even with zero derived values, and `[...deps].some(...)` copies each dep-set into
  an array on every pass of the transitive loop.
- `recomputeNextAlarm` (~L686) runs on every event: allocates a `candidates` array,
  ends with `Math.min(...candidates)` (spread — also a latent RangeError risk at
  very large expectation counts), and calls `sliceActions()` (~L572) which allocates
  an array + `Set` and rescans all handlers×actions **per event** even when no slice
  actions exist.
- Interval feeding is now O(1) via precomputed `intervalByEvent` ✅.

### Engine.alarm (~L616)

- No-op cost is 0.176 µs locally with 0 store ops — good. But it scans all
  expectations, then `recomputeNextAlarm` rescans them all again, repeating
  `firedOffsets.includes(r.offsetMs)` (linear, ~L666 and ~L704) and
  `sliceActions()` (~L624). Deadline-heavy actors pay O(E·R) twice per wake,
  O(E·R²) worst-case in the includes.
- Escalation writes two journal entries + two webhook POSTs per silence alert
  (`{...n, kind:"escalate"}`), though targets are already on the first notification.

### Engine.getState / derived (~L330)

- Cache-hit path is 0.072 µs, but `getDerived` (~L339) allocates `new Set()` for the
  cycle-guard **before** the cache check inside `evalDerived`. `getState` also
  allocates the result object (necessary — caller-mutation safety) and a fresh
  `derivedByName.keys()` iterator per call.

### parseDueText (~L140)

- All date regexes execute eagerly: ISO, slash, and both month-name patterns run on
  every call regardless of which matched (month-name is computed before the
  if/else chain, ~L149). The month-name branch additionally re-matches its own
  match text 3 more times, lowercases it, and does `Object.keys(MONTHS).find(k =>
  mon.includes(k))` — an array allocation + 12 substring scans per call.
- No input length cap: cost is ~6 linear regex scans over the full payload. Fine at
  336 chars (1.19 µs); a 100 KB email body would cost ~350 µs+ (linear estimate)
  inside the 8 ms CPU budget, every email event, with no early exit.

### MemoryStore / notifications (~L91, ~L378)

- `MemoryStore.list` spreads **all** entries, filters, then sorts: O(total keys),
  not O(matching). Test/perf path only — prod uses `SqlKvStore`.
- `Engine.listNotifications()` at the 1000 cap: 77 µs CPU + 103,894-byte JSON per
  `GET /notifications` (`src/runtime/do.ts` ~L150), serializing on the
  single-threaded DO and blocking events. `SqlKvStore.list` (do.ts ~L28) re-sorts
  results that `kv.list` already returns in key order (keys are zero-padded seq).
- `notify` (~L378): 2 sets (+1 delete past cap) per notification, 2 `padStart`
  string allocations per call.

### StillActor fetch/alarm/syncAlarm (`src/runtime/do.ts`)

- Constructor (~L56): `engine.init()` (3 gets for Home; S+E+1 general) then
  `void syncAlarm()` — on every cold wake `lastSyncedAlarm === undefined`, so both
  fast paths (~L103) miss and it pays a `storage.getAlarm()` platform call.
- `syncAlarm` fast paths ✅ (unchanged deadline; at-or-before early-fire) make
  steady-state pings zero platform calls within a wake. `alarm()` correctly forces
  resync (~L158).
- `fetch` (~L138) re-parses `new URL` + `split("/").filter(Boolean)` even when the
  worker already parsed the path. The RPC path `handleStillEvent` (~L132) skips
  this ✅. Non-event GETs (state/notifications) pay double parsing.
- First-ever `init()` (~L286) reads+writes each state/exp key, then `loadCaches`
  (~L308) reads them all again — one-time S+E redundant gets, negligible but free
  to fix by seeding the cache during init.
- Cold-load reads are one `kv.get` per key (SQLite query each). A single
  `kv.list({prefix:"state:"})` / `{prefix:"exp:"}` in `loadCaches` would batch
  S+E queries into 2 calls — real cold-wake latency, invisible in MemoryStore.

### Generated worker routing (`src/compiler.ts` workerTs, ~L249)

- Routes table is now hoisted in a `WeakMap` cache ✅; event POSTs use the RPC
  fast path ✅ (no subrequest serialization, no second URL parse inside the DO).
- Remaining per-request cost on the fetch path: `new URL`, `split/filter`,
  `toLowerCase`, `decodeURIComponent` ×2, `parts.slice(2).join("/") + url.search`.
- `routeEmail` (~L258) still uses `fetch` (not RPC), buffers the **entire** message
  via `new Response(message.raw).text()`, is awaited sequentially per actor
  (~L246), and re-reads `message.raw` per actor (single-consumption stream — needs
  one `tee()` for multi-actor fan-out). Body is then copied again into the DO
  subrequest: 2 full copies of every email.

### CLI boot (`src/cli.ts`)

Measured process spawns (median of 5): `node -e ""` 18.0 ms; `cli.js` no-args
(usage error) 27.6 ms; `cli.js check examples/sentinel.still` 28.7 ms;
`cli.js build` 29.2 ms. The whole static import graph (lexer+parser+checker+
compiler, ~45 KB JS) costs ~9–10 ms over bare Node; actual check/build work on
sentinel is ~1–2 ms. Boot optimization ceiling is ~10 ms and only the usage path
could defer imports (dynamic `import()` after argv validation) — not worth the
complexity. Minor waste: `check` calls full `compile()` (~L31) and discards the
generated strings; `costReportFor` (~L197) rebuilds a full `toActorConfig` per
actor just to read `.budget`. Both are µs-scale at current program sizes.

## Ranked optimizations

Impact = expected real-world (workerd/SQLite) effect; risk = correctness risk.

1. **Batch per-event store writes into one transaction.** Finite-budget ping does
   4 `kv.put`s (state, exp meta, 2 budget counters); each is a SQLite write on
   workerd and dominates the 0.4 µs local CPU floor by orders of magnitude.
   Buffer writes in a `SqlKvStore` decorator and flush via one
   `storage.transactionSync` at end of fetch/RPC/alarm (still synchronous before
   the response → same durability window as today). Cheaper partial step: buffer
   only the two budget counters (flush every K events / day-rollover / alarm),
   cutting ping 4→2 sets. **Impact: HIGH (latency). Risk: MED** — crash before
   flush loses ≤1 event (or ≤K budget counts); never buffer across requests.
2. **Paginate `GET /notifications`; drop the redundant sort.** `?limit=` +
   cursor on `listNotifications(limit)`; remove `SqlKvStore.list`'s sort (do.ts
   ~L33) since zero-padded keys + `kv.list` order are already sorted. Cuts the
   104 KB / 1000-object response and its DO-blocking serialization.
   **Impact: MED. Risk: LOW.**
3. **Precompute `sliceActions()` once in the constructor** (engine ~L572; called
   from `alarm` ~L624 and `recomputeNextAlarm` ~L690 — i.e. every event/wake).
   Same pattern as `intervalByEvent`. Also precompute `stateName` Set +
   first-deadline ref for `applyParseDue` (~L588, currently `states.some` ×≤4 +
   `expectations.find` per email). **Impact: MED for handler-rich actors,
   LOW for sentinel. Risk: LOW.**
4. **Short-circuit `parseDueText` regexes.** Run slash only if no ISO, month-name
   only if neither matched; hoist regex literals to module constants; parse the
   month branch from capture groups directly (`MONTHS[word.toLowerCase()]`)
   instead of re-matching + `Object.keys().find(includes)`. Estimated ISO-email
   1.19 µs → ~0.7–0.9 µs (−30–40%). Add a length cap / early budget in
   `applyParseDue` for oversized mail. **Impact: MED on email-heavy actors.
   Risk: LOW** (same outputs; needs regression tests on date formats).
5. **Cold-wake: batch cache load + skip redundant alarm sync.**
   `loadCaches` via 2 `kv.list({prefix})` calls instead of S+E `kv.get`s; persist
   `meta:nextAlarmAt` (written only when the alarm actually changes, ~rare)
   stamped with a config hash, so constructor can compare without `getAlarm()`.
   **Impact: MED on hibernation-churn workloads. Risk: MED** — stale persisted
   alarm after deploy/config change = missed/late alarm until next event;
   the hash stamp bounds this to next-event repair. Alternative accepted-risk
   option: skip constructor sync entirely and rely on platform alarm persistence
   + repair-on-next-event (loses repair of a background sync lost to eviction).
6. **Derived fast paths.** Check `derivedCache` before allocating the visiting
   `Set` in `getDerived`; precompute `derivedNames[]` in ctor; precompute
   reverse transitive closure `field → derived[]` for `setState` invalidation
   (removes per-write `Set` + per-pass `[...deps]` copies; early-return when no
   derived). **Impact: LOW–MED (only derived-heavy actors). Risk: LOW.**
7. **`recomputeNextAlarm` scalar min + merge into `alarm()`'s scan.** Replace
   `candidates[]` + `Math.min(...candidates)` with a running min; let `alarm()`
   compute next-alarm during its existing expectation loop instead of rescanning.
   Keep a `Set` alongside persisted `firedOffsets[]` (rebuild at load) to make
   reminder checks O(1). **Impact: LOW (alarm no-op 0.176 µs). Risk: LOW**
   (scalar min), LOW–MED (meta Set — keep serialized shape unchanged).
8. **Thread one captured `now` through budget ops.** `handleEvent` already
   captures `now` once; `dayKey` ignores it. Pass dayIndex/prefix in, cache both
   counter prefixes per day. Saves ~5 `now()`+concat per finite ping.
   **Impact: LOW (noise vs SQLite). Risk: LOW.**
9. **Worker email fan-out via RPC + tee.** `routeEmail`: `message.raw.tee()` once,
   `handleStillEvent` instead of fetch subrequest, parallel awaits across actor
   bindings. One body copy instead of 2–3, latency = max not sum.
   **Impact: MED for multi-actor email apps, LOW otherwise. Risk: MED**
   (stream semantics, ordering changes).
10. **Share constructor indexes across instances** (`WeakMap<ActorConfig, indexes>`
    for handlersByTrigger/derivedDeps/intervalByEvent). Per-instance copies are
    ~KB each; matters only with many instances per isolate.
    **Impact: LOW (memory). Risk: LOW.**
11. **`MemoryStore.list` prefix-index** (test harness only): track keys per
    prefix or sort once on insert. **Impact: LOW (prod unaffected). Risk: LOW.**

Also fix the stale header comment (engine ~L15, "3 small writes" → 2 unlimited /
4 finite) and the cost report: `estimatedWritesPerDay` (compiler ~L189) counts
only state writes, underestimating real DO storage writes by 2–4× (sentinel Home
reports 1440/day; actual = 5760/day at finite budgets).

## Memory & boot analysis

Dist sizes (`wc -c`, current snapshot):

| File | Bytes |
|---|---|
| `dist/src/runtime/engine.js` | 23,982 |
| `dist/src/runtime/do.js` | 4,020 |
| **runtime total** | **28,002** |
| `dist/src/parser.js` | 16,970 |
| `dist/src/compiler.js` | 10,600 |
| `dist/src/checker.js` | 6,135 |
| `dist/src/lexer.js` | 5,063 |
| `dist/src/cli.js` | 4,962 |
| `dist/src/index.js` + `ast.js` | 466 |
| **all dist JS** | **72,198** |

Generated sentinel app: `src/actors.ts` 2,029 + `src/index.ts` 2,436 + runtime
28,002 = 32,467 B pre-bundle. esbuild bundle (`--external:cloudflare:workers`):
**25,370 B unminified, 15,196 B minified, 5,323 B gzip-min** — tree-shaking drops
the unused `WriteBatcher`/`Slicer` exports from the worker bundle. Code size is
irrelevant vs Workers limits; isolate startup parse is ∝ bundle, so minified
deploy (~15 KB/actor-app) is already near-optimal for this runtime size. The
engine's 24 KB unminified (comments preserved by tsc) is only paid until
esbuild/wrangler minifies — no action needed.

Per-DO-instance memory: `stateCache` (S entries), `metaCache` (E objects),
`budgetCache` (grows 2 keys/day for the wake's lifetime, never evicted —
a months-long wake leaks ~120 tiny entries/year; resets on hibernation),
`derivedCache` (≤D), handler/derived index copies (finding #10), and
`sliceCache` holding full split-payload item arrays per in-flight slice
(also persisted to the store — payload duplicated in memory + SQLite).
Notification journal is storage-bounded by the cap (finding below), not RAM,
except transiently during `listNotifications`.

CLI boot: ~35% of wall time is Node itself (18 ms); the full compiler graph adds
~10 ms; useful work on sentinel ~1–2 ms. No boot optimization available is worth
more than ~10 ms, and only on the usage-error path. CLI is not a latency path.

## Correctness-vs-speed tradeoffs (explicit)

- **Alarm sync skipping** (do.ts ~L103): the at-or-before fast path lets the
  platform alarm fire early; `alarm()` rechecks due-ness engine-side and
  reschedules exactly, so correctness is preserved at the cost of ≤1 extra DO
  wake per early fire. Cold wakes cannot use it (`lastSyncedAlarm` undefined),
  hence finding #5's tradeoff: every wake pays `getAlarm()`, or we accept a
  stale-alarm window bounded by the next event.
- **Notification retention cap = 1000** (engine ~L160/L387): storage and list
  cost are bounded; history beyond 1000 notifications/instance is silently
  dropped oldest-first (one `delete` per overflow `notify`). Lowering the cap
  trades audit history for list latency — pagination (finding #2) is strictly
  better than lowering.
- **Write-through vs buffering**: current write-through is durability-first and
  is the right default for state/meta. Buffering is safe for budget counters
  (undercount window ≤ flush interval; enforcement becomes approximate) and —
  if flushed synchronously before each response via one transaction — for
  everything else (finding #1). An *unflushed* buffer (the existing
  `WriteBatcher`, engine ~L719) risks losing the last ping's freshness across
  eviction → possible false silence alert on wake (mitigated only if the
  sentinel's `lastAt` survives elsewhere; it doesn't). Never buffer across
  requests without a flush-on-response guarantee.
- **`getState` freshness**: returning a fresh object per call (0.072 µs) is the
  mutation-safe contract; a cached-object fast path would corrupt engine state
  if any caller mutated the result. Keep.
- **CPU guardrail** is wall-clock (`Date.now` deltas), advisory only; under a
  fake/contended clock it can misfire — it only ever logs, never rejects.

## Already addressed during this audit (main agent, concurrent)

✅ `intervalByEvent` O(1) expectation feeding · ✅ unlimited-budget `bumpBudget`
early-return (ping 4→2 sets) · ✅ `syncAlarm` at-or-before fast path + forced
resync on alarm · ✅ RPC `handleStillEvent` + worker routes `WeakMap` cache.

## Reproduce

```bash
npm run build && node scripts/perf-audit.mjs   # prints JSON
```

## Post-audit addendum (main agent, same day)

Implemented after the audit snapshot:

- ✅ **#1 partial (counters buffered):** budget counters live in memory,
  persisted every 100 bumps or on alarm flush (`flushCounters`). Finite-budget
  ping: 4 sets → **2 sets** (state + expectation meta). Remaining per-event
  writes are synchronous KV puts with no intervening awaits, which the
  platform already coalesces into one atomic submission.
- ✅ **#2 pagination:** `listNotifications(limit, offset)` + `?limit=&offset=`
  route (default 100); `SqlKvStore.list` sort removed (kv.list is ordered),
  limit pushed into the kv.list call.
- ✅ **#3 precomputed indexes:** `sliceActions` precomputed in constructor;
  later generalized to a `WeakMap<ActorConfig, EngineIndexes>` shared across
  instances in the isolate (#10).
- ✅ **#4 lazy `parseDueText`:** sequential short-circuit date parsing,
  capture-group month lookup, 20k-char scan cap. ISO email: 1.19µs → ~0.58µs.
- ✅ **#5 partial (batched cold load):** `loadCaches` uses two prefix lists
  instead of S+E point gets. Persisted-alarm-hash skip deliberately **not**
  adopted (MED risk, bounded benefit; constructor `getAlarm()` remains).
- ✅ **#6 derived fast paths:** cache check before cycle-guard allocation;
  zero-derived early return in `setState` invalidation.
- ✅ **#7 scalar-min** `recomputeNextAlarm` (no candidates array/spread).
- ✅ **#9 email fan-out:** stream read once, RPC dispatch, parallel
  `allSettled` across actor bindings in generated workers.
- ✅ Cost report now counts expectation-meta writes (Home: 1440 → 2880/day).
- ✅ Header comment corrected (2 writes steady-state).

Post-fix harness numbers (same rig): ping **0.289 µs/op (3.46M ops/s)**,
alarm no-op **0.141 µs**, `getState` derived-hit **0.063 µs**,
`parseDueText` ISO **0.581 µs**.

Deliberately not adopted: single-blob store layout (halves row writes again
but complicates the store contract and blob grows with journal size —
platform write coalescing already bounds disk flush cost); persisted
next-alarm hash (#5 second half); `MemoryStore` prefix index (test-only).
