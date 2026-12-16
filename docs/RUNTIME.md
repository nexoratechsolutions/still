# Runtime: async hooks, concurrency, and cold wake

Characterization of the `drainHooks` change (commit `8a7c81c`, "awaitable
hooks"): `Engine.callCustom` tracks returned promises in `pendingHooks`
(`src/runtime/engine.ts:333-341`), `drainHooks()` awaits them
(`engine.ts:343-349`), and the DO adapter awaits the drain before
flush/response on the event path (`src/runtime/do-base.ts:173`) and before
flush/rearm on the alarm path (`do-base.ts:214-231`).

Snapshot: 2026-12-12 ~20:27 UTC. The tree was being edited concurrently
during this audit: `SerialChain` (`engine.ts:225`, wired at
`do-base.ts:135` and `do-base.ts:211`) landed mid-audit and is noted where
relevant; all line references are to this snapshot and will drift.
Bench: `scripts/hook-bench.mjs` against `dist/` built from the
pre-`SerialChain` tree (the `SerialChain` diff does not touch
`handleEvent`/`drainHooks` semantics). Reproduce with
`npm run build && node scripts/hook-bench.mjs` (prints JSON only, ~2s).

Method caveats: Engine driven directly, fake clock for engine `now()`,
real `setTimeout`/promises for hook latency. Timings are local Node
(v22.24.0, linux/x64) floors plus simulated hook sleeps — on workerd each
storage op is a SQLite op and dominates. Storage **counts** are exact
(deterministic probes and a counting KV); platform interleaving claims are
traced from code, not exercised in workerd. Serialized-DO sections process
a pre-submitted queue strictly one unit of work at a time, mirroring the
adapter contract (`handleEvent → await drainHooks → flush → respond`).

## Findings at a glance

1. **P0 — the drain is a no-op in the real DO adapter.** The wrapper at
   `do-base.ts:48-50` calls the subclass hook without returning its
   promise, so `callCustom` sees `undefined`, `pendingHooks` stays empty,
   and both adapter drains (`do-base.ts:173`, `:219`) return immediately.
   Measured replica: drain returns in 0.033ms against a 25ms hook;
   a rejecting hook surfaces as `unhandledRejection`, never as the
   adapter's `{ok:false}` path. Engine-level tests pass because they
   inject `customAction` directly, bypassing the wrapper
   (`tests/still.test.ts:727-752`). See §5.
2. **P0 — steady cold wake computes no alarm deadline, then deletes the
   platform alarm.** `init()`'s initialized path returns before
   `recomputeNextAlarm()` (`engine.ts:440-443` vs `:456`), so
   `nextAlarmAt` is `null` after every steady cold wake (measured,
   §6.2). `syncAlarm`'s fast paths all require `next !== null`
   (`do-base.ts:91-96`), so it falls through to `getAlarm()`
   (`do-base.ts:98`) and `deleteAlarm()` (`do-base.ts:100`) on every
   cold wake that has a live platform alarm — including wakes caused by
   a pure `GET /state`. The blob-recorded `alarm:next` hint that fast
   path 3 was built for is never consulted.
3. **Added latency per event = the slowest hook, paid before the
   response.** Sync return is unchanged (~µs); drained total tracks the
   hook delay almost exactly (§1). There is no timeout, cancellation,
   or concurrency cap anywhere in the drain path.
4. **Head-of-line is linear in the slowest queued hook.** A fast event
   behind a 60ms hook completes ~59–60ms late; behind a 250ms hook,
   ~250ms late (§3). `SerialChain` (landed mid-audit) now makes this
   serialization explicit for events and alarms; it has no bound or
   timeout either, so a hung hook pins the whole chain.
5. **Slice items are launched concurrently and checkpointed before they
   settle.** A chunk launches every item synchronously
   (`engine.ts:809`), AIMD grows launches to 243 concurrent for
   chunkSize=100 (measured), the persisted index advances to 100/100
   before the drain, and a rejecting item is dropped while the slice
   still reports `complete` (§4).
6. **Ordering and accounting invert around the drain.** Actions after
   `run` execute before the async hook resumes; `recomputeNextAlarm`
   and the result object are built from pre-hook state; the CPU
   guardrail measures only the synchronous slice (measured: 0ms
   recorded, 0 cpu notifications, for a 30ms hook against an 8ms
   budget). Hooks spawned during a drain are not drained by that call.
7. **Steady cold wake is otherwise lean:** 1 physical KV get
   (`blob:main`), 0 puts/lists/deletes, for the Home-shaped config —
   plus the platform `getAlarm` in (2). The waste is concentrated in
   eager init for inputs that don't need it, the dead `alarm:next`
   fast path, and first-wake migration (§6).

## 1. Latency: `run` actions (no hook / sync / async-drained)

Same config (`on ping -> run h`), same store; only the hook differs.
`syncReturn` = time until `handleEvent()` returns (hooks launched, not
awaited). `total` = `handleEvent() + drainHooks()` (the adapter's
caller-visible time on the event path).

| Hook | Events | syncReturn median | total median | Added vs no-hook |
|---|---|---|---|---|
| none (`customAction` undefined) | 2000 | 0.001ms | 0.001ms | — |
| sync (`hits++`) | 2000 | 0.001ms | 0.001ms | 0.000ms |
| async immediate (`await Promise.resolve()`) | 400 | 0.001ms | 0.002ms | +0.001ms |
| async sleep 1ms | 60 | 0.003ms | 1.069ms | +1.068ms |
| async sleep 5ms | 36 | 0.004ms | 5.076ms | +5.075ms |
| async sleep 25ms | 36 | 0.009ms | 25.095ms | +25.094ms |

(p90 ≈ median +0.02ms on the sleep rows; timer granularity dominates.)

Reading: the drain change costs **exactly the hook's latency, added to
the response path**, and nothing when hooks are sync or absent —
`pendingHooks` stays empty and `drainHooks` early-returns
(`engine.ts:344`). The sync/body split is the whole story: everything
before the drain is µs-scale engine work; everything after is hook time
the caller now waits for.

Multiple hooks in one event wait for the **max**, not the sum:
3 hooks × 20ms each drain in 20.111ms median (sync return 0.013ms,
maxInFlight 3, 45/45 completed), because `drainHooks` splices all
pending promises and `Promise.allSettled`s them (`engine.ts:345-346`).
`callCustom` launches each hook synchronously during the action loop
(`engine.ts:335-341`, `:702`), so hooks in one event are always
concurrent — there is no mode in which they run sequentially.

## 2. Slice items

`slice 100 run processLine`, payloads of `line-0…line-N`. First-chunk
numbers are the event invocation; continuations run through
`engine.alarm()` + drain, as the adapter does.

| Scenario | Items | Invocations | First chunk: sync return | First chunk: drained | Sync hook bodies done inline | Max launched in flight | Total job wall | Slice-store sets |
|---|---|---|---|---|---|---|---|---|
| sync hook | 1000 | 6 | 0.540ms | 0.584ms | 100/100 | 243* | 1.44ms | 67 |
| async immediate | 1000 | 6 | 0.198ms | 0.249ms | 0/100 | 243 | 1.21ms | 67 |
| async sleep 1ms/item | 1000 | 6 | 0.308ms | 1.567ms | 0/100 | 243 | 8.65ms | 67 |
| async sleep 5ms/item | 200 | 2 | 0.130ms | 5.335ms | 0/100 | 100 | 10.66ms | 15 |

\* For sync hooks "in flight" counts unsettled wrapper promises at the
launch loop; the user bodies themselves completed inline (100/100).
For async hooks the same number is real concurrent downstream work.

Consequences:

- **Concurrency inside a chunk is unbounded and grows.** `stepSlice`
  launches every item in the chunk in one synchronous loop
  (`engine.ts:808-813`); AIMD growth (`engine.ts:818`, cap 4× at
  `:805`) takes chunk 5 to ~244 items for a configured chunk of 100 —
  i.e. up to 244 concurrent hook promises (bindings calls, fetches,
  connections) per invocation, with completion order nondeterministic.
  Any `engine.setField` writes from hooks race last-writer-wins by
  completion order, not item order.
- **Chunk wall time ≈ one hook latency, not items × latency** — the
  parallel-launch design amortizes hook I/O across the chunk. A 5ms/item
  hook finishes a 100-item chunk in 5.3ms, not 500ms. This is the flip
  side of the unbounded-concurrency point above.
- **Slice persistence is not free:** 67 slice-key sets per 1000-item
  job (initial set + a checkpoint every 16 items at `engine.ts:810-813`
  + a final set per chunk, all immediate non-blob puts — `slice:` is
  not a blob prefix, `blobstore.ts:32`). ~1 set per 15 items.

### Slice rejection drops the item (measured)

100 items, chunk 100, hook throws on `line-42` after an await:

| Observation | Value |
|---|---|
| Persisted slice index **before** drain | 100/100, `done` pending |
| Successful hook completions | 99 |
| Persisted index after failed drain | 100, `done=true` |
| Items marked processed but failed | 1 (`line-42`) |
| `stats.slicesCompleted` | 1 (incremented synchronously, `engine.ts:825`) |
| Drain error | `item 42 boom` (surfaced only at drain) |

`stepSlice` checkpoints `st.index = i + 1` during the launch loop and
persists the final index/done synchronously (`engine.ts:810-823`), i.e.
**before any hook settles**. A rejection therefore cannot rewind: the
adapter's alarm retry (`do-base.ts:222-233`) resumes at the persisted
index and the failed item is silently skipped, while the
`slice … complete (100 items)` notification already fired
(`engine.ts:826`). Pre-change, a sync hook throw aborted the loop
mid-chunk with the index at the last checkpoint — retryable. The drain
change quietly downgraded async slice items from at-least-once to
at-most-once.

## 3. Head-of-line under serialized execution

Queue submitted all at t=0; each unit runs
`handleEvent → drainHooks` to completion before the next starts
(the adapter contract; `SerialChain` now enforces this ordering at
`do-base.ts:135`/`:211`). Completion times are ms from submission.

Slow hook first — `[60, 0, 0, 0, 0]`ms hook delays:

| Event | Hook delay | Queue wait (start) | Completion |
|---|---|---|---|
| 0 | 60ms | 0.0 | 60.2 |
| 1 | 0ms | 60.2 | 61.3 |
| 2 | 0ms | 61.3 | 62.4 |
| 3 | 0ms | 62.4 | 63.5 |
| 4 | 0ms | 63.5 | 64.5 |

Controls: fast-only queue completes at 1.09/2.17/3.26/4.34/5.37ms
(~1.08ms/event is the local `sleep(0)` timer floor, not engine work);
slow-last `[0,0,0,0,60]` completes the fast events by 4.3ms and the
slow one at 64.5ms; a parallel reference (separate engines, **not**
DO-legal) completes the fast events at ~1.4ms while the slow one runs.

Head-of-line cost, measured as completion delta for the first fast
event behind the slow one:

| Slow hook ahead | Fast event completion (queued) | Same event, no slow hook ahead | HOL extra |
|---|---|---|---|
| 60ms | 61.3ms | ~2.2ms | **≈59–60ms** |
| 250ms | 251.6ms | ~1.1ms | **≈250ms** |

There is no timeout to bound this: `drainHooks` is a bare
`Promise.allSettled` (`engine.ts:346`). A hook that never settles
never returns the event response, never flushes the blob
(`do-base.ts:175`/`220` are after the drain), and — via `SerialChain`
— never releases the next queued event/alarm. Note the chain also has
no queue bound (`engine.ts:225-235`): while one hook hangs, every
arriving RPC is retained in the promise chain.

Pre-`SerialChain` note: without the chain, the same await opened the
DO input gate to interleaving (the class comment at `engine.ts:216-224`
states this platform behavior) — the failure mode was overtaking/late
writes racing the next event rather than queueing. Either way, hook
latency was previously fire-and-forget (invisible to callers, lossy);
now it is either serialized blocking (timed, §1/§3) or, due to §5,
still fire-and-forget in production.

## 4. Semantics around the drain

Deterministic probes (orderings are exact, not sampled):

- **Action ordering inverts.** For `on ping -> run h; log "after-run"`
  with an async hook, the recorded order is
  `hook-start → notify:after-run → handleEvent-returned → hook-resumed → after-drain`.
  Actions after `run` run before the hook's post-await continuation,
  and the hook observes their state writes. The result object and
  `recomputeNextAlarm()` are likewise built before the hook resumes
  (`engine.ts:723-724`): an async hook's `setField` writes land after
  the alarm deadline for this event was computed, so `syncAlarm` sees
  pre-hook state until the next unit of work.
- **Rejection is partial-application.** `handleEvent` returns
  `{ok:true}` and later sync actions (`mark done` probe:
  `done=true` before drain) are already persisted when the drain
  throws. The adapter converts the drain rejection to
  `{ok:false, error}` (`do-base.ts:169-178`), so callers see an error
  for an event whose sync effects are durable. At Engine level this
  works as coded; in the real adapter it is unreachable (§5).
- **Drain snapshot misses hooks spawned during the drain.**
  `drainHooks` splices `pendingHooks` once (`engine.ts:345`); a hook
  that (reentrantly) fires another event while draining launches hooks
  into the fresh array. Measured: inner hook not done after the first
  drain, done after a second. The adapter drains exactly once per
  unit of work (`do-base.ts:173`, `:219`), so nested hook work can
  float past the flush.
- **CPU guardrail blindness.** Elapsed/`maxEventWallMs`/the cpu
  notification are computed from the synchronous slice only
  (`engine.ts:713-723`), before any drain. Measured with a real clock:
  30ms hook against `budget cpu 8ms` → sync return 0.027ms,
  `stats.maxEventWallMs` 0ms, **0** cpu-exceeded notifications,
  drained total 30.2ms. The budget's wall-clock approximation
  (SPEC §Budgets) now misses the dominant term for async hooks.
- **Alarm path delays rearm.** `alarmInner` runs
  `engine.alarm() → drain → flush → syncAlarm` awaiting each step
  (`do-base.ts:214-236`): hook latency postpones both the blob flush
  and the platform rearm. The catch/retry branch
  (`do-base.ts:221-233`, rearm at +1s) only triggers on settle/reject —
  a hung hook hangs the alarm invocation itself.

## 5. P0: the DO adapter never forwards the hook promise

`src/runtime/do-base.ts:48-50` (snapshot):

```ts
customAction: (name, payload) => {
  this.customAction(name, payload);   // return value discarded
},
```

and the base signature is still sync (`do-base.ts:65`,
`protected customAction(...): void`, comment at `:63` "Synchronous in
v1; async work should be fire-and-forget or a webhook" — stale since
`8a7c81c`). An async subclass override (the pattern in
`scripts/e2e-bindings-live.sh:31`) therefore reaches `callCustom`
(`engine.ts:335-341`) as `undefined`: no thenable, nothing pushed,
`drainHooks()` is a no-op at `do-base.ts:173` and `:219`. The bench
replicates this wrapper shape verbatim at Engine level (the real
module imports `cloudflare:workers`, unavailable in Node):

| Probe (25ms async hook via do-base-shaped wrapper) | Result |
|---|---|
| Drain return time | 0.033ms |
| Hook completions at drain return | 0 |
| Hook completions 40ms later | 1 (ran fire-and-forget) |
| Rejecting hook: drain error | `null` (not surfaced) |
| Rejecting hook: `unhandledRejection` | captured: "adapter hook boom" |

Consequences in production today: async hook latency is **not** added
to responses (§1/§3 describe the intended design, not current prod
behavior); hook errors become unhandled rejections instead of
`{ok:false}`; and hook `setField` writes made after the adapter's
flush (`do-base.ts:175`) sit in the `BlobKvStore` buffer
(`blobstore.ts:75-77`) unflushed until some later unit of work —
lost entirely if the DO is evicted first. The bindings-live probe
passes because its isolate stays warm across a 3s sleep and a `GET
/state` then reads the in-memory cache; a hibernation in between
would lose the writes. Fixing §7-P1 will make §1/§3 suddenly real for
existing async hooks — the timeout/cap proposals below should land
with or before it.

## 6. Cold-wake audit (`do-base.ts` constructor / init / syncAlarm / fetch)

Constructor sequence (`do-base.ts:37-55`): `super()` → read static
config → `new BlobKvStore` (`blobstore.ts:41`, zero eager ops; blob
loads lazily at `:47-60`) → `new Engine` (`engine.ts:354-372`; index
maps come from a per-isolate `WeakMap` cache — CPU only, built once
per isolate, 0 storage) → `engine.init()` → `blobStore.flush()`
→ `void this.syncAlarm()` (floating promise, **not** registered with
`waitUntil`, unlike `syncAlarmInBackground` at `do-base.ts:115-120`).
This all runs before the first input of the wake — fetch, RPC, or
alarm — including inputs that need no state at all.

### 6.1 Every storage op on cold wake, counted

Measured with a counting KV under the real `BlobKvStore` + `Engine`
constructor sequence (`scripts/hook-bench.mjs` §6). Home-shaped config
(1 state, 1 interval expectation, no slices); formulas generalize with
S = #states, E = #expectations, L = #slice triggers.

Fresh wake (empty storage, first-ever init):

| Step | Logical BlobKvStore ops | Physical KV ops | Lines |
|---|---|---|---|
| `init` meta check | 1 get | 1 get `blob:main` + 1 legacy get (miss falls through) | `engine.ts:440` → `blobstore.ts:50,72` |
| Seed states | S gets, ≤S buffered sets | S legacy gets (blob miss, non-authoritative) | `engine.ts:445` |
| Seed expectations | E gets, ≤E buffered sets | E legacy gets | `engine.ts:448-453` |
| `meta:initialized` set | 1 buffered set | 0 until flush | `engine.ts:454` |
| `loadCaches` | 2 lists (`state:`, `exp:`) | 2 lists (non-authoritative: KV scan) | `engine.ts:465,470` → `blobstore.ts:92` |
| `recomputeNextAlarm` | #slice gets (`slice:` point gets) | #slice KV gets (non-blob prefix) | `engine.ts:456,977-987,748-754` |
| Constructor `flush()` | — | 5 lists (state/exp/meta/alarm/budget migration scan) + 1 put `blob:main` + L deletes of legacy rows | `blobstore.ts:117-138` |
| **Measured total (S=1,E=1,L=0)** | gets 3, sets 3, lists 2 | **gets 4, puts 1, lists 7, deletes 0** | |

Steady cold wake (authoritative blob, already initialized — the
hibernation case):

| Step | Logical BlobKvStore ops | Physical KV ops | Lines |
|---|---|---|---|
| `init` meta check | 1 get | 1 get `blob:main` (whole blob parsed; authoritative hit, no legacy get) | `engine.ts:440` → `blobstore.ts:50,69-70` |
| `loadCaches` | 2 lists | 0 (authoritative: KV list skipped; merges/sorts the in-memory blob twice, once per prefix) | `engine.ts:465,470` → `blobstore.ts:91-98,105` |
| `recomputeNextAlarm` | — not called on this path (§6.2) | 0 | `engine.ts:440-443` |
| Constructor `flush()` | — | 0 (buffer empty → early return) | `blobstore.ts:117` |
| `syncAlarm()` (platform, not KV) | — | `getAlarm` ×1; `deleteAlarm` ×1 if a platform alarm exists (§6.2); else-branch `setAlarm` unreachable when `next===null` | `do-base.ts:81-111` |
| **Measured total** | gets 1, sets 0, lists 2 | **gets 1, puts 0, lists 0, deletes 0** (+1 platform `getAlarm`) | |

A pending-slice steady wake measures identically (gets 1, lists 2
logical; 1 physical get) — its #slice point gets are deferred to the
first event/alarm `recomputeNextAlarm` (§6.3), because init skipped
the recompute.

Unnecessary or misplaced work on cold wake, in order of consequence:

1. **`getAlarm` (+ possible `deleteAlarm`) on every steady wake** —
   entirely caused by the null `nextAlarmAt` (§6.2). The intended
   zero-op path (blob `alarm:next` match, `do-base.ts:93-96`) is dead
   code on this path.
2. **Full eager init for `GET /notifications` wakes.** Init loads and
   parses the whole blob and merges/sorts it twice (`loadCaches`
   lists, `blobstore.ts:95-107`), then the handler lists notifications
   anyway — none of the loaded state/meta is read. Same waste, minus
   the list, for any wake whose input turns out to be a state read of a
   derived-only actor, etc. Init is unconditional in the constructor
   (`do-base.ts:52`); nothing is lazy.
3. **Blob parse/merge cost grows monotonically.** `loadBlob` parses
   the entire `blob:main` JSON on first blob access
   (`blobstore.ts:50`); every `list()` on a blob prefix re-merges the
   full blob map and sorts (`blobstore.ts:95-107`). The blob
   accumulates `budget:YYYY-MM-DD:*` keys forever — counters are
   written per day (`engine.ts:417-429`, flushed every 100 bumps or on
   alarm) and old days are never pruned. ~3 small keys/day, unbounded.
4. **First-wake migration is paid by whatever input arrives first**
   (5 prefix lists + 1 put + per-legacy-row deletes,
   `blobstore.ts:121-134`) — one-time per DO, acceptable, but it is on
   the constructor path, so a first `GET` pays it too.
5. **`void syncAlarm()` floats.** It is not `waitUntil`-registered
   (`do-base.ts:54` vs `:115-120`), so on a wake that hibernates
   immediately (pure GET), the pending `getAlarm`/`deleteAlarm` may be
   dropped mid-flight — nondeterministic whether the §6.2 deletion
   lands.

Not waste: constructor `flush()` on steady wakes (0 ops, early
return), index-map sharing across instances in an isolate, and the
deferred budget-counter loads (`budgetCount` lazy get,
`engine.ts:399-410`, blob-hit = 0 physical once loaded).

### 6.2 The null-deadline trace (measured)

`init()` initialized path: `loadCaches(); return;`
(`engine.ts:440-443`). `recomputeNextAlarm()` — the only writer of
`nextAlarmAt` besides its field initializer (`engine.ts:313`, `:1020`)
— runs only on the first-init path (`engine.ts:456`) and at the end
of `handleEvent`/`alarm`. Measured after a steady cold wake (Home
config, blob contains `alarm:next = T0+600000`):

| Value after `init()` | Measured |
|---|---|
| `engine.nextAlarmAt` | `null` |
| `engine.recomputeNextAlarm()` (manual) | `1767226200000` = T0+600000 ✓ |
| `blobStore.get("alarm:next")` | `1767226200000` (correct, unused) |
| Pending-slice wake: `nextAlarmAt` / recompute | `null` / `T0` (ASAP) — the slice continuation alarm is exactly what gets deleted |

`syncAlarm` then evaluates, with `lastSyncedAlarm === undefined` and
`next === null`: fast path 1 (`:91`, `undefined === null` false),
fast path 2 (`:92`, requires `next !== null`), fast path 3 (`:93`,
requires `next !== null`; the blob get is short-circuited, never
consulted). Falls to `getAlarm()` (`:98`); if the platform holds the
correct alarm from before hibernation, `current !== null` and
`next === null` → `deleteAlarm()` (`:100`). The comment's self-heal
argument (`do-base.ts:107-110`, "re-synced on the next event/wake")
does not cover the silence-watch case: with no further events, no
further wake is scheduled — the expectation that exists precisely to
fire during silence never fires. A subsequent event re-arms via
`handleEvent`'s recompute, masking the bug in ping-driven tests.
This needs a workerd e2e (hibernate → wake via GET → advance past
deadline → expect alert) to confirm platform interleaving of the
constructor's floating promise; the Engine-level inputs above are
measured facts.

### 6.3 Per-input ops beyond the constructor (steady warm caches)

| Path | Storage ops | Lines |
|---|---|---|
| POST event (`fetch` → `handleStillEvent`) | Stream read, 0 storage (`stream.ts:12-29`, cap-enforced). Workflow-slice probe: CPU scan of handlers, 0 storage. `maybeAiParse`: 0 in base build. `handleEvent`: lazy budget gets (≤1/kind/wake, blob-hit = 0 physical); per slice trigger first-touch 1 physical `slice:` get; slice sets per §2; per notification 1 physical `notif:` put (immediate, non-blob) + buffered seq set. Drain: 0. `flush()`: 1 put if dirty else 0. `syncAlarmInBackground`: fast-path 0 platform ops when synced, else `getAlarm` (+`setAlarm` if changed), via `waitUntil` so response isn't blocked. | `do-base.ts:184-196,138-180`; `engine.ts:624-632,748-754,543-548` |
| GET state | 0 beyond constructor (caches loaded; derived eval is CPU-only) — but pays full constructor init + §6.2 hazard for a read. | `do-base.ts:199-201`; `engine.ts:484-490` |
| GET notifications | 1 physical list returning **all** retained `notif:` rows (limit is not pushed to KV: `BlobKvStore.list` passes only prefix/startAfter, `blobstore.ts:92`, sorts everything at `:105-107`, engine slices in memory at `engine.ts:538-540`). Plus full constructor init waste (§6.1.2). | `do-base.ts:202-205` |
| Alarm | Constructor costs as above (its floating `syncAlarm` races this handler's drain at awaits). `engine.alarm()`: slice continuations (launch §2), `flushCounters` (≤1 buffered set per dirty counter kind), recompute (slice gets if cold). Drain delays flush (`:220`) and rearm; success path awaits `syncAlarm` (`:235`) — fast path 3 can hit here since `engine.alarm()` recomputed `nextAlarmAt` (`engine.ts:970`), otherwise `getAlarm`+`setAlarm`. Failure path: flush + awaited `setAlarm(now+1000)` (`:228`). | `do-base.ts:210-236` |
| AreaWatch (adjacent DO) | Constructor eagerly loads 2 keys (`members`, `notifications`) on every wake (`do-base.ts:262-263`); every ping RPC does a `members` put + awaited `getAlarm` in `scheduleNext` before returning (`:276-294`) — no cached-alarm fast path like the main actor. Only quorum actors pay this. | `do-base.ts:252-294` |

## 7. Proposals, ranked by impact / risk

No source changes are made by this audit; items are ordered by
impact-per-risk. §1/§3 latencies become production-real the moment
P1 lands, so P3/P4 should land with or immediately after it.

| # | Proposal | Impact | Risk | Refs |
|---|---|---|---|---|
| P1 | Forward the hook promise in the DO wrapper; widen base signature to `void \| Promise<void>` | Critical (makes the shipped drain feature work at all) | Low code risk; **behavioral**: async hooks begin blocking responses — ship with P3/P4 | `do-base.ts:48-50,:65` |
| P2 | Recompute `nextAlarmAt` on the initialized init path (or compute it in `syncAlarm` before the fast paths); never `deleteAlarm` a cold wake's assumed-null deadline | Critical (silence/deadline alarms survive hibernation; revives fast path 3, removing per-wake `getAlarm`) | Low. Adds #slice point gets to slice-actor cold wakes — same gets the first event pays today; interact with P7 lazy init | `engine.ts:440-443`; `do-base.ts:91-100` |
| P3 | Hook timeout in `drainHooks` (option, e.g. `hookTimeoutMs`; race the batch, treat timeout as rejection so flush/rearm proceed) | High: bounds §3 HOL, alarm rearm delay, and `SerialChain` pinning | Medium: timed-out hooks keep running floaters — pair with a flush-generation guard or document; needs fake-timer tests | `engine.ts:343-349`; `do-base.ts:173,219-236` |
| P4 | Slice success-gated checkpointing: tag pending hooks with item index; persist only the settled-success prefix (rewind to first failure on drain error); move `slicesCompleted`/complete-notify to after a successful drain | High: restores at-least-once for async slice items; completion notification becomes truthful | Medium: out-of-order completion may replay succeeded items after the failed one (document as at-least-once duplicates); `pendingHooks` becomes indexed | `engine.ts:333,808-826` |
| P5 | Drain until empty (bounded loop in `drainHooks`) | Medium: hooks spawned during a drain are awaited by the same call | Low: bound iterations (e.g. 8) to avoid a hook that perpetually respawns work | `engine.ts:345-349` |
| P6 | Concurrency cap on hook launches (semaphore in `callCustom`/`stepSlice`, default e.g. 32, configurable) | Medium-high: bounds downstream connection/memory pressure (243 measured); makes slice wall time predictable (`ceil(chunk/cap) × latency`) | Medium: serializes cheap async hooks; throughput trade-off must be tunable; sync hooks unaffected | `engine.ts:335-341,808-813` |
| P7 | Constructor diet: register constructor `syncAlarm` via `waitUntil` as `syncAlarmInBackground` does; defer `init()` until an input needs state (skip entirely for notifications-only wakes); push `limit` into the KV list for notifications | Medium: removes §6.1.2/§6.1.5 waste and the per-wake `getAlarm` once P2 lands; notifications GET becomes O(limit) | Low–medium: lazy init must be airtight across event/alarm/state paths (single `ensureInit` funnel); notifications pagination needs newest-first addressing on seq keys | `do-base.ts:52-54,115-120,202-205`; `engine.ts:537-540`; `blobstore.ts:85-108` |
| P8 | Include drained time in CPU accounting: `drainHooks` returns/records batch duration; update `maxEventWallMs` and the cpu notice after the drain | Medium-low: restores the budget guardrail's meaning for async hooks (advisory only today) | Low: additive stats/notification timing change | `engine.ts:713-723,343-349` |
| P9 | Optional `drainMode: "await" \| "background"` engine option; background mode drains+flushes under `waitUntil` and responds immediately | Medium for latency-sensitive best-effort hooks (analytics-style): removes §1 cost + HOL | Medium-high: durability window (flush after response; hibernation can still lose writes if `waitUntil` is cut), error surfacing lost — opt-in per actor only | `engine.ts:177-203`; `do-base.ts:169-180` |
| P10 | Prune stale `budget:` day keys from the blob on alarm flush; fix stale comments/docs (`DESIGN.md` "hooks are synchronous fire-and-forget", `do-base.ts:63`, RPC "no serialization" comment at `do-base.ts:131-133`) | Low: bounds blob growth (~3 keys/day forever); keeps docs truthful post-change | Low/none | `blobstore.ts:32,116-138`; `engine.ts:425-435` |

Sequencing note: P1 without P3/P4 converts today's silent-loss
behavior into silent-blocking behavior (hung hooks pin events, alarms,
and the chain). P1+P2 are one-line-class fixes and should land
together; P3/P4 are the safety net that makes P1 shippable.

## 8. Limitations

- All timings are local Node with simulated sleeps; real hook latency
  (bindings/AI/fetch on workerd) and SQLite op costs will dominate and
  widen every gap in §1/§3 proportionally. Counts and orderings are
  platform-independent.
- The serialized-queue simulation assumes the adapter contract.
  `SerialChain` (landed mid-audit) enforces it for events/alarms; its
  own queueing costs (unbounded chain retention, no timeout) are
  traced from code (`engine.ts:225-235`), not separately benched.
- The §6.2 alarm-deletion trace is proven at Engine level (inputs)
  plus code reading (decision). The interleaving of the constructor's
  floating `syncAlarm` against the first input on workerd is not
  exercised here; a hibernation e2e is the confirming test.
- The §5 wrapper probe replicates `do-base.ts:48-50` verbatim at
  Engine level because the real module needs `cloudflare:workers`;
  the compiled artifact (`dist/src/runtime/do-base.js:26-28` at audit
  start) shows the identical discarded return.
- Bench numbers vary ±timer jitter between runs (observed HOL extras
  59.1–60.2ms for the same 60ms setup); medians above are from the
  recorded run shipped in the session, reproducible via the command
  in the header.
