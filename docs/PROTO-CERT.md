# PROTO-CERT — Can Still emit a rigorous cost certificate?

Prototype: `scripts/proto-cert.mjs` (exit 0, ~7 s, single JSON document on stdout).
Run after `npm run build` (imports `parse`, `analyze`, `toActorConfig`, `Engine`,
`BlobKvStore`, `costReportFor`, `estimateNeuronsDefault`, `phiThresholds` from
`dist/src/index.js`, `aiFallbackPayload` from `dist/src/runtime/ai.js`).

## Verdict (against the pre-registered win bar)

Pre-registered bar: **win only if bounds are SOUND on all simulated adversarial
streams AND tight (≤2×) for timer/alarm-driven counts.**

- **Soundness: PASS (conditional).** After fixing four certificate bugs that the
  validation itself found (below), every emitted per-day bound upper-bounds the
  measured per-day maximum over 30 simulated days × 6 actors × adversarial
  streams. Bounds are conditional on stated assumptions that are themselves part
  of the certificate (admitted load only; slice hooks complete chunks; neuron
  bound caps the *charged estimate*).
- **Tightness on alarm/invocation counts: PASS for interval, slice and phi
  actors; FAIL for deadline alarms.** Alarm ratios (bound ÷ adversarial-max
  actual): Sentinel **1.0084×**, Counter **1.0005×**, Slicer **1.0007×**,
  PhiWatch **1.9995×** (marginal pass), Invoice deadline alarms **8×**
  (bound 8/day vs actual max 1/day — tiny absolute magnitude, honestly loose).
- **Partial result overall.** The core claim — static, whole-program alarm and
  invocation bounds tight enough to prove plan fit — is met for the workloads
  Still is built for (silence watches, counters, slices). Notification and some
  rows-written bounds are sound but 2–7× loose because component maxima are not
  co-attainable in one day. The demo program as budgeted does **not** fit the
  free plan at bound (nor, for one actor, at healthy rates — §5), which is
  exactly the kind of build-time answer a certificate should give.

Validation found and the prototype fixed four genuine certificate bugs
(counted here as evidence the method works, not hidden):

1. **Invoice accepted-events bound was 30/day** (actual 100/day): the certifier
   used *maximum* parse-due writes (2) as the *minimum* writes/event when
   deriving a writes-budget event cap. Parse-due legitimately writes 0 on
   mismatch. Fixed: min-writes counts only guaranteed `set`/`mark` actions.
2. **Invoice notification/rows bounds were `null`**: `e.reminders` is an array;
   the code multiplied by the array, producing `NaN` (serialised as `null`).
   Fixed to `.length` (bound 3 notifications/day, 224 rows/day).
3. **Slicer rows-read bound was 8,702 vs actual 8,900**: the completing alarm
   reloads cursor+payload after `stepSlice` evicts the in-memory payload
   (`engine.ts` `sliceCache.delete`), +2 reads/job. Fixed: `2·chunks+2` gets/job.
4. **Rows bounds ignored rejected attempts** (QueueWorker day-1: bound 5,002
   reads vs actual 6,000): rejected units still wake the DO. Fixed by making
   rows bounds formulas in *offered* attempts (+≤1 read and ≤1 written per
   offered attempt beyond the accepted bound), headline-evaluated at
   offered = accepted bound, and validated at actual offered maxima.

## 1. Platform facts (verified against primary docs, 2026-12-12)

| Dimension | Workers Free | Workers Paid (included; then price) | Source |
|---|---|---|---|
| Worker requests | 100,000/day | 10M/month; $0.30/M beyond | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| DO requests (incl. **alarm invocations**, RPC sessions, HTTP) | 100,000/day | 1M/month; $0.15/M | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| DO SQLite rows read | 5,000,000/day | 25B/month; $0.001/M | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| DO SQLite rows written | 100,000/day | 50M/month; $1.00/M | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| Queues standard operations | 10,000/day | 1M/month; $0.40/M | [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/) |
| Workers AI neurons | 10,000/day free alloc (exceeding fails) | 10,000/day free, then $0.011/1,000 | [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) |
| Workflows steps | 3,000/day | 500k/month; $0.80/100k | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) (not exercised by this program) |

Billing mechanics that the bound rules rely on (same DO pricing page):
KV-style `get/put/delete/list` on SQLite DOs bill as rows read/written;
**each `setAlarm()` is one row written; deletes count as rows written**;
alarm invocations count as DO requests. Queues: one operation per 64 KB
written/read/deleted, ~3 ops per normally delivered message, each retry adds
a read, DLQ delivery adds a write (Queues pricing page). Workers AI:
llama-3.1-8b-instruct-fp8-fast costs 4,119 neurons/M input tokens and
34,868/M output tokens (Workers AI pricing page) — the rates `ai.ts` already
uses for its pre-call estimate.

Certificates must be parameterised by these numbers (they change): the
prototype pins a `PLAN_LIMITS` object with `asOf` and source URLs in its JSON
output rather than fetching at build time.

## 2. Bound rules per declaration kind

All bounds are **per actor-instance per UTC day**, for **admitted load**
(accepted events ≤ declared budgets). App totals scale by an assumed instance
count (Sentinel×10, Invoice×5, others×1 in the prototype).

| Declaration | Quantity | Bound rule |
|---|---|---|
| `budget requests R/day` (+ writes gate) | accepted events/day `E` | `E = min(R, floor(writes/minGuaranteedWritesPerEvent))` over finite budgets; `∞` if none finite |
| `on ping -> state.x = …` (ping-counter) | events, logical writes, DO invocations | events `≤ E`; logical writes/event = static `set/mark` census (parse-due ∈ [0,2]); writes/day also capped by the writes budget itself |
| `expect evt every P else alert after A` (fixed interval) | alarm firings/day | `min(perBase, twoGap)`: per-base `stages·(E+1) + DAY/A + 1 + 4`; two-gap `⌊2·DAY/g⌋ + 4`, `g = min(suspect, A−suspect, A)` |
| `expect … suspect phi/alert phi` | alarm firings/day | per-base only: `2·(E+1) + DAY/A + 1 + 4` (no static time gap exists — F6) |
| `expect cond by due else remind […]` (parse-due-set due) | alarm firings/day | `R + 3` (useful ≤ reminders R/day since `firedOffsets` never resets; useless later-chain ≤2/day because parse-due dates are day-granular; +1 slack) |
| `slice C run hook` | chunks/job, alarms/day | AIMD replication of `stepSlice` (want starts at C, ×1.25 per completed chunk, cap 4C): `chunks(N,C)`; alarms = jobs·(chunks−1), jobs ≤ E; parameterised by assumed max items/job, plus an absolute bound at the 8 MiB payload cap |
| `slice …` rows | rows written/job | 1 payload put + checkpoints every 16 items + 1 cursor put/chunk: `1 + ceil(N/16) + chunks + 1`; completions/supersessions ≤1 notification each |
| `on queue(JOBS)` | queue ops/day | `3·min(offered,E) + 7·max(0, offered−E)` (7 = write + initial read + 3 retry reads + delete + DLQ write) |
| `parse-due` + neuron budget | neurons/day, AI calls/day | charged neurons ≤ budget (hard pre-call gate in `spendNeurons`); calls ≤ `floor(budget / minEstimate)` with `minEstimate = estimateNeuronsDefault("") = 2` |
| derived values | cost | 0 platform rows on the event path (memoised recompute only on read; reads of `/state` are out of scope, F5) |
| platform rows (all actors) | rows written/day | blob ≤ units (1/unit) + setAlarm rows (≤ alarms + slice jobs [+ due-changing events if generic deadline] + 2) + 2·notifications (put + eviction delete) + slice rows + AI-cache puts |
| platform rows (cold wake) | rows read/day | 1 blob get/unit + slice cursor/payload gets (`2·chunks+2`/job) + AI-cache gets; headline at offered = E (§validation bug 4) |
| expected (healthy cadence) | events/day, alarms/day | events = `DAY/everyMs` per fed expectation; alarms ≈ `DAY/(minStage − everyMs)` for fixed intervals (keep-early spacing) |

**Why the two interval bounds are sound (sketch).** The DO adapter keeps an
existing platform alarm that is ≤ the engine's next deadline (`syncAlarm`
keep-early, `do-base.ts`), so healthy actors still pay useless firings.
*Per-base generation:* each base (creation, then each fed event) has one
suspect deadline and one alert deadline in the platform queue generation;
a base superseded by a newer ping before its suspect deadline generates at
most that one (useless) firing instead of its stages, so stages fired for a
base plus useless firings generated by it ≤ number of stages. Refires after
an alert are spaced `A` apart globally ⇒ ≤ `DAY/A + 1`. *Two-gap:* between
consecutive platform firings, either the base is unchanged (gap ≥ smallest
stage gap `g`) or the next firing is a deadline of a base newer than the
previous firing, making every two consecutive gaps sum to ≥ `g`; hence
≤ `2·DAY/g + 4` firings/day. `min()` of two sound bounds is sound.

**Worked AIMD example.** `slice 100` with N=10,000: chunk sizes
100, 125, 156, 195, 243, 303, 378, 400, 400… ⇒ **29 invocations/job**
(static replication and simulation agree exactly; the no-growth bound would
be ⌈10000/100⌉ = 100). At the 8 MiB body cap (max 8,388,608 one-byte-line
items) the same recurrence gives 20,975 chunks/job — emitted as the absolute
bound so the assumption is never hidden.

## 3. Measured soundness / tightness (30 simulated days per actor)

Method: real `Engine` + real `BlobKvStore` over a counting KV, cold engine per
unit of work (worst-case reads), fake clock starting today 00:00 UTC (F3),
platform alarm keep-early model after `do-base.ts`. Streams per actor combine
healthy-cadence days, silence days, and adversarial days (1 ms bursts to the
budget cap, grid streams at half the alarm stage spacing, ping-pair cycles,
an adaptive retrain-gated phi stream, AI-fallback floods). `actualMax` =
maximum over per-day buckets. Queue ops and `setAlarm` rows are *modelled*
from the pricing docs (flagged in the JSON); everything else is measured
engine/store activity.

| Actor | Metric | Bound/day | Actual max/day (worst day) | Ratio |
|---|---|---|---|---|
| Sentinel (1m/suspect3m/alert10m, E=1500) | accepted | 1,500 | 1,500 (d8 burst) | 1.0000 |
| | alarms | 966 | 958 (d6 grid) | **1.0084** |
| | DO invocations | 2,466 | 2,160 (d1) | 1.1417 |
| | rows written | 7,290 | 2,881 (d0) | 2.5304 |
| | rows read | 2,466 | 2,160 (d1) | 1.1417 |
| | notifications | 1,928 | 429 (d7 cycles) | 4.4942 |
| Counter (1s/10s, E=100k) | accepted | 100,000 | 100,000 (d5 burst) | 1.0000 |
| | alarms | 17,286 | 17,278 (d4 grid) | **1.0005** |
| | DO invocations | 117,286 | 108,641 (d5) | 1.0796 |
| | rows written | 203,710 | 143,174 (d5) | 1.4228 |
| | rows read | 117,286 | 108,641 (d5) | 1.0796 |
| | notifications | 34,568 | 8,641 (d3 silent) | 4.0005 |
| Slicer (chunk 100, E=100 jobs) | accepted (jobs) | 100 | 100 (d1) | 1.0000 |
| | alarms (continuations) | 2,802 | 2,800 (d1) | **1.0007** |
| | chunks/day | 2,900 | 2,900 (d1) | 1.0000 |
| | rows written | 71,806 | 68,900 (d1) | 1.0422 |
| | rows read | 8,902 | 8,900 (d1) | 1.0002 |
| | notifications | 200 | 100 (d1) | 2.0000 |
| QueueWorker (E=5,000) | accepted | 5,000 | 5,000 (d1) | 1.0000 |
| | DO invocations | 5,002 | 5,000 (d1) | 1.0004 |
| | rows written | 5,006 (6,006 @6000 offered) | 5,000 (d1) | 1.0012 |
| | rows read | 5,002 (6,002 @6000 offered) | 6,000 (d1) | 1.0003 @offered |
| | queue ops (modelled) | 15,000 @offered=E (22,000 @6000) | 22,000 (d1) | 1.0000 @offered |
| Invoice (parse-due, neurons 200) | accepted | 100 | 100 (d10 AI flood) | 1.0000 |
| | alarms | 8 | 1 (d0) | **8.0000 loose** |
| | DO invocations | 108 | 100 (d10) | 1.0800 |
| | rows written | 224 (274 @150 offered) | 200 (d10) | 1.1200 |
| | neutrons charged | 200 | 200 (d10, d11) | 1.0000 |
| | AI model calls | 100 | 100/day | 1.0000 |
| | notifications | 3 | 1 (d0) | 3.0000 |
| PhiWatch (phi 2/4, E=200k) | accepted | 200,000 | 200,000 (d3 grid) | 1.0000 |
| | alarms | 400,153 | 200,124 (d3 grid) | **1.9995** |
| | DO invocations | 600,153 | 400,124 (d3) | 1.4999 |
| | rows written | 2,200,604 | 834,521 (d5 adaptive) | 2.6370 |
| | rows read | 600,153 | 400,124 (d3) | 1.4999 |
| | notifications | 600,148 | 83,591 (d5 adaptive) | 7.1796 loose |

Healthy-cadence expectations also check out: Sentinel expected 720 alarms/day
vs measured day-0 719; Counter expected 9,600 vs measured 9,599. (The
keep-early spacing `minStage − everyMs` is the right healthy model; the
engine-ideal "0 alarms when healthy" is not what production pays.)

Loose spots are exactly where component maxima cannot co-occur: notification
bounds assume every alarm firing notifies (alert+escalate), while the
alarm-maximising grid streams produce almost none; rows-written inherits that.
Invoice deadline alarms: the per-day bound must cover "all R reminders fire
today" (possible when due is far past) plus useless firings, while the
simulated lifetime total is 3 alarms spread over 10 days.

## 4. Legacy cost report vs certificate

The existing compiler estimate (`costReportFor`, `src/compiler.ts:226`) counts
only expectation-implied events and a writes guess. For this program:

| Actor | Legacy estimate (events/day, writes/day) | Certificate bound (invocations/day, rows written/day) |
|---|---|---|
| Sentinel | 1,440 events, 2,880 writes | 2,466 invocations, 7,290 rows |
| Counter | 86,400 events, 172,800 writes | 117,286 invocations, 203,710 rows |
| Slicer | 0 events, 0 writes (blind to slices) | 2,900 invocations, 71,806 rows |
| QueueWorker | 0 events, 1 write | 5,002 invocations, 5,006 rows + 15,000 queue ops |
| Invoice | 0 events, 3 writes | 108 invocations, 224 rows, 200 neurons |
| PhiWatch | 1,440 events, 2,880 writes | 600,153 invocations, 2,200,604 rows |

The legacy report cannot express alarms, rows read, setAlarm rows,
notifications, queue ops or neurons — the quantities that actually blow free
quotas (cf. docs/COMPARISON.md quota scenarios: 43,200 cron polls vs 3 alarms;
10,000 KV writes vs 24 batched).

## 5. App-level answer for the demo program

At bound, with Sentinel×10, Counter×1, Slicer×1, QueueWorker×1, Invoice×5,
PhiWatch×1 (admitted load):

| Dimension | Bound/day | Free limit/day | Fits? |
|---|---|---|---|
| Worker requests | 320,600 | 100,000 | ✗ |
| DO requests | 750,543 | 100,000 | ✗ |
| DO rows written | 2,555,146 | 100,000 | ✗ |
| DO rows read | 757,043 | 5,000,000 | ✓ |
| Queue ops (offered = bound) | 15,000 | 10,000 | ✗ |
| Neurons charged | 1,000 | 10,000 | ✓ |

Paid-plan cost at bound (excluding $5/mo subscription and duration/CPU):
**$0.996/day** — DO rows written $0.888/day, DO requests $0.108/day, the rest
inside prorated monthly inclusions. The PhiWatch budget (200k requests/day)
dominates every bound; the certificate's practical message is "tighten that
budget or accept Paid", which is a build-time proof a TS developer cannot get
from `wrangler` output.

Measured healthy day-0 rates (instances-scaled, empirical not bounds) already
exceed free rows-written: **142,514/day**, driven by Counter alone at
105,601/day — a 1 ping/s counter with a 10 s watch pays 86,400 blob rows +
9,599 useless keep-early alarm rows, over the 100,000/day free rows-written
limit even though the plain row-diet ping (86,400/day) fits. Per-actor
certificate conclusions: Sentinel×10 fits free at bound (7,290×10 rows,
24,660 DO requests); QueueWorker fits free iff the producer is capped at
≤3,333 msgs/day (ops), not at its 5,000 budget; Invoice×5 fits neurons with
20× headroom.

## 6. Failure cases (bounds the runtime can exceed — declared, not hidden)

- **F1 Throwing slice hooks.** Probe: hook throwing on item 0 — accepting
  event throws, then 100 forced alarm attempts each throw with the persisted
  index stuck at 0 (101 hook calls, zero progress). In production the adapter
  rearms +1 s and retries indefinitely: **no finite slice bound exists without
  a hook-progress assumption.** The certificate flags
  `conditionalOnHookCompletion`. CPU-kill replays (≤15 items per kill via
  16-item checkpoints) are likewise unbounded under repeated kills.
- **F2 Neuron estimate ≠ billed neurons.** The gate charges the estimate
  *before* the call (`ai.ts`); the platform bills actual tokens. Probe: a
  67-char text charges 2 neurons; a verbose 2,000-token reply bills ≈71 actual
  neurons at published rates (**35.5×** the charge). The certificate bounds
  charged neurons; true-billing bounds need an output-token cap the adapter
  does not enforce.
- **F3 Fake-clock artifact (found, fixed).** `BlobKvStore` prunes budget
  day-keys against the *real* wall clock; a sim starting at a fake past date
  pruned its own budget keys and budgets looked unenforced across cold wakes.
  Production engine and prune clocks are both `Date.now()`, so they agree;
  after fixing the sim start to today, the cold-wake neuron gate caps at
  exactly 200/day (validated). Lesson recorded for any future fake-clock rig.
- **F4 Rejected/flood load bills anyway.** Budgets cap admitted work; every
  rejected attempt still costs a Worker + DO invocation (Invoice sim day 10:
  150 offered, 100 admitted, 50 neuron-rejected — all woke the DO). Queue
  ops for rejected messages (retry reads + DLQ write) are likewise outside
  the admitted bound. A free-plan proof therefore covers admitted load;
  offered load needs upstream auth/rate-limiting. Rows/queue bounds are
  formulas in offered load for exactly this reason.
- **F5 Uncertifiable surface.** `run` hooks' platform calls (KV/R2/D1/
  Vectorize/… writes beyond `engine.setField` budget accounting), webhook
  replay scans when `STILL_WEBHOOK_URL` is set, `GET /state|/notifications`
  reads, area-quorum companion traffic, and Paid duration/CPU charges.
  The certificate enumerates these as exclusions per actor.
- **F6 Phi thresholds are data-dependent.** Stage deadlines depend on the last
  20 inter-arrival gaps; no positive static minimum gap exists, so only the
  per-base bound applies. Measured alarm tightness is 1.9995× (pass by
  0.0005 — deterministic sim, but no margin worth bragging about), and the
  adaptive notification-maximising stream reached only 83,591 of the
  600,148 notification bound (7.18× loose vs tested streams).
- **F7 Deadline per-day looseness.** Invoice alarms bound 8/day vs simulated
  max 1/day (8×). Absolute numbers are tiny; plan-fit conclusions unaffected.
- **F8 Excluded notification sources.** Engine cpu-exceeded logs (≤1/slow
  event) and slice-supersession races at identical timestamps are excluded
  from headline notification/rows bounds and flagged in per-actor
  `conditions` (worst case +1 notification and ≤2 rows per accepted event).

## 7. Compiler integration sketch (no `src/` changes made by this prototype)

1. **New pure-AST module** `src/cert.ts` exporting
   `certificateFor(program, { plan, instances, assumedMaxItemsPerJob })`
   next to `costReportFor` (`src/compiler.ts:226`), reusing `analyze()`
   diagnostics. No engine import — the prototype's certifier is already pure
   AST + budget arithmetic; only the `Sim` half stays in scripts/tests.
2. **Thread it through `compile()`**: add `certificate` to
   `CompiledProgram` (`src/compiler.ts:105`) alongside `costReport`, computed
   from the same `Program` with pinned `PLAN_LIMITS` (with `asOf` + source
   URLs, refreshed by hand when Cloudflare changes rates — never fetched at
   build time, so builds stay reproducible/offline).
3. **CLI surface** (`src/cli.ts`, mirroring `cost-report.json` at line 90 and
   `formatCostReport` at line 161):
   - `still build app.still -o out` writes `out/certificate.json` (same schema
     as this prototype's JSON output) and prints a human report via a new
     `formatCertificate()` beside `formatCostReport` (`src/compiler.ts:266`):
     per actor `bound/day` vs plan limit, `FITS FREE` / `OVER by X` per
     dimension, plus the conditional flags (F1/F2/F8).
   - `still cert app.still --plan free|paid --instances '{"Counter":10}'`
     prints JSON only (designated for CI hashing/diffing).
   - `--gate` makes build exit 1 when any app-total bound exceeds the plan
     limit — the deploy gate. Default off (warn), because bounds are
     worst-case: exceeding a bound means "cannot prove fit", not "will bust".
4. **Checker integration**: surface conditional bounds as warnings
   (`analyze()`): slice actors (`bound conditional on hook completion`),
   parse-due without neuron budget (unbounded charged neurons), actors with
   no finite requests budget (no finite invocation bound), phi actors
   (per-base bound only). These are exactly the `conditions` fields the
   prototype emits.
5. **Tests**: port the prototype's `Sim` into `tests/cert.test.ts` at reduced
   scale (2-day windows, same stream shapes) asserting bound ≥ actual per
   metric — the prototype script itself is the executable specification.

## 8. Honest limits

- **Data-dependent writes in hooks are uncertifiable.** `run` en
  `setField` is budget-counted only if the hook cooperates; direct binding
  writes in hooks bypass every bound. The certificate can bound *engine*
  writes (static census + budgets enforce the rest) and must label hooks.
- **AI token actuals vs estimates** (F2): the neuron certificate is a bound
  on the gate's accounting unit, which is an estimate of the billed unit.
  Closing this needs a `max_tokens` cap plumbed into the AI binding call.
- **Alarm retries/teardown**: platform alarm retries (≤6 platform attempts,
  then adapter +1 s rearm in `do-base.ts`) are not bounded by the certificate;
  a persistently throwing alarm handler can exceed alarm bounds (same family
  as F1). Alarm *delivery timing* (early/late firing) does not break the
  count bounds (two-gap/per-base arguments are timing-robust), but latency
  SLOs are out of scope.
- **Proofs are sketches, not mechanised.** The (a)/(b) interval arguments are
  paper proofs validated by adversarial simulation, not a verified checker.
  The simulation is evidence, not exhaustiveness — hence the wide slack
  constants (+4 firings, +2 units) and the conditional flags.
- **Instance counts and offered load are parameters, not derived.** Still
  declarations bound per-instance admitted work; how many instances exist and
  how much flood arrives are deployment facts the certificate takes as inputs
  (F4). A wrong instance assumption silently rescales app totals.

## 9. Competitive note

Nothing in the TS/Temporal/Restate ecosystem reviewed provides a static,
whole-program per-day bound of this kind:

- **Temporal Cloud** meters billable *Actions* after the fact and offers
  near-real-time metrics/dashboards and burn-rate forecasting
  ([cost governance](https://docs.temporal.io/best-practices/cost-governance));
  its own pricing guidance is to estimate a workflow's cost "by running it at
  a low volume" ([pricing](https://docs.temporal.io/cloud/pricing)) — an
  empirical estimate, not a build-time bound over declarations.
- **Restate** documents invocation lifecycle management (cancel/pause/kill)
  ([managing invocations](https://docs.restate.dev/services/invocation/managing-invocations))
  but no budget vocabulary or static cost bound in its docs.
- **Hand-rolled TS on Cloudflare** gets rate cards
  ([Workers/DO/Queues/AI pricing](https://developers.cloudflare.com/workers/platform/pricing/))
  and `wrangler deploy --dry-run` bundle sizes; nothing derives invocations,
  alarms, rows or neurons from the program. A competent hand-rolled DO
  *implementation* can match Still's counts (docs/COMPARISON.md) — but the
  counts then live in the author's head, not in a certificate.

The differentiator is structural: Still declarations (cadences, budgets,
chunk sizes, reminder sets, queue bindings, neuron gates) *are* the bound
inputs, and the runtime enforces the same budgets the certificate reasons
about. That closed loop — declare, certify, enforce — has no TS equivalent
because TS has no whole-program semantics of waiting to analyse.

## Reproduce

```
npm run build
node scripts/proto-cert.mjs   # exit 0, JSON only on stdout (~7 s)
```

Key JSON paths: `actors[].alarmsPerDayBound`, `actors[].boundsDetail`,
`appTotals.freePlanFitAtBound`, `validation.perActor[].checks`,
`validation.failureProbes`, `failureCases`, `assumptions`.
