# Still — prototype: a unified durable-effects journal

Date: 2026-12-12. Companion to [RESEARCH.md](RESEARCH.md),
[RESEARCH-2.md](RESEARCH-2.md). Prototype: `scripts/proto-durable.mjs` (runs
green, prints one JSON object, assertions throw on failure).

**Question.** Before any external effect (notification send, queue send,
workflow step, binding write), the actor durably records *effect intent +
idempotency key* in its blob; on recovery it deduplicates. Does this give
Still a capability hand-written JS cannot easily match — exactly-once
*effects* vs at-least-once *delivery*?

**One-line answer.** The journal gives exactly-once effects **only as a
triple**: pre-effect intent × stable idempotency key × a downstream that
deduplicates by that key (or an operation naturally idempotent under replay).
Journal alone changes nothing measurable (scenario b2 below). And the triple
is fully implementable in hand-written JS (scenario b *is* hand-written JS) —
so the capability claim fails; what Still can honestly sell is
correctness-by-default for *generated* effects, unified with its alarm and
budget machinery. Details and negative results below.

## Evidence tags

| Tag | Meaning |
|---|---|
| `[DOC]` | Primary source fetched for this document (vendor/project docs). |
| `[ML]` | Measured locally by `scripts/proto-durable.mjs` on this rig (real `Engine`/`MemoryStore`/`BlobKvStore` from `dist/`). |
| `[PROJ]` | Arithmetic from documented rates over a stated scenario. |

---

## 1. Research synthesis: everyone journals *completions*; nobody journals away the ambiguous window

Every durable-execution system below records a step's **result after it
completes** and replays that result on recovery. The crash window between
"external effect applied" and "result recorded" is universally unprotected,
and every vendor's answer to it is the same sentence: *make the effect
idempotent under a stable key*. A pre-effect intent journal (the model under
evaluation) narrows that window's consequences but cannot close it alone —
Section 3 proves this by construction.

### Temporal — deterministic replay + heartbeat checkpoints `[DOC]`

- Workflow code must be deterministic: on replay, generated Commands are
  matched in sequence against the recorded Event History; a mismatch is a
  non-determinism error. Non-deterministic work belongs in Activities,
  which execute outside the replay path.
  <https://docs.temporal.io/workflow-definition>
- Activities are recorded in history only when they **return or error**. If
  a worker completes an activity but crashes before reporting, the activity
  is retried — Temporal's own docs name the double-charge consequence and
  prescribe idempotency keys, suggesting Workflow Run ID + Activity ID as
  the key source (consistent across retries, unique per execution).
  <https://docs.temporal.io/activity-definition>
- Long-running activities heartbeat progress (example: every 100 lines);
  heartbeat details persist to the next attempt for resume-from-checkpoint;
  heartbeat timeout should be 2–3× the interval; **the last checkpoint is
  reprocessed and must be idempotent**. This is exactly Still's slice
  checkpoint discipline (persisted index every 16 items) with a different
  constant. <https://docs.temporal.io/design-patterns/long-running-activity>

### Restate — journaled steps on virtual objects `[DOC]`

- Restate "tracks every step in a journal… records both the operation and
  its result. If your function crashes, Restate replays the journal,
  skipping completed steps." Duplicate *requests* are deduplicated when the
  client supplies an idempotency key (same result returned).
  <https://docs.restate.dev/foundations/key-concepts>
- Virtual Objects are the Still-shaped primitive: per-key state, single
  writer per key, state updates "automatically journaled" alongside steps
  so state is never out of sync with execution. Workflows run exactly-once
  per ID. <https://docs.restate.dev/foundations/services>
- Note the journal is server-side (the Restate server), and the canonical
  payment example generates the payment UUID via `ctx.rand` (itself
  journaled) and passes it to the payment API — i.e. Restate's own pattern
  for the ambiguous window is *intent key + provider dedupe*, identical to
  the model evaluated here.

### Inngest — step memoization, stated limit `[DOC]`

- `step.run` saves the returned result; on retry the saved value is returned
  without re-calling the callback. Step IDs are the cache keys and must stay
  stable. <https://www.inngest.com/docs/durable-execution/primitives>
- The docs state the limit verbatim: *"A step does not make an external
  action exactly once. If a provider accepts a request but its response is
  lost, the step can retry the action. Use an idempotency key for writes,
  payments, and messages that must not happen twice."*
  <https://www.inngest.com/docs/durable-execution/primitives>
- Inngest's own dedupe layers (event `id`, function `idempotency`
  expression) cover 24-hour windows and explicitly do **not** cover the
  external-service case: "A request can succeed before Inngest records the
  step result. A retry can then call the API again."
  <https://www.inngest.com/docs/durable-execution/guides-and-advanced/idempotency>
  Limits for reference: 1,000 steps/function, 4 MiB step results.
  <https://www.inngest.com/docs/durable-execution/primitives>

### Orleans — durable state + reminders, effects are the app's problem `[DOC]`

- Grains are virtual actors: stable identity always exists; state loads on
  activation. Persistence is **explicit**: mutate `State`, then call
  `WriteStateAsync()` when you choose; writes are protected by an opaque
  Etag (optimistic concurrency), and write failures fault back to the
  caller. <https://learn.microsoft.com/en-us/dotnet/orleans/grains/grain-persistence/>
- Reminders are persistent timer *definitions*: they survive cluster
  restarts and reactivate the grain, but "each specific occurrence with its
  specific time isn't stored… if the cluster is down when a specific
  reminder tick is due, it will be missed." Timers are the non-durable
  counterpart. <https://learn.microsoft.com/en-us/dotnet/orleans/grains/timers-and-reminders>
- Nothing in the grain model journals external effects: a grain method that
  calls an external service, then writes state, has the same
  send-then-ack window as hand-written JS. Orleans ≈ Durable Objects
  (Still already *is* this shape); the journal would be application code
  there too. <https://learn.microsoft.com/en-us/dotnet/orleans/overview>

### Penelope — ip-keyed effect log, post-effect recording `[DOC]`

Deeper than RESEARCH.md §1, from the local clone (`research/penelope/`):

- The effect log is keyed by `(ip, invocationCount)`; on resume, recorded
  values are replayed instead of re-executing (`src/vm.ts` `executeEffect`;
  the replay pool is a snapshot of entries existing *before* the run — same-ip
  effects added during the run are not replayed). Effects fall into
  categories `write` (`print`, `write_file`), `read` (`net_fetch`, `now`,
  `random_int`, `read_file`), `wait` (`wait_until`, `wait_for`)
  (`src/effects.ts`).
- Crucially, a fresh effect executes first and **then** appends its
  committed entry to the log (`state.effects.push({... status: 'committed'})`
  *after* `performWriteFile`/`performNetFetch` returns). Wait effects are
  the exception: a `pending` entry is written before pausing and promoted to
  `committed` when the external event/time arrives.
- So Penelope's guarantee ("`write_file` runs exactly once… even if resumed
  ten times", <https://github.com/airingursb/Penelope>) holds across
  **pause/snapshot boundaries** — the whole VMState incl. log is one atomic
  gzipped JSON snapshot. A hard crash *between* the effect and the next
  snapshot loses the log entry and re-executes on resume. That is safe for
  its effect set by construction: reads re-execute harmlessly (replay
  recording exists to make `now`/`random` deterministic, not to dedupe),
  and `write_file` overwrites with identical content (replay-idempotent).
  Penelope never faces a non-idempotent effect, so it never needs a
  pre-effect intent. Still's effects (webhook POST, queue send, charge)
  are precisely the non-idempotent kind Penelope's model doesn't cover.

### Cloudflare Workflows — `step.do` memoization and its ceiling `[DOC]`

- `step.do` results persist; on engine restart `run()` replays and returns
  saved results. Step **names are cache keys** and must be deterministic.
  Side effects outside steps "may be duplicated" on restart.
  <https://developers.cloudflare.com/workflows/build/rules-of-workflows/>
- The rules page's own charge-a-customer example admits the window: if the
  payment commits but the destination/step dies, the step re-runs and
  mischarges "if the above checks were not in place" — the prescribed check
  is *query the provider first* (check-then-act), a cousin of
  dedupe-by-key. Granularity guidance: minimize API calls per step because
  "the engine may have to restart, and it will start over from the beginning
  of that step." <https://developers.cloudflare.com/workflows/build/rules-of-workflows/>
- Retry defaults: limit 5, delay 10 s exponential, 10-minute per-attempt
  timeout; configurable to 10,000 attempts; `NonRetryableError` fails fast
  and runs rollback (saga) handlers in reverse step-start order.
  <https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/>
- Limits that bind Still-shaped programs: 1,024 steps/instance Free,
  10,000 default / 25,000 max Paid (`step.sleep` doesn't count toward the
  ceiling but is billable); 1 MiB non-stream step result; 100 MB / 1 GB
  persisted instance state; completed-instance retention 3 days Free /
  7 days default Paid (max 30); CPU 10 ms Free / 30 s default–5 min Paid
  per step. <https://developers.cloudflare.com/workflows/reference/limits/>
  Billing (from 2026-08-10): 500k steps/month included, then $0.80/100k
  steps `[DOC via RESEARCH-2 §1]`.
- DO alarms, for comparison: guaranteed at-least-once, exponential retries
  from 2 s up to **6 retries**, then dropped — Cloudflare advises catching
  and re-arming for indefinite retry (Still's `do-base.ts` alarmInner does
  exactly this). <https://developers.cloudflare.com/durable-objects/api/alarms/>

**Synthesis.** Temporal, Restate, Inngest, Workflows: "record completion,
replay results, and make the effect idempotent by key for the
applied-but-unrecorded window." Penelope: "record completions inside an
atomic snapshot; effects are reads or content-idempotent writes." Orleans:
"durable state and wake-ups; effects are your problem." A pre-effect intent
journal is a genuine addition to this landscape in one narrow sense: it
records *intent before* the effect, so recovery knows exactly which effect
was in flight — but as §3 shows, that knowledge alone buys nothing without
downstream dedupe. Nobody in the surveyed field claims exactly-once effects
without provider cooperation; neither should Still.

---

## 2. Still today: at-least-once delivery, three different effect semantics `[ML: src/]`

Auditing the current code paths the journal would touch:

- **Alarms / expectations.** `Engine.alarm()` marks meta *before* notifying
  (`saveExpMeta` then `notify`, `engine.ts`; deadline `firedOffsets` same
  pattern). Alarm redelivery (≤6 platform retries, or rearm-on-error in
  `do-base.ts`) therefore does not re-notify: at-most-once *notification
  generation* per expectation firing, by design.
- **Notification delivery.** `notify()` journals to DO storage and calls
  `onNotify`; the adapter's webhook dispatch is fire-and-forget
  (`void this.dispatchNotification(n)`) with errors swallowed
  (`do-base.ts`). So webhook *delivery* is best-effort/at-most-once today:
  a crash or failed POST between journaling and fetch loses the delivery
  silently, and nothing retries it. This is the weakest current link a
  journal would fix (to at-least-once delivery; exactly-once effect only if
  the receiver dedupes).
- **Queue consumers.** Per SPEC: `{ok:false}` → per-message `retry()`;
  thrown hook → whole-batch redelivery; DLQ after max retries. Effects of
  messages that succeeded earlier in the batch re-run on redelivery:
  at-least-once effects unless hooks are idempotent.
- **Slice (DO backend).** Progress checkpointed every 16 items; a kill
  reprocesses ≤15 items (`engine.ts` `stepSlice`). `run` hook effects are
  at-least-once within that window.
- **Slice (Workflows backend).** One `step.do` per chunk; completed chunks
  never re-run, a killed chunk re-runs wholesale (`workflowSlice.ts`).
  Same window, chunk-sized instead of 16-sized.
- **Storage substrate.** `BlobKvStore` coalesces `state:/exp:/meta:/alarm:/
  budget:` writes into one blob row per unit of work, flushed at end of
  event/alarm (`blobstore.ts`, `do-base.ts`) — but buffered writes are lost
  on hard kill. Any journal keyed under a blob prefix would inherit that
  loss window and silently degrade to naive semantics. Journal keys must be
  pass-through (non-blob prefix) or force a flush *before* the effect.
  The prototype's `fx:` keys are pass-through for exactly this reason.

---

## 3. Prototype and measured results

`scripts/proto-durable.mjs`: an actor must land **N=8 items × (1 notify +
1 external charge) = L=16 logical effects**. A crash injector throws
(hard-kill semantics: actor object discarded, recreated per wake; only the
durable store and external world persist) **once per effect key at the
stated boundary** — primarily *after effect execution, before ack*, per the
mission. Models:

- **(a) naive** — hand-rolled style: `send; store cursor`. No key presented;
  provider applies per call.
- **(b) journaled** — `set fx:<key>=pending; send(key); set done`. Recovery
  resumes the scan; pending intents are re-sent with the same key.
- **(b2)** journaled, but provider ignores keys (recovery: retry-pending).
- **(b3)** journaled, provider ignores keys, crash *before* effect,
  recovery: assume-done (the other policy for ambiguous pendings).
- **(c) journaled + alarm recovery** — (b) with the recovery wake armed as
  an alarm before effects (persisted `sched:recoveryAlarm`); no external
  trigger, no polling.
- **(c-engine)** (c) inside the **real** `Engine` slice path
  (`handleEvent` → chunks; fresh `Engine` per wake; `engine.alarm()`
  continuations; `BlobKvStore` over a counting KV sink; `fx:` journal in
  the hook). Crash keys match the engine effect keys; as
  `crashWakesFired: 16` attests, every boundary fired.

Metrics are defined in the script output: *duplicate effects* = applied
effects beyond the first per logical key; *redundant calls* = repeat
`send()`s for an already-sent key (absorbed by a deduping provider, harmful
otherwise); *lost effects* = logical keys never applied; *storage ops*
counted at the store/KV-sink level (on SQLite DOs each pass-through `set`
is one billed row written; blob flushes are one put each).

| Scenario | Dup. effects | Lost | Raw calls | Counter (want 8) | Sets (per effect) | Gets | Recovery wakes | Polls / ext. trigger |
|---|---|---|---|---|---|---|---|---|
| (a) naive send→ack | **16** | 0 | 32 | **16** | 16 (1.00) | 17 | 16 external retries | 0 / **needed** |
| (b) journaled, provider dedupes | 0 | 0 | 32 | 8 | 32 (2.00) | 152 | 16 external retries | 0 / **needed** |
| (b2) journaled, provider ignores key | **16** | 0 | 32 | **16** | 32 (2.00) | 152 | 16 external retries | 0 / needed |
| (b3) journaled assume-done, crash-before-effect | 0 | **16** | 0 | **0** | 32 (2.00) | 152 | 16 external retries | 0 / needed |
| (c) journaled + alarm recovery | 0 | 0 | 32 | 8 | 49 (3.06*) | 152 | 16 alarm wakes (17 armed) | 0 / none |
| (c-engine) real Engine slice+journal | 0 | 0 | 32 | 8 | 41 (2.56†) | 119 (+15 lists) | 19 alarm wakes | 0 / none |

\* (c) sets = 32 journal (2/effect) + 17 alarm-arm writes, one per wake, in
this pathological crash-after-every-effect plan. Production arms are
amortized by Still's existing `syncAlarm` quantization (unchanged-deadline
and at-or-before fast paths in `do-base.ts`), so the steady-state arm cost
per effect tends to ~0; arms are per *recovery wake*, not per effect.
† (c-engine) sets at the KV sink = 32 `fx:` pass-through puts + Engine
slice/blob overhead (payload row, slice cursor rows, blob flushes ≈ 9).
Invocations 20 vs 17 standalone: 3 extra alarm wakes are normal slice chunk
continuations (AIMD), not crashes (`crashWakesFired: 16`).

Reproduce: `node scripts/proto-durable.mjs` — JSON with per-scenario objects
plus `verdictInputs`; assertion groups guard the table (exit ≠ 0 if
any row drifts).

### Reading the table (including the negative results)

1. **(a) vs (b): the journal's win is real but conditional.** With a
   deduping provider, duplicates go 16 → 0 and the external counter is
   charged exactly once per item. Without dedupe (b2), the journal changes
   *nothing*: identical duplicates, identical counter. The pending record
   cannot distinguish "crashed before send" from "crashed after send" —
   recovery must either re-send (duplicate risk, b2) or skip (loss risk,
   b3, where *all 16* effects are lost). This is the two-generals core of
   the problem, and no amount of local journaling escapes it. Exactly-once
   effects = journal + stable key + downstream dedupe (or a replay-idempotent
   operation: same-key KV/R2 put, D1 upsert).
2. **Redundant calls are not reduced.** In the crash-after-every-effect
   plan, (b) makes the same 32 raw calls as (a); the provider absorbs 16.
   The journal converts harmful duplicates into harmless repeats — it does
   not save calls. (Origin of redundant calls in production is rarer:
   only crashes in the send→done window create them.)
3. **Storage cost is 2 writes/effect for the journal** (pending + done),
   vs 1 cursor write/effect naive — a 2× rows-written multiplier on
   effectful work, plus reads. The rescan-from-head recovery in this
   prototype costs O(L) gets per wake (152 gets for L=16 across 17 wakes);
   a persisted head/next-pending pointer cuts that to O(1) at the price of
   advancing it inside the done-mark write. Reads are ~1000× cheaper than
   writes in SQLite DO billing ($0.001/M rows read vs $1.00/M written
   `[DOC via RESEARCH-2 §3]`), so writes are the meter that matters.
   Compaction adds a third write per effect if done entries are deleted
   (deletes bill as rows written `[DOC via RESEARCH-2 §3]`); retaining a
   bounded journal (like the 1,000-entry notification cap) avoids it.
4. **(c) vs (b): identical effect metrics; liveness differs.** (b) stalls
   forever if nothing externally re-invokes the actor (no event, no queue
   redelivery). (c) arms its own recovery wake — in Still terms, pending
   journal entries join `recomputeNextAlarm()` alongside expectations and
   slices. This is a *liveness/composition* win, not a new effect
   guarantee, and it is the piece hand-written code most often forgets.
5. **(c-engine): the journal composes with the real machinery.** Inside
   `Engine` slices, a mid-chunk kill reprocesses items from the last slice
   checkpoint, but journaled effects are not re-applied (0 duplicates,
   counter exact, slice completes once). The journal closes the slice's
   ≤15-item replay window *for deduped effects* — the two mechanisms are
   complementary, not redundant: slice checkpointing bounds *work*
   reprocessing, the journal bounds *effect* reprocessing.

---

## 4. Journal vs Workflows `step.do`: where each wins

`step.do` memoization and the journal solve overlapping problems from
opposite ends. `step.do` records **completion** (result persisted when the
step returns — the Penelope/Temporal post-effect model with server-side
storage); the journal records **intent before** the effect in actor storage.

| Dimension | Journal in actor (this prototype) | Workflows `step.do` |
|---|---|---|
| Ambiguous window (effect applied, record lost) | Re-send same key; safe iff provider dedupes | Whole step re-runs; safe iff step body is idempotent / check-first `[DOC]` |
| Granularity | Per effect (intent per send) | Per step (all calls in a step re-run together) `[DOC]` |
| Where state lives | Actor blob; survives with actor, no retention expiry | Workflow instance storage; 3 d Free / 7–30 d Paid retention `[DOC]` |
| Ceilings | DO rows/day (100k Free `/day` writes); journal growth bounded by retention policy | 1,024/10k–25k steps; 1 MiB step results; 100 MB/1 GB per instance `[DOC]` |
| Retries | Alarm ≤6 platform retries, + rearm-on-error → effectively unbounded wake count, per-wake granularity | Per-step retries to 10,000, per-attempt timeouts, `NonRetryableError` `[DOC]` |
| Saga/rollback | None (hand-roll compensations as journaled effects) | Rollback handlers, reverse order `[DOC]` |
| Billing per effectful unit | 2 rows written ≈ $2/M effects Paid `[PROJ from DOC rates]` + alarm wakes | $0.80/100k steps = $8/M steps Paid `[DOC via RESEARCH-2 §1]` |
| Coupling to expectations | Native: the alert *is* an expectation firing in the same actor/serial chain | Separate instance per alert-job; completion not written back to actor state (Still's current v1 limitation) |

**Journal wins** for effects *owned by an expectation* — the notification on
silence, the reminder at a deadline, a queue send from a hook — where the
effect and the actor state must agree, state must outlive workflow
retention, and spawning a workflow instance per alert would pay step
billing/ceilings for what is one persisted intent. **Workflows wins** for
long multi-step jobs needing saga compensation, deep per-step retries with
timeouts, or results that must be memoized as values for later steps.
They compose: an actor can journal intent, delegate to a workflow, and the
workflow's steps memoize internally — but the ambiguous window then exists
at *both* layers and needs the key at both.

---

## 5. Cost accounting in Still's meters `[PROJ from DOC rates in RESEARCH-2 §3]`

- Journal writes: 2 pass-through rows per effect (pending, done) +
  amortized alarm arms. On Paid rows at $1.00/M written, that is
  $0.000002 per effect — noise. On Free (100k rows/day shared), 1,000
  notification-effects/day = 2,000 rows = 2% of the daily write quota:
  fine for notification-rate work. A hypothetical 25k-effects/day actor
  burns half the free quota on journal writes alone and must batch
  done-marks per chunk or opt out — hence the budget gate in §7.
- Reads: recovery scans are rows *read* at $0.001/M; even the prototype's
  unoptimized 152 gets per 16-effect job is economically irrelevant, but a
  head pointer is still worth it for latency.
- The naive alternative is not free either: 1 cursor row/effect, and it
  buys duplicates. The honest comparison is 2 rows + dedupe-safety vs
  1 row + duplicate effects — at notification scale the extra row is the
  cheapest correctness available.

---

## 6. Verdict

**Does the journal give Still a capability hand-written JS cannot easily
match? No.** Scenario (b) is ~15 lines of hand-written JS against a
`Map`-like store and achieves the identical measured outcome (0 duplicates,
0 losses, counter exact) — `handWrittenStandaloneMatchesJournal: true`.
Temporal activities, Restate `ctx.run`, Inngest `step.run`, and Workflows
`step.do` all document the same pattern and the same caveat in their
primary docs (§1). Exactly-once *effects* are not a Still invention and
not a platform primitive; they are a three-part composition (intent, key,
downstream dedupe) that any competent DO author can assemble.

**What adoption as Still's *default* effect model would actually buy** —
the defensible claim — is:

1. **Correctness by construction for generated effects.** Alerts/reminders
   already journal before `onNotify`; wrapping webhook dispatch in
   intent→send→done fixes today's silent at-most-once webhook loss (§2)
   without every user hand-rolling it per actor. Same for generated
   workflow delegation and binding helpers.
2. **Unified recovery.** Pending intents join `recomputeNextAlarm()` — the
   same single-alarm machinery as expectations and slices — so recovery
   needs no new timers, cron, or polling, and inherits `syncAlarm`'s
   row-quantization.
3. **Budget-denominated cost.** Journal rows charged against the actor's
   declared `writes` budget make the 2-rows-per-effect price visible in
   the cost report instead of discovered at the free-tier wall.
4. **A closed slice replay window** for deduped effects (§3, point 5),
   which neither slicing nor `step.do` chunking closes on its own.

**Where it loses / hazards (negative results, do not skip):**

- Without downstream dedupe the journal is pure overhead: +1 row/effect
  and identical duplicates (b2), or flipped into total loss under
  assume-done (b3). Still's queue binding currently passes **no**
  deduplication key to `queue.send` (`bindings.ts` send wrapper), so
  journaled queue sends are *not* exactly-once until the consumer dedupes
  on a body-carried key — the key must be designed in, not assumed.
- Redundant provider calls are unchanged; a rate-limited or
  pay-per-call provider still sees the retry.
- Journal growth/compaction, and the BlobKvStore buffering trap (§2):
  journal keys under a blob prefix lose intents on hard kill and silently
  revert to naive semantics. This is an easy generated-code bug.
- vs `step.do`: no saga, no per-step timeouts, alarm retry semantics are
  wake-level rather than step-level (§4).

---

## 7. Measurable criterion for adopting it as the default effect model

Adopt per effect kind (notification webhook, queue send, workflow create,
binding write) **only if all four gates pass**, measured — not asserted:

1. **Crash harness green on the generated path.** Crash-after-effect at
   every boundary (this prototype's (c)/(c-engine) scenarios, plus a
   workerd e2e twin): duplicateEffects = 0, lostEffects = 0, counter exact.
   The script's assertion groups are the template; re-run them against
   generated code before flipping any default.
2. **Replay-absorption test per provider.** Replaying the same
   idempotency key returns the prior result without re-applying: webhook
   receiver dedupes on the journal key (Still must emit it — e.g. an
   `fx` field/header — today it does not); KV/R2 put and D1 upsert pass
   naturally; queue send passes only with consumer-side dedupe by
   body-carried key. Any kind failing gate 2 stays documented
   at-least-once; the journal may still be emitted there for recovery
   liveness, but no exactly-once claim may be made for it.
3. **Budget fit.** Projected journal rows/day = 2 × effects/day (+ alarm
   arms per recovery wake) ≤ the actor's declared `writes` headroom after
   state/blob rows, checked in the compiler cost report. Rule of thumb
   from §5: ≤ ~1–2k effects/day is ≤2–4% of the Free write quota —
   default-on territory; above ~25k/day require opt-in done-mark batching.
4. **Liveness without external trigger.** Recovery wakes = crash count,
   polls = 0, job completes with no further events (scenario (c) asserts
   exactly this), and workerd rows-written instrumentation
   (`cursor.rowsWritten`, per RESEARCH-2 §3) confirms ≤2 journal rows per
   effect in steady state.

If gates 1–4 pass for notifications (the §2 at-most-once gap makes this
the first candidate), the honest product claim is: *"Still delivers
generated notification effects at-least-once with downstream dedupe on a
journal-issued key — exactly-once effects when the receiver dedupes"* —
a default-safety and composition win over hand-rolled JS, not a capability
hand-written JS cannot match.

---

## Source index

**Temporal** — workflow definition/determinism:
<https://docs.temporal.io/workflow-definition> · activity idempotency:
<https://docs.temporal.io/activity-definition> · long-running activity
heartbeats: <https://docs.temporal.io/design-patterns/long-running-activity>

**Restate** — key concepts/journal:
<https://docs.restate.dev/foundations/key-concepts> · services/virtual
objects: <https://docs.restate.dev/foundations/services>

**Inngest** — step primitives: <https://www.inngest.com/docs/durable-execution/primitives> ·
idempotency: <https://www.inngest.com/docs/durable-execution/guides-and-advanced/idempotency>

**Orleans** — overview: <https://learn.microsoft.com/en-us/dotnet/orleans/overview> ·
grain persistence: <https://learn.microsoft.com/en-us/dotnet/orleans/grains/grain-persistence/> ·
timers and reminders: <https://learn.microsoft.com/en-us/dotnet/orleans/grains/timers-and-reminders>

**Penelope** — <https://github.com/airingursb/Penelope> (local clone:
`research/penelope/src/vm.ts` `executeEffect`, `src/effects.ts`)

**Cloudflare** — Workflows rules: <https://developers.cloudflare.com/workflows/build/rules-of-workflows/> ·
sleeping & retrying: <https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/> ·
limits: <https://developers.cloudflare.com/workflows/reference/limits/> ·
alarms: <https://developers.cloudflare.com/durable-objects/api/alarms/>

**Local Still evidence** — `scripts/proto-durable.mjs` (this prototype),
`SPEC.md` (queue/slice/budget semantics), `docs/RESEARCH-2.md` §1/§3
(Workflows billing/limits, SQLite row billing), `src/runtime/engine.ts`
(`notify`, `alarm`, `stepSlice`), `src/runtime/do-base.ts`
(`dispatchNotification`, `syncAlarm`, alarm rearm),
`src/runtime/blobstore.ts` (blob prefixes/pass-through),
`src/runtime/workflowSlice.ts` (`step.do` chunk backend).
