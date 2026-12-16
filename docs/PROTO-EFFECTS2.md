# Still — prototype 2: compiler-generated durable effects for queue sends

Date: 2026-12-12. Builds on [PROTO-DURABLE.md](PROTO-DURABLE.md) (effect
journaling verdict: journal alone is not exactly-once; the triple is
intent × stable key × downstream dedupe). Prototype:
`scripts/proto-effects2.mjs` (runs green, exits 0, one JSON object;
assertions throw on failure). Real `Engine`/`BlobKvStore`/`MemoryStore`
from `dist/` (`npm run build` first).

**Question.** Generalize the shipped durable-webhook pattern into
compiler-generated durable effects for queue sends: record intent
(actor-local seq) *before* sending → send with a stable effect id
embedded → mark done; replay pending intents on wake/alarm/event; and
make generated queue *consumer* actors dedupe automatically (persisted
seen-effect-id set, bounded FIFO window) so handler processing is
effectively-once within the window. Does it beat (a) naive current
Still and (b) honest hand-written TS, under the pre-registered win bar?

**One-line answer.** **Conditional winner — the keyed design passes
every gate** (crash scenarios dup-processed=0, lost=0, 2.02
producer sets/effect incl. crash-after-every-effect, consumer ≤1
row/delivery, hand-written needs a 44-line counted floor per app vs 0
new user lines). **The unkeyed transparent-only variant is rejected**:
producer re-invocation after replay allocates a fresh fx and duplicates
48× — a stable logical key is load-bearing, so shipping requires the
key API plus slice/notification auto-key plumbing (§3, §7).

## Evidence tags

| Tag | Meaning |
|---|---|
| `[ML]` | Measured by `scripts/proto-effects2.mjs`, N=48 logical effects/scenario, this rig. |
| `[CODE]` | Read directly in `src/` for this prototype. |
| `[DOC]` | Primary vendor/project docs fetched for this document. |
| `[PROJ]` | Arithmetic/estimate from stated assumptions; not measured. |

---

## 1. What exists today (verified, with one correction)

- **There is no `send` language action.** SPEC grammar has no queue-send
  action; Still expressions have no object literals, so a first-class
  `send queue(JOBS) {...}` action cannot even express today's payloads.
  Producers call the escape-hatch API from hooks:
  `await this.bindings.queue("JOBS").send({instance:"inbox", job:1})`
  (`examples/queue.still:4`, `SPEC.md:170`) →
  `StillBindings.queue()` in `src/runtime/bindings.ts:221-238`, a thin
  passthrough (`binding.send(message)`), *no journal, no id, no fx*.
  `sendBatch` wraps `{body}` and calls once. `[CODE]`
- **Consumers are generated in the Worker, not the DO.**
  `src/compiler.ts:526-547` emits `queue(batch)` routing each message
  to `stub.handleStillEvent("queue", payload)`, extracts `instance`
  from `body.instance` (default `"default"`), payload =
  `JSON.stringify(body.body)` if a `body` field exists else the whole
  body; `{ok:false}` → `message.retry()`, thrown error → whole-batch
  redelivery, successes acked per-message; DLQ after platform max
  retries (`SPEC.md:163-175`, wrangler `max_batch_size: 10`). `[CODE]`
- **The webhook pattern to generalize** (`src/runtime/do-base.ts`):
  `Engine.notify()` assigns monotonic `seq` (`engine.ts:606-616`,
  journal rows `notif:<zero-padded seq>`, retention cap 1000, cursor
  `meta:notifSeq`); `dispatchNotification` fire-and-forgets the POST
  and advances blob-persisted `meta:webhookCursor` on success
  (`do-base.ts:113-135`); `replayPendingWebhooks` scans
  `notificationsAfter(cursor)` and replays in order, stopping at first
  failure (`do-base.ts:138-166`), invoked from ctor (`:69`), after
  every event (`:271`) and in `alarmInner` (`:313`). Two properties to
  copy: replay triggers are *wake points*, never polling, and the
  expensive-path scan is skipped when the cursor is current (`:146`).
  `[CODE]`
- **Storage substrate constraint** (`blobstore.ts:32`): `state:/exp:/
  meta:/alarm:/budget:` keys are buffered into one `blob:main` row per
  unit of work and *lost on hard kill if unflushed*. Any effect intent
  must use a pass-through prefix (immediate `kv.put`) or force a flush
  before sending. The design below uses `fxintent:main` (pass-through)
  for producer intents and deliberately uses a blob key (`meta:fxSeen`)
  for the consumer seen-set, where buffering is the atomicity feature
  (§3.3). `[CODE]`

## 2. Measured results

N=48. Producer: real `Engine` per wake, `customAction` hook inside
`handleEvent`, fresh `Engine`+`BlobKvStore` over the same counting sink
per wake (hard kill = unflushed blob lost; sink clones values to
simulate DO serialization). Consumer: real `Engine`, handler
`state.jobs += 1` via `setField` (the `examples/queue.still` shape).
Crash injector fires **once per logical effect** at the stated
boundary. Full JSON: `node scripts/proto-effects2.mjs`.

| Scenario | Dup processed | Lost | Raw sends (redundant) | Handler attempts / deliveries (deduped) | Producer sets (per effect) / gets / lists | Consumer sets (per delivery) / gets | jobsNow |
|---|---|---|---|---|---|---|---|
| durable no-crash | 0 | 0 | 48 (0) | 48 / 48 (0) | 97 (2.02) / 97 / 7 | 48 (1.000) / 1 | 48 |
| durable crash-after-send→before-done | 0 | 0 | 96 (48) | 48 / 96 (48) | 97 (2.02) / 194 / 9 | 48 (0.500) / 1 | 48 |
| durable crash-after-intent→before-send | 0 | 0 | 48 (0) | 48 / 48 (0) | 97 (2.02) / 194 / 9 | 48 (1.000) / 1 | 48 |
| durable producer-restart pure replay wake | 0 | 0 | 96 (48) | 48 / 96 (48) | 97 (2.02) / 194 / 9 | 48 (0.500) / 1 | 48 |
| durable duplicate delivery (each ×2) | 0 | 0 | 48 (0) | 48 / 96 (48) | 97 (2.02) / 97 / 7 | 48 (0.500) / 1 | 48 |
| durable consumer restart (seen persists) | 0 | 0 | 48 (0) | 48 / 72 (24) | 97 (2.02) / 97 / 7 | 48 (0.667) / 2 | 48 |
| durable consumer crash-before-flush | 0 | 0 | 48 (0) | **49** / 49 (0) | 97 (2.02) / 97 / 7 | 48 (0.980) / 2 | 48 |
| durable window eviction (W=8 probe) | **1** | 0 | 48 (0) | 49 / 50 (1) | 97 (2.02) / 97 / 7 | 49 (0.980) / 1 | 49 |
| service transport, duplicate delivery | 0 | 0 | 48 (0) | 48 / 96 (48) | 97 (2.02) / 97 / 7 | 48 (0.500) / 1 | 48 |
| naive no-crash (control) | 0 | 0 | 48 (0) | 48 / 48 (0) | 48 (1.00) / 50 / 7 | 48 (1.000) / 0 | 48 |
| naive crash-after-send | **48** | 0 | 96 (48) | 96 / 96 (0) | 48 (1.00) / 100 / 9 | 96 (1.000) / 0 | 96 |
| naive duplicate delivery | **48** | 0 | 48 (0) | 96 / 96 (0) | 48 (1.00) / 50 / 7 | 96 (1.000) / 0 | 96 |
| hand-written crash + duplicate | 0 | 0 | 96 (48) | 48 / 192 (144) | 144 (**3.00**) / 48 / 192 | 48 (0.250) / 192 | — |
| **durable UNKEYED re-invoke after crash** | **48** | 0 | 144 (48) | 96 / 144 (48) | 193 (**4.02**) / 194 / 9 | 96 (0.667) / 1 | 96 |

Reading the table (negatives first):

1. **Crash-after-send is fixed by intent+replay+consumer-dedupe
   (dup 48→0), at zero reduction in raw sends.** Every effect is sent
   twice (96 raw, 48 redundant); the journal converts harmful
   duplicates into harmless repeats absorbed by fx dedupe at the
   consumer — exactly the PROTO-DURABLE finding, now end-to-end
   through a queue-shaped consumer. A pay-per-call queue still sees
   the resend.
2. **Crash-after-intent loses nothing** (contrast PROTO-DURABLE b3
   assume-done lost=16): replay *sends* the pending intent because
   the intent row carries the body. Raw sends stay 48.
3. **Replay-on-wake needs no work event.** The pure-wake scenario
   crashes one wake after send, then a fresh wake with *no* produce
   event replays the pending intent (`pureWakeReplayed=1`;
   interleaved crash scenario: 48 wake-replays total). In the
   per-send flow pending-at-wake is normally the single in-flight
   effect because each send is awaited serially; replay cost is
   O(pending), here 1 get for the intent row per wake.
4. **Consumer crash-before-flush: attempts 49 > committed 48.**
   Handler state + seen-mark commit atomically in one blob flush, so
   *committed* processing is exactly-once (dup=0, jobsNow=48) — but
   the crashed attempt ran the handler code once. If the handler
   performs a non-idempotent *external* effect mid-handler (a fetch,
   a raw binding call), that external effect can duplicate. The
   effectively-once claim in §4 is scoped accordingly.
5. **Window eviction reprocesses (dup=1).** With a deliberately tiny
   W=8, redelivering the evicted fx0 after 47 newer messages runs the
   handler again; the freshest fx47 is still deduped. This is the
   documented at-least-once fallback, not a bug (§3.3).
6. **Unkeyed re-invocation duplicates (dup=48, 4.02 sets/effect).**
   If producer logic re-calls `send` for the same logical work after
   crash+replay *without* a stable logical key, a new seq/fx is
   allocated and the consumer dutifully processes a "new" effect.
   This is the load-bearing negative result; §3.2 is the fix.
7. **Row accounting.** Durable producer = 97 sets = 96 intent sets
   (2/effect: allocate+intent, done) + 1 one-time blob-init flush on
   the first successful wake → steady-state tends to 2.00/effect,
   *unchanged under crash-after-every-effect* because crashed wakes
   write only the pass-through intent row. Naive costs 1.00/effect
   (cursor blob flush) and buys 48 duplicates. Hand-written costs
   3.00/effect (seq-counter, pending, done — replay done-marks
   included) plus 192 list-scans (reads are ~1000× cheaper than
   writes in SQLite-DO billing [PROJ from PROTO-DURABLE §5], so sets
   are the meter that matters). Consumer durable = 48 sets for 48
   processed = exactly the naive consumer's 48: the seen-mark rides
   the handler's own blob flush, **marginal +0 rows/message** for a
   state-writing handler (1.000/delivery worst case here, 0.500 when
   half the deliveries dedupe, 0 for deduped deliveries). Gets are
   cold-wake worst case (fresh wake per effect in the sim): durable
   producer 97 steady / 194 crash; a warm isolate caches the intent
   row and blob, amortizing gets toward 0.

## 3. Semantics spec (the proposed shipping design)

### 3.1 Language surface: transparent, zero new syntax

No grammar change. Producer code today —

```ts
await this.bindings.queue("JOBS").send({ instance: "inbox", job: 1 });
```

— keeps its shape and gains journal+fx semantics when the bindings
variant wires `DurableFx` into `StillBindings` (§6). Two additions:

- **Optional key:** `send(body, { key })` / `sendBatch(bodies, { keys })`.
  Backward-compatible second argument. Required for re-execution
  safety (§3.2); auto-key contexts cover the two generated paths
  (slice items, notifications) without user code.
- **Envelope:** object bodies spread + `__stillFx: fx` (overwriting any
  user `__stillFx` — reserved field, documented); non-object bodies
  wrap as `{body, __stillFx: fx}`. Existing generated-Worker extraction
  is preserved: `instance` routing from top-level `body.instance`,
  payload from `body.body ?? whole-body`, with `__stillFx` stripped
  before stringify so handlers never see it. Messages produced
  *outside* Still carry no fx → dedupe bypassed, exactly today's
  semantics. `[PROJ from CODE compiler.ts:530-532]`

`sendBatch` (spec extension, not separately measured): one intent-row
put appends all pending entries, one platform `sendBatch` with
per-message envelopes, crashes at the same boundary replay the whole
remaining pending set in one `sendBatch`, one done put → 2 sets/batch.

### 3.2 Producer algorithm and the logical key

Intent row (pass-through key `fxintent:main`, single writer = the
DO's serial chain, 1 get/wake cached in memory):

```json
{"v":1,"inc":"<128-bit hex>","nextSeq":0,
 "pending":[{"fx":"...","seq":0,"body":{...},"logicalKey":"job:0"}],
 "done":[{"fx":"...","logicalKey":"job:0"}]}
```

`send(body, {key})`: if `key` hits `done` → return existing fx, no
send; if it hits `pending` → send that entry, mark done. Else
allocate `seq=nextSeq++`, append pending, **put row (set 1 — allocation
and intent record are the same durable write; this is why the design
fits 2 sets/effect where per-effect keys + a separate counter cost
3)**, `transport.send(envelope)`, remove pending + push done (FIFO
cap, default 1024), **put row (set 2)**.

Where keys come from, in priority order:

1. Explicit `{key}` from hook code that knows the logical work id
   (the measured hand/durable drivers pass `job:${i}`).
2. **Slice auto-key (required follow-up, §6):** `Engine.stepSlice`
   already knows payload hash + item index; context
   `slice:<hash>:<index>` must reach `send` during the item's hook.
   This closes the ≤15-item slice-checkpoint replay window for queue
   sends. Async-context plumbing (capture at hook entry; ALS if
   verified on workerd) is a gating implementation risk — see §7.
3. **Notification auto-key:** sends made from `onNotify(n)` use
   `notif:<n.seq>` (unique per journaled notification).

Unkeyed `send()` still protects the in-call send→done window (replay
resends the same fx) and consumers still dedupe redeliveries — but
producer *re-execution* (event redelivery to the producer, slice
checkpoint replay) without a key duplicates, measured 48× above.
**Ship rule: no effectively-once claim for unkeyed calls under
re-execution.**

Replay triggers (mirroring webhooks, chained — not fire-and-forget):
on ctor wake, before/around event handling, and on alarm, through
the same `SerialChain` (webhook replay can race via an in-flight set;
pending-removal cannot). Replay stops at the first transport failure,
leaves the rest pending, and arms an alarm ~1s out (existing
`alarmInner` rearm pattern); pending-count folds into do-base's
`syncAlarm` minimum alongside `engine.nextAlarmAt`. If transport
send *throws* (binding error) the entry stays pending — distinct
from the crash-after-send ambiguity, where replay correctness relies
on the consumer dedupe, not on knowing whether the first send landed.

### 3.3 Consumer algorithm and window

New optional third parameter on the DO entrypoint —
`handleStillEvent(trigger, payload, fx?)` — do-base wrapper:

1. `fx` present and in seen-set → return `{ok:true, deduped:true}`
   (generated Worker acks; no handler run, no flush, 0 sets).
2. Run handler normally (budget rejection `{ok:false}` → no insert →
   Worker `retry()`, redelivery re-evaluates cleanly).
3. On success only (after `drainHooks`), append fx to `meta:fxSeen`
   `{ids:[...]}` in the **same blob epoch** as handler state writes,
   flush once, then return ok → ack.
4. Thrown hook: no insert (existing catch-flush behavior and
   whole-batch redelivery caveat from SPEC apply unchanged).

Window: FIFO count-based, default **1024** ids (sim used 128; eviction
probe used 8), `shift()` eviction, persisted inside the existing
`blob:main` row (~40–80 KB at 1,024 ids `[PROJ]`). Sizing rule: the
window must cover the maximum plausible redelivery/re-invocation
horizon for one consumer instance (queue retry delays × throughput,
producer replay duplicates, slice reprocessing). **After the window
slides, a redelivery is processed again — at-least-once fallback,
documented, measured dup=1 at W=8.** No time-based expiry in v1
(count is deterministic and testable; time expiry needs a clock policy
for hibernated DOs).

### 3.4 Effect id format and collisions

`fx = sfx1.<actor>.<instance>.<inc>.<seq>` (`instance`
percent-encoded; actor is an identifier). `inc` is generated once when
the intent row is first created (128-bit random hex, persisted *in*
the row), `seq` is the row's monotonic counter.

| Situation | Collision? |
|---|---|
| Normal operation, restarts, redeploys (storage preserved) | No — seq never reused while the row lives; replay/re-invocation reuse the *same* fx by design. |
| Storage wiped, same instance name reused, undead queue messages remain | New `inc` makes fx distinct w.p. ~1−2⁻¹²⁸ `[PROJ]`; residual risk is a wiped producer *and* replaying its row from backup with same inc — keyed done-window also resets, treat backups as a new incarnation. |
| Two producer instances / renamed actor | Instance/actor segments differ; also separate DO storage. |
| `seq` overflow | Decimal counter; 2⁵³ sends is not a reachable horizon. |
| Forged `__stillFx` from a non-Still producer on the same queue | Consumer dedupes → could suppress a handler run. Trust boundary = queue write access, same as today for forged `instance` routing. Documented. |
| Same fx sent to two queues/consumers | Seq+inc unique per producer DO; seen-set is per consumer DO, so cross-queue reuse is harmless unless both queues route to the same consumer instance — still correct (same logical effect). |

## 4. Guarantees we may honestly claim

| Claim | Verdict |
|---|---|
| At-least-once queue *delivery* | Unchanged, platform-guaranteed `[DOC]`; durable producer adds at-least-once *send* across producer crashes (pending replay, no loss measured in any crash scenario incl. after-intent). |
| Effectively-once *committed handler processing* within the seen-window, for handlers whose effects commit in the actor's blob epoch | **Yes** — measured dup-processed=0 across producer crash (before/after send), duplicate delivery, consumer restart, consumer pre-flush crash, for keyed sends. |
| Effectively-once for *external* non-idempotent effects inside the handler | **No** — pre-flush crash re-attempts (attempts 49 vs committed 48 measured). Such effects need their own journal+key+dedupe downstream (PROTO-DURABLE triple), recursively. |
| Exactly-once delivery or processing, unbounded | **No.** Bounded windows (producer done-logicalKey cap and consumer seen cap, both default 1024) degrade to at-least-once after eviction (measured). |
| Producer re-execution safety | **Only with a stable logical key** (explicit or slice/notif auto-key). Unkeyed re-invocation measured dup=48. |
| Service calls | Same journal applies to any transport; receiver must dedupe on fx (header for fetch service bindings, fx arg for Still-to-Still RPC). The service scenario here is a transport-swap demo reusing queue-shaped consumer logic — not independent evidence about external services. `bindings.service()` passthrough is unchanged in v1. |

Approved product wording: *"Still queue sends are durable: intents are
journaled before sending and replayed after crashes, and Still
consumers dedupe by effect id — handler processing is effectively-once
within a bounded window (default 1,024 effects). Delivery remains
at-least-once; effects outside actor state need downstream dedupe."*

## 5. Hand-written comparison

The hand-written model in the script is executed, not hypothetical: a
`HandFx` producer (per-effect keys `hfx:<fx>`, separate `hfxseq`
counter, scan-`list` replay, existing-by-body-job re-invocation guard)
and a `HandConsumer` (single `{jobs, seen[]}` row, FIFO eviction).
It is **correct** (dup=0, lost=0 under crash + duplicate delivery) —
capability parity, as in PROTO-DURABLE. The differences are cost and
placement:

| | Hand-written (per app) | Generated durable effects |
|---|---|---|
| Counted code | **44 non-blank lines** (`HandFx`+`HandConsumer` class bodies, executed) | **0 new user lines**; shipped-once core: `DurableFx` 59 + consumer wrapper 20 (+ glue §6 ≈ 165–190 total src lines, one-time) |
| Producer sets/effect | 3.00 (counter+pending+done) | 2.02 measured (2.00 steady-state) |
| Producer reads/effect | 192 lists / 48 = 4 scans/effect + 1 get | 1 intent-row get/wake; lists only from Engine init |
| Consumer sets | 1 per processed (single-row design — credited, equally efficient) | 1 per processed but **+0 marginal** vs naive handler flush |
| Alarm/wake replay wiring | Excluded from the 44 (ctor replay call, alarm arming, Worker queue wrapper, send-wrapper integration ≈ +25–35 `[PROJ]`) | In adapter, once |

Honest framing: the *algorithm* is identical and a competent author
can copy the single-row trick (this doc publishes it). One app with
one queue pair pays ~44–79 lines by hand vs ~165–190 lines paid once
by the Still runtime for all apps. The win is amortization +
correctness-by-default (nobody forgets the alarm, the strip, or the
pass-through prefix), not a smaller algorithm. Break-even ≈ the
second app/actor/queue pair `[PROJ]`.

## 6. Exact src/ changes needed (estimate, not made here)

| File | Change | Size `[PROJ]` |
|---|---|---|
| `src/runtime/effects.ts` (new) | `DurableFx`: intent-row load/send/sendBatch/replayPending/pendingCount, envelope/strip helpers, seen-set check/insert/evict helpers | ~110–130 lines (core measured 59 for send+replay; rest is batch/types) |
| `src/runtime/bindings.ts` | `StillBindings` optional fx deps (store+identity+work-key provider); `queue().send/sendBatch` journal when deps present, legacy passthrough otherwise (standalone/tests) | ~25 lines |
| `src/runtime/do.ts`, `do-bindings.ts` | Pass deps (blob store, `ctx.id.name`, config name) | ~6 lines each |
| `src/runtime/do-base.ts` | Chained replay on ctor/event/alarm; `syncAlarm` pending minimum; `handleStillEvent(trigger,payload,fx?)` dedupe insert-after-success-before-flush; expose store/instance getters for subclasses | ~45 lines |
| `src/runtime/engine.ts` | `currentWorkKey` set in `stepSlice` (hash+index) + getter; `chargeWrites(n)` so journal rows count against the writes budget instead of bypassing it | ~20 lines |
| `src/compiler.ts` | Generated Worker `queue()`: extract `__stillFx`, strip, pass 3rd arg; stub type update | ~15 lines |
| `blobstore.ts`, parser/checker/AST | **None** (`fxintent:` is pass-through, `meta:fxSeen` is a blob key; no new syntax) | 0 |
| Follow-up (not src): SPEC text, tests incl. workerd e2e twin + `rowsWritten` instrumentation, slice-key async-context test | | ~200 lines tests/docs |

**Total ≈ 165–190 src lines.** Feature-flag interaction: lite/no-bindings
variants have no `bindings.queue()` to wrap — durable send must warn
or fall back there (compiler inference already selects a bindings
variant when `uses queue` is declared; explicit `--no-bindings` is the
escape hatch and should be documented as naive).

## 7. Comparison with Temporal / Restate / Inngest / Cloudflare Queues

- **Temporal** `[DOC]`: workflow code must be deterministic; on replay
  generated Commands are matched in sequence against Event History —
  recovery re-executes workflow code and its cost grows with history
  (<https://docs.temporal.io/workflow-definition>). Activities are
  recorded only when they return/error; crash-before-report retries
  the activity, and the docs prescribe downstream idempotency keys
  (Workflow Run ID + Activity ID), enforced by the called service,
  not by Temporal (<https://docs.temporal.io/activity-definition>).
  *Still wins:* no determinism/versioning constraint on hook code
  between crash and recovery — the intent row *carries the body*, so
  recovery never re-executes producer logic to reconstruct a send;
  recovery cost is O(state + pending), independent of completed
  history. *Still loses:* no result memoization channel, no saga.
- **Restate** `[DOC]`: journal records operation + result; replay
  skips completed steps; duplicate *requests* dedupe only when the
  client supplies a key; Virtual Objects journal state updates
  alongside steps, single-writer per key
  (<https://docs.restate.dev/foundations/key-concepts>). Restate's
  server-side journal retention is history-proportional; Still's is
  bounded windows + explicit current state — cheaper recovery, weaker
  retention. The blob-atomic seen+state commit is Still's analogue of
  Restate's "state never out of sync with execution."
- **Inngest** `[DOC]`: `step.run` saves results keyed by stable step
  IDs; verbatim: *"A step does not make an external action exactly
  once… Use an idempotency key for writes, payments, and messages"*
  (<https://www.inngest.com/docs/durable-execution/primitives>).
  Still's intent row is the send-shaped equivalent of a step record,
  with the same stated ceiling.
- **Cloudflare Queues** `[DOC]`: at-least-once delivery by default,
  duplicates expected; docs themselves recommend generating a unique
  ID per message and deduping on it downstream
  (<https://developers.cloudflare.com/queues/reference/delivery-guarantees/>).
  The consumer wrapper industrializes that advice inside the DO,
  where the dedupe state and handler state commit atomically — a
  combination a stateless queue consumer cannot offer.

## 8. Verdict against the pre-registered win bar

| Gate | Result |
|---|---|
| Crash scenarios dup-processed=0 **and** lost=0 (within window) | ✅ keyed path, all six crash/dedupe scenarios (table §2) |
| ≤2.5 producer sets/effect | ✅ 2.02 in every durable scenario incl. crash-after-every-effect |
| Consumer dedupe ≤1 row/message | ✅ ≤1.000/delivery worst case; +0 marginal vs naive for state-writing handlers; 0 for deduped deliveries |
| Hand-written materially more code | ✅ per-app marginal: 44 counted lines (floor; excl. wake/alarm/Worker wiring) vs 0 new user lines; one-time shipped ≈165–190 src lines amortized (§5 caveat applies) |
| Unkeyed transparent-only variant | ❌ **rejected**: dup-processed=48 under producer re-invocation (4.02 sets/effect) |

**Winner: the keyed durable-effects design (§3), conditional on two
gating items before it may ship as default** — (1) slice/notification
auto-key plumbing verified under async hooks (the sync-capture vs
AsyncLocalStorage question on workerd), since without it the most
common generated producer path (slice `run` hooks) is unkeyed; (2) a
workerd e2e twin confirming ≤2 journal rows/effect via
`rowsWritten` and measuring intent-row byte amplification at the
1024-entry done-cap. If gate (1) fails, fall back to explicit
`{key}`-only documentation and narrower claims (§4) — the measured
keyed machinery itself is sound either way.

Reproduce: `npm run build && node scripts/proto-effects2.mjs`
(exit 0; all scenario numbers above are its JSON output).

## Source index

**Local Still evidence** — `scripts/proto-effects2.mjs` (this
prototype), `docs/PROTO-DURABLE.md`, `SPEC.md` (queue consumers,
notifications), `src/runtime/do-base.ts` (`dispatchNotification`,
`replayPendingWebhooks`, `syncAlarm`, `alarmInner` rearm),
`src/runtime/engine.ts` (`notify` seq journal, `stepSlice`),
`src/runtime/blobstore.ts` (blob prefixes/pass-through),
`src/runtime/bindings.ts` (`queue().send/sendBatch`, `service()`),
`src/compiler.ts` (generated Worker `queue()`), `examples/queue.still`.

**Temporal** — <https://docs.temporal.io/workflow-definition> ·
<https://docs.temporal.io/activity-definition>

**Restate** — <https://docs.restate.dev/foundations/key-concepts>

**Inngest** — <https://www.inngest.com/docs/durable-execution/primitives>

**Cloudflare Queues** —
<https://developers.cloudflare.com/queues/reference/delivery-guarantees/>
