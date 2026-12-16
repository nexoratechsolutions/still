# Still — research 2: the next performance / capability frontier

Date: 2026-12-12. Scope: what should Still (v0.1: alarms, budgets, derived
memoization, slice time-slicing, parse-due, RPC fast path) do *next*, given
the current Cloudflare platform — durable execution, DO/SQLite billing, AI
pricing, Wasm, CPU quotas, and multi-instance silence inference. Companion
to [RESEARCH.md](RESEARCH.md) (prior art) and [PERF-AUDIT.md](PERF-AUDIT.md)
(local hot-path audit); local Still measurements below are taken from those
docs and from `src/` as read for this document.

## Evidence tags

| Tag | Meaning |
|---|---|
| `[DOC]` | Primary source fetched for this document: Cloudflare docs/changelog/blog, Temporal/Akka docs, or the original paper. |
| `[3P]` | Third-party or locally measured/reported evidence: Still bench/audit numbers on this rig, and arithmetic projected from `[DOC]` rates over a stated scenario. Local absolute numbers do not transfer to edge hardware; counts/ratios are the point. |

## Top findings (one line each, detail in §1–§7)

1. **Workflows now bills per step** (from 2026-08-10) and caps free-tier
   instances at 1,024 steps — but `step.sleep` does *not* count toward that
   step ceiling while *does* count as a billable step `[DOC]`. A deadline
   watch modelled as 3 sleeps is as cheap as Still's 3 alarms; a ping-per-step
   watch is a metered design Still's 2-row-write ping is not `[3P]`.
2. **RPC ≠ cheaper per call**: each DO RPC method call is its own billed
   request/session `[DOC]`; RPC's documented wins are ergonomics, typed
   serialization, and promise pipelining — not a billing discount `[DOC]`.
   Still's local RPC-vs-fetch latency gap (~6.2–6.5 ms vs ~8.8–10.9 ms
   loopback) is local evidence, not a Cloudflare-published number `[3P]`.
3. **SQLite DO storage bills rows read/written since 2026-01-07** `[DOC]`.
   Still's steady-state ping is ~2 rows written (state + expectation meta,
   via synchronous KV `put`) `[3P]` — at 1 ping/sec that is 172,800
   rows/day, over the 100,000/day free limit before any other actor runs
   `[3P arithmetic from DOC rates]`. `transactionSync`/write-coalescing
   reduces commit round-trips, **not** rows billed `[DOC]`.
4. **Neuron calibration must dodge deprecations**: plain
   `@cf/meta/llama-3.1-8b-instruct` was deprecated 2026-05-30 and its FP8
   variant 2026-11-20 `[DOC]`, yet both still appear in the pricing table
   `[DOC]`. A 600-in/30-out `parse-due` is ~2 neurons on Llama 3.2 1B,
   ~3.5 on Llama 3.1 8B FP8-fast, ~17.6 on the deprecated plain 8B `[3P]`.
5. **Wasm compile APIs are banned at runtime** (`WebAssembly.compile`,
   buffer `instantiate`); modules must arrive pre-compiled and be
   instantiated at top level, inside the 1-second global-scope startup
   budget `[DOC]`. Wasm wins only for sustained, reused kernels — never
   for µs-scale derived expressions `[DOC]+[3P]`.
6. **There is no documented “adaptive chunking” API on Workers**, and
   `performance.now()`/`Date.now()` do not advance during synchronous
   execution `[DOC]` — so chunk-size adaptation must be *cross-chunk*
   (size chunk *n+1* from chunk *n*'s measured time), Temporal-heartbeat
   style `[DOC]`.
7. **For fleet silence, replace binary timeouts with accrual**: phi =
   −log₁₀(1−F(time since last heartbeat)) with a configurable threshold
   (Akka default 8, 12 in cloud) `[DOC]`; SWIM adds suspect-before-declare
   plus piggybacked infection-style dissemination at constant per-member
   load `[DOC]`.

---

## 1. Cloudflare Workflows — durable execution as a product

Sources: [limits](https://developers.cloudflare.com/workflows/reference/limits/),
[pricing](https://developers.cloudflare.com/workflows/reference/pricing/),
[rules of Workflows](https://developers.cloudflare.com/workflows/build/rules-of-workflows/),
[sleeping & retrying](https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/),
[Workers API](https://developers.cloudflare.com/workflows/build/workers-api/),
[local development](https://developers.cloudflare.com/workflows/build/local-development/) `[DOC]`.

### Limits and billing (the numbers that bite Still-shaped programs)

| Dimension | Free | Paid | Tag |
|---|---|---|---|
| Steps per instance | 1,024 | 10,000 default, configurable to 25,000 | `[DOC]` |
| `step.sleep` max duration | 365 days | 365 days | `[DOC]` |
| Sleep counts toward step ceiling? | **No** | **No** | `[DOC]` |
| Sleep counts as billable step? | Included quota applies | **Yes** (see below) | `[DOC]` |
| Compute (CPU) per step | 10 ms | 30 s default, configurable to 5 min | `[DOC]` |
| Wall clock per step | Unlimited | Unlimited | `[DOC]` |
| Max non-stream step result / event payload | 1 MiB / 1 MiB | 1 MiB / 1 MiB | `[DOC]` |
| Max persisted state per instance | 100 MB | 1 GB | `[DOC]` |
| Concurrent instances per account | 100 | 50,000 (waiting instances excluded) | `[DOC]` |
| Instance creation rate | 100/s | 300/s per account, 100/s per workflow | `[DOC]` |
| Completed-instance retention | 3 days | 7 days default, configurable to 30 days | `[DOC]` |
| Retries per step | up to 10,000 configurable | up to 10,000 configurable | `[DOC]` |

Billing is four-dimensional — Workers-standard requests + CPU time, plus
Workflows storage (GB-month, averaged peak/day over 30 days) and steps
(excluding rollback handlers and retries) `[DOC]`. Step/storage billing
applies from **2026-08-10** (`no earlier than` per the July changelog):
Free includes 3,000 steps/day and 1 GB-month; Paid includes 500,000
steps/month then **$0.80 per 100,000 steps**, and 1 GB-month then
$0.20/GB-month `[DOC: pricing + 2026-07-07 changelog]`. The step ceiling
itself was raised 2026-03-03 from 1,024 to 10,000 default / 25,000
configurable on Paid `[DOC]`.

Retry defaults per `step.do`: limit 5, delay 10 s, exponential backoff,
10-minute per-attempt timeout; `NonRetryableError` fails the instance
immediately (running rollbacks) `[DOC]`. `step.waitForEvent` defaults to a
24-hour timeout `[DOC]`. A sleeping/resuming instance takes priority over
queued new instances `[DOC]`.

### Local development

`wrangler dev` runs an *emulated* Workflows engine (“compared to the one
that Cloudflare runs globally”); `wrangler workflows … --local` (≥4.79)
lists/triggers/describes local instances, and Local Explorer
(`/cdn-cgi/local/explorer`, ≥4.82.1) shows step history `[DOC]`. Workflows
are **not** supported as remote bindings or under `wrangler dev --remote`,
and local dev ignores `jurisdiction` `[DOC]` — i.e. Still's current
fully-local `wrangler dev` workflow carries over unchanged for DO code,
but a Workflows backend could not be developed against remote bindings
the way e.g. remote KV can `[DOC, inference]`.

### Where Workflows beats Still's hand-rolled alarms

- **Retry depth**: step retries are configurable to 10,000 attempts with
  per-step delay/backoff/timeout `[DOC]`, versus DO alarms' ≤6 retries
  (exponential from 2 s) after which a throwing handler is dropped until
  re-armed `[DOC: alarms]`. For a flaky multi-minute job (fetch → pay →
  notify), Workflows' saga/rollback handlers (`rollback` options run in
  reverse step-start order `[DOC]`) have no Still analogue — Still's
  `run` hook is synchronous fire-and-forget `[3P: SPEC/README]`.
- **Sleep-for-a-year, free concurrency slot**: `waiting` instances
  (sleeping, retry-waiting, `waitForEvent`) do not count toward the
  50,000 concurrent Paid limit, so “millions sleeping” is sustainable
  `[DOC]`. Still gets the same idle economics from DO hibernation plus
  one persisted alarm `[DOC: DO lifecycle/pricing]` — equal here, but
  Workflows needs zero alarm-rearm code.
- **Crash-safe multi-step jobs**: step results persist across engine
  lifetimes; on restart `run()` replays and returns saved results `[DOC]`.
  Still's `slice` continuation is equivalent for *its* shape (persisted
  cursor + alarm) but hand-rolled per program (§6) `[3P]`.

### Where Still's model differs — and wins for expectations

- **No replay, explicit state.** Workflows requires deterministic control
  flow outside steps: step names are cache keys, must be named
  deterministically, top-level state must be composed of `step.do`
  returns, side effects outside steps “may be duplicated” on engine
  restart, and `event` mutation is not persisted `[DOC: rules]`. Still's
  continuation is just `(persisted state fields, next alarm)` read from
  DO storage `[3P: src/runtime/do.ts]` — a ping handler runs once per
  event with no replay tax and no determinism discipline for the
  *expectation* logic (custom `run` hooks are the programmer's problem,
  explicitly) `[3P]`.
- **Ping economics.** Modelled per-ping in Workflows (`waitForEvent` loop,
  one step per ping), a 1/min watch costs 1,440 steps/day and a 1/sec
  watch 86,400 steps/day — the latter is 18× the Free 3,000/day included
  steps and ≈$16.80/month in Paid step overage alone (2,592,000 steps/mo:
  2,092,000 billable → 21×$0.80) `[3P arithmetic from DOC rates]`. The
  same watch in Still costs 2 synchronous KV puts per ping and zero
  reads steady-state `[3P: PERF-AUDIT]`, billed as rows instead (§3) —
  different meter, same shape of problem, but no per-event *step*
  accrual and no history growth.
- **Deadline shape is a tie — say so.** S1 (remind at due−3d, due, due+7d)
  is 3 `sleepUntil` steps vs Still's 3 alarm invocations `[DOC]+[3P]`;
  Workflows is not worse there. Still wins only where events *feed* the
  expectation continuously (silence watches) or where state must outlive
  Workflows' 3/7-day completed-instance retention `[DOC]` — Still's DO
  rows persist until `deleteAll()`/retention eviction by the program
  itself `[3P: notification cap]`.
- **Inspectability.** Still exposes `GET /state` from current fields
  `[3P]`; Workflows exposes instance status/step history via API and
  dashboard `[DOC]` — richer for jobs, heavier for “what time did it
  last ping?” `[3P judgement]`.

**Verdict:** adopt Workflows as an *optional backend for long multi-step
`run`/`slice` jobs*, not as a replacement alarm substrate. Measured
decision rule in §6/§8.

---

## 2. Durable Object RPC vs `fetch` subrequests

Sources: [invoke methods](https://developers.cloudflare.com/durable-objects/best-practices/create-durable-object-stubs-and-send-requests/),
[Workers RPC](https://developers.cloudflare.com/workers/runtime-apis/rpc/),
[RPC lifecycle](https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle/),
[Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/),
[DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/),
[Easy, Fast, Correct blog](https://blog.cloudflare.com/durable-objects-easy-fast-correct-choose-three/) `[DOC]`.

### Documented tradeoffs (Cloudflare publishes no RPC-vs-fetch latency table)

- **Preference rule**: projects with compatibility date ≥2024-04-03 should
  prefer RPC; legacy/`Request`→`Response` flows may keep `fetch()` `[DOC]`.
  RPC is sold on ergonomics and type safety (“RPC is obviously more
  ergonomic” than hand-dispatching URLs to private methods) `[DOC]`.
- **Serialization**: RPC accepts/returns serializable types, all calls are
  asynchronous thenables, exceptions propagate *without a stack trace*
  `[DOC]`. Beyond structured-cloneable values, RPC carries functions and
  `RpcTarget` class instances as *stubs* (not serialized), streams with
  flow control, `Request`/`Response`, forwarded stubs, and (flag-gated)
  `AbortSignal` `[DOC]`. Application classes not extending `RpcTarget`
  are rejected — deliberately unlike structured clone `[DOC]`.
- **Size ceiling**: maximum serialized RPC payload is **32 MiB**; larger
  data should move as a `ReadableStream` `[DOC]`. A `fetch` subrequest to
  the DO instead serializes a full `Request` (URL, headers, body) and a
  `Response` back — body copies on both sides `[DOC model]+[3P: Still
  email path measured 2 copies, PERF-AUDIT]`.
- **Promise pipelining**: omitting the first `await` lets chained calls
  complete in **one round trip** — speculative calls are sent immediately
  on the RPC thenable `[DOC]`. Still makes exactly one RPC per event
  (`handleStillEvent`), so pipelining is unused headroom `[3P]`, but it
  matters if generated code ever splits read-state/write-state across
  two calls: pipeline them or merge them (§8.1).
- **Placement**: Smart Placement is ignored for RPC — the callee runs on
  the same machine as the caller `[DOC: RPC limitations]`. For a
  Worker→DO hop this removes one placement surprise; it does not remove
  the DO's single-location constraint `[DOC]`.

### Billing: RPC is *not* discounted

Each RPC method call on a DO stub is its own RPC session and therefore
**a single billed request**; calls on a *returned* `RpcTarget` stub belong
to the session that created them and are not separately billed `[DOC:
DO pricing, fn.1]`. DO requests bill at 100,000/day free, then
1M/month included + $0.15/M on Paid, covering HTTP requests, RPC
sessions, WebSocket messages, and alarm invocations alike `[DOC]`. So
splitting one Still event into `getState()` + `handleEvent()` RPCs would
double the request meter with no latency excuse `[DOC inference]`.

### Input/output gates — the latency floor under both transports

- **Input gates** block delivery of new events while synchronous JS runs;
  `await`ing async ops (`fetch()`, KV) opens the gate and lets other
  requests interleave — *except* storage operations, which are protected:
  while a storage op is outstanding, no other events deliver `[DOC:
  Rules + blog]`.
- **Output gates** hold outgoing network messages (responses, new
  `fetch()`es) until pending storage writes complete; a failed write
  discards held messages and resets the object `[DOC]`. Consequence:
  an RPC (or fetch) response is never observable before its writes are
  durable, even if the handler doesn't `await` the puts `[DOC]`.
- **Write coalescing**: multiple writes with no intervening `await` are
  batched into one atomic implicit transaction `[DOC]`.
- **`blockConcurrencyWhile()`** blocks *all* events until its callback
  completes — at ~5 ms/call that caps the object at ~200 req/s; reserve
  it for constructor init/migrations, not request handling `[DOC]`.
  Still's constructor does synchronous KV init and no
  `blockConcurrencyWhile` `[3P: do.ts]` — correct per this guidance.
- **Race caveat**: gates protect across *events*, not across concurrent
  calls launched by one event, and non-storage I/O (`fetch`, R2) still
  interleaves — optimistic check-and-set is the documented pattern
  `[DOC]`. Still's AI/webhook hooks sit exactly in this window (§8.2)
  `[3P inference]`.

### What this means for Still

Still's hot path is already the documented shape: one RPC call, engine
runs synchronously (no `await` between the state `put` and meta `put`),
alarm sync pushed to background/`waitUntil` `[3P: do.ts:121-125]`. The
remaining per-event latency on workerd is therefore the output-gate
storage commit, not serialization or engine CPU (0.29 µs local engine
cost vs ~6.2 ms loopback median incl. platform floor) `[3P]`. Cloudflare
publishes no edge RPC-vs-fetch ms figure to calibrate against `[DOC —
absence]`; local loopback remains the only evidence and Still's own
fetch-path measurement (8.8 ms) vs RPC path (6.2–6.5 ms) on the same rig
is `[3P: COMPARISON]`. Any further transport optimisation should be
measured as *commits per event*, not transport bytes (§3).

---

## 3. SQLite-backed DO storage billing (Jan 2026) — rows are the meter

Sources: [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/),
[SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/),
[storage billing changelog 2025-12-12](https://developers.cloudflare.com/changelog/post/2025-12-12-durable-objects-sqlite-storage-billing/) `[DOC]`.

Storage billing for SQLite-backed DOs was enabled with a target date of
**2026-01-07**; only usage on/after that date is charged `[DOC]`.

| Meter | Free | Paid | Tag |
|---|---|---|---|
| Rows read | 5M/day | 25B/month incl., then $0.001/M rows | `[DOC]` |
| Rows written | 100,000/day | 50M/month incl., then **$1.00/M rows** | `[DOC]` |
| Stored data | 5 GB total | 5 GB-month incl., then $0.20/GB-month | `[DOC]` |
| DO requests | 100,000/day | 1M/month incl., then $0.15/M | `[DOC]` |
| DO duration | 13,000 GB-s/day | 400,000 GB-s/month incl., then $12.50/M GB-s | `[DOC]` |

What counts as a row `[DOC]`:

- KV methods (`get/put/delete/list`) on SQLite-backed DOs run against the
  hidden `__cf_kv` table and bill as rows read/written per key `[DOC]`.
- Each `setAlarm()` bills as **one row written** `[DOC]`.
- **Deletes count as rows written** `[DOC]`.
- Every index-row update on a written row counts as an additional row
  written; virtual-table writes also count `[DOC]`. (Still today uses
  only the hidden-KV table, so it pays no index tax `[3P]`.)
- `SqlStorageCursor.rowsRead/rowsWritten` final values are “used for SQL
  billing” `[DOC]` — rows are *observable in code* for SQL cursors,
  which makes a rows-per-event regression test possible (§8.1).

### Batching / transactions guidance

- Each storage method is implicitly wrapped in a transaction (atomic +
  isolated) `[DOC]`.
- **Explicit transactions are “no longer necessary”** on SQLite DOs:
  any series of writes with no intervening `await` submits atomically,
  and reads-then-writes with no other intervening I/O behave as a
  transaction `[DOC]`.
- `transactionSync(callback)` (SQLite only) wraps a **synchronous**
  callback in a transaction, rolling back on throw; it is “intended for
  use with SQL queries using `ctx.storage.sql.exec()`” — no `async`
  callback, no promises `[DOC]`.
- `transaction(closure)`/`txn` still exists for the async KV API but is
  obsolete on the SQLite engine; direct `ctx.storage` ops join the
  transaction `[DOC]`.
- `put()` normally resolves immediately into an in-memory write buffer
  flushed async; *not* awaiting disables coalescing's benefit only if
  you await between puts — await between puts to apply backpressure if
  the buffer grows toward the 128 MB isolate limit `[DOC]`.
- `sync()` resolves when pending buffered writes (incl.
  `allowUnconfirmed`) hit disk `[DOC]`; `allowUnconfirmed` opts out of
  the output gate deliberately `[DOC]`.

### Implications for Still's per-event write counts

Steady-state accounting from Still's audit `[3P: PERF-AUDIT + src]`:
ping = **2 sets/event** (state field + expectation meta) with budget
counters buffered in memory (persist every 100 bumps / on alarm, ≤100
increments losable to hibernation) `[3P]`; the two puts happen
synchronously in one RPC handler, so they coalesce into one atomic
commit `[DOC model]` but still bill as **2 rows written** `[DOC]`.
Alarm sync is quantized (keep an at-or-before alarm, fire early,
recheck), so `setAlarm` row writes are amortised toward ~0/event on a
ping stream `[3P]`. A notification costs 2 sets (seq + journal entry)
plus 1 delete past the 1,000-entry cap = 3 rows written past cap `[3P]`.
Cold wake does 2 prefix `list`s (state:, exp:) after the audit fix
`[3P]`.

Projected free-tier pressure `[3P arithmetic from DOC rates]`:

| Actor shape | Rows written/day | vs 100k/day free | Actors fitting free write quota |
|---|---|---|---|
| 1 ping/min (1,440/day) | ~2,880 | 2.9% | ~34 |
| 1 ping/sec (86,400/day) | ~172,800 | **172.8% — over** | 0 (single actor busts it) |
| Sentinel Home at its 1,500 req/day budget cap | ~3,000 | 3.0% | ~33 |

On Paid, 50M included writes/month ≈ 578 one-per-minute actors, or
~9.6 one-per-second actors, before the $1.00/M-rows meter starts
`[3P]`. Reads are comparatively slack (5M/day free; steady-state ping
reads 0) `[DOC]+[3P]`. Stored-data GB-months are bounded by Still's
1,000-notification cap per instance plus slice payloads `[3P]` — the
binding meters are rows-written and requests, in that order `[3P
inference]`.

Crucially: **`transactionSync` will not reduce rows billed** — it
changes commit atomicity/round-trips, which write-coalescing already
gives Still for its synchronous put pairs `[DOC]`. The only lever on
the rows meter is *fewer rows per event* (one-row snapshot, §8.1) or
*fewer events persisted* (buffering, with its documented loss window)
`[DOC]+[3P]`.

---

## 4. Workers AI neurons — calibrating `parse-due`

Sources: [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/),
[JSON mode](https://developers.cloudflare.com/workers-ai/features/json-mode/),
[model deprecations 2026-05-08](https://developers.cloudflare.com/changelog/post/2026-05-08-planned-model-deprecations/),
[llama-3.1-8b-instruct-fp8 model page](https://developers.cloudflare.com/workers-ai/models/llama-3.1-8b-instruct-fp8/) `[DOC]`.

### The unit economics

Workers AI bills in **neurons** behind per-model token prices;
**$0.011 per 1,000 neurons**, with **10,000 neurons/day free** on both
Free and Paid plans, resetting 00:00 UTC; exceeding the allocation
fails operations with an error `[DOC]`. “Price in Tokens” and “Price in
Neurons” columns are equivalent presentations of the same charge
`[DOC]`. Per-model LLM neurons (in/out per 1M tokens) `[DOC: pricing]`:

| Family / model | In / M tok | Out / M tok | Status note |
|---|---|---|---|
| `@cf/meta/llama-3.2-1b-instruct` | 2,457 | 18,252 | — |
| `@cf/meta/llama-3.2-3b-instruct` | 4,625 | 30,475 | — |
| `@cf/meta/llama-3.1-8b-instruct-fp8-fast` | 4,119 | 34,868 | `-fast` variants remain active `[DOC]` |
| `@cf/meta/llama-3.1-8b-instruct` | 25,608 | 75,147 | **Deprecated 2026-05-30** `[DOC]` |
| `@cf/meta/llama-3.1-8b-instruct-fp8` | 13,778 | 26,128 | **Deprecated 2026-11-20** (model page) `[DOC]` |
| `@cf/meta/llama-3.1-8b-instruct-awq` | 11,161 | 24,215 | Deprecated 2026-05-30 `[DOC]` |
| `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | 26,668 | 204,805 | `-fast` remains active `[DOC]` |
| `@cf/openai/gpt-oss-20b` | 18,182 | 27,273 | — |
| `@cf/ibm-granite/granite-4.0-h-micro` | 1,542 | 10,158 | cheapest listed LLM `[DOC]` |
| `@cf/qwen/qwen3-30b-a3b-fp8` | 4,625 | 30,475 | — |
| `@cf/mistral/mistral-7b-instruct-v0.1` | 10,000 | 17,300 | Deprecated 2026-05-30 `[DOC]` |

Trap verified: the pricing table still lists deprecated models with
live-looking rates `[DOC]`, and at least one third-party issue reports
the active `@cf/meta/llama-3.1-8b-instruct-fast` catalog entry missing
from the pricing page `[3P]` — neuron estimates must come from a
configuration table checked against the model catalog, never hard-coded
from memory `[3P inference]`.

### Worked `parse-due` costs (projected arithmetic `[3P]`)

Estimator: `neurons ≈ in_rate·input_tokens/1e6 + out_rate·output_tokens/1e6`,
charged *before* the call (Still's `spendNeurons(n)` hard gate already
exists in `src/runtime/engine.ts` `[3P]`; the compiler must emit the
estimate). Scenarios: small email 350 in / 20 out (JSON `{amount,due}`);
prompt+email 600/30; large email 2,000/100.

| 600-in/30-out call | Neurons/call | Calls in 10k free/day | Calls in a 200-neuron/day actor budget |
|---|---|---|---|
| Llama 3.2 1B | 2.02 | ~4,946 | ~99 |
| Llama 3.1 8B FP8-fast | 3.52 | ~2,843 | ~57 |
| Llama 3.1 8B FP8 (deprecated) | 9.05 | ~1,105 | ~22 |
| Llama 3.1 8B plain (deprecated) | 17.62 | ~568 | ~11 |
| Llama 3.3 70B FP8-fast | 22.14 | ~452 | ~9 |
| Granite 4.0-h-micro | 1.23 | ~8,130 | ~162 |

(350/20: 1.22 / 2.14 / 5.34 / 10.47 / 13.43 / 0.74 neurons respectively;
2,000/100: 6.74 / 11.72 / 30.17 / 58.73 / 73.82 / 4.10 `[3P]`.) At
$0.011/1k neurons even the 70B parse is ~$0.00024/call `[3P]` — the
binding constraint for Still is the *declared daily neuron budget and
the 10k/day free allocation*, not dollars, until volume is ~100× the
free tier `[3P inference]`. Note the SPEC example budget
(`neurons 200` for Invoice `[3P: SPEC]`) buys ~57 fp8-fast parses/day
at 600/30 — enough for email-rate workloads, tight for chat-rate ones
`[3P]`.

### Structured output / JSON mode

Workers AI JSON Mode takes OpenAI-style
`response_format: {type:"json_object"|"json_schema", json_schema:{…}}`
with a JSON-Schema declaration `[DOC]`. The fetched supported-model list
is: Llama 3.3 70B FP8-fast, Llama 3 8B, **Llama 3.1 8B**, Hermes-2-Pro
Mistral 7B, DeepSeek-Coder 6.7B AWQ, DeepSeek-R1-Distill-Qwen-32B `[DOC]`.
Caveats `[DOC]`: the model *may* still fail the schema (“JSON Mode
couldn't be met” error must be handled), and JSON Mode **does not
support streaming**. Two verified wrinkles for planning: (1) several
listed models (Llama 3/3.1 8B plain, Hermes) are on the 2026-05-30
deprecation list, so the *intersection* of “JSON-mode-supported” and
“still active” as fetched is dominated by Llama 3.3 70B FP8-fast
`[DOC]`; (2) small/cheap models (Llama 3.2 1B/3B, Granite) are **not**
on the fetched JSON-mode list `[DOC]` — using them for `parse-due`
means prompt-and-validate (parse + schema-check the JSON yourself,
retry once) rather than guaranteed schema adherence `[3P inference]`.
Individual model pages also expose a `response_format` parameter
(e.g. the FP8 page `[DOC]`), so per-model capability must be re-verified
at integration time, not inferred from the family name `[3P]`.

---

## 5. Wasm workers — startup, bundle, and when a kernel actually wins

Sources: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/),
[WebAssembly](https://developers.cloudflare.com/workers/runtime-apis/webassembly/),
[Wasm in JavaScript](https://developers.cloudflare.com/workers/runtime-apis/webassembly/javascript/),
[web standards](https://developers.cloudflare.com/workers/runtime-apis/web-standards/),
[how Workers works](https://developers.cloudflare.com/workers/reference/how-workers-works/) `[DOC]`.

### Platform facts

- **Size**: 64 MiB uncompressed bundle (Free and Paid); there is *no*
  compressed-size limit — `Total Upload` (uncompressed) is the meter
  `[DOC]`. Wrangler bundles `**/*.wasm` / `**/*.wasm?module` by default
  `[DOC]`.
- **Startup**: global scope must parse+execute within **1 second**;
  larger bundles and expensive top-level init eat this budget; violation
  rejects deploy with error 10021 and Wrangler reports `startup_time_ms`
  `[DOC]`.
- **Memory**: 128 MB per isolate *including* JS heap and Wasm
  allocations, per-isolate not per-invocation `[DOC]`.
- **Compile is banned at runtime**: `WebAssembly.compile`,
  `compileStreaming`, buffer-arg `instantiate`, and `instantiateStreaming`
  are disallowed “for security reasons”; `instantiate()` only supports
  **pre-compiled modules** `[DOC]`. Practical meaning: Wasm→native
  compile cost is paid by the platform at load/deploy for bundled
  modules, not per-request in JS — but *instantiation* is your code's
  top-level cost `[DOC inference]`.
- **Instantiation pattern**: instantiate **once at top level**, not per
  request (docs example comment) `[DOC]`. That top-level await counts
  against the 1 s startup budget `[DOC]`.
- **Size warning**: Wasm workers are “typically larger than an equivalent
  Worker written in JavaScript… the longer it may take your Worker to
  start”; use `wasm-opt` `[DOC]`. SIMD is supported; **threading is not
  possible** (single thread, no Web Workers) `[DOC]`.
- **Isolates**: a runtime hosts hundreds/thousands of isolates; an
  isolate starts ~100× faster than a Node process/container and uses
  ~10× less memory on startup — the reason per-request Wasm *instantiation*
  would be wasteful while per-isolate instantiation is amortised
  `[DOC]`. Isolate state is *not* guaranteed to survive; don't keep
  mutable cross-request state in globals without accounting for eviction
  `[DOC]`.

### When a Wasm derived/kernel wins on workerd — decision conditions

From `[DOC]` facts + Still's local measurements `[3P: COMPARISON]`:

1. **Sustained numeric work per wake, reused instance**: Rust/Wasm
   `fib(28)` cost ≈0.84 ms over the ping floor vs JS `fib(28)` 3.12 ms
   under Node on the same local rig (~3–4×) `[3P]` — win requires
   O(10⁴–10⁵+) arithmetic ops *inside one invocation* (or many derived
   recomputes per wake reusing one instantiation), not per-event shells.
2. **Data already flat**: kernels over typed arrays/linear memory avoid
   JS object churn; kernels that marshal objects per call pay boundary
   costs that erase the gain `[3P inference from DOC instantiate-once
   guidance]`.
3. **Startup paid once, size checked**: Still's generated JS bundle is
   ~5.3 KiB gzip locally vs ~130–149 KiB gzip for the measured Rust DO
   variants (~24–28×) `[3P]`; a Wasm kernel must keep `wasm-opt`-ed size
   and top-level instantiation comfortably inside 64 MiB / 1 s `[DOC]`,
   and the win must amortise over isolate lifetime (hibernation churn
   re-pays instantiation per cold wake) `[DOC]+[3P]`.
4. **SIMD-shaped loops** (filters, transforms over arrays) are the
   documented sweet spot (“accelerate computationally intensive
   operations which do not involve significant I/O” `[DOC]`); I/O-bound
   `run` hooks gain nothing `[DOC]`.

**Rule for Still:** gate Wasm codegen on a *workerd* break-even harness
(derived-graph size × recomputes/wake), default JS. Tiny derived
expressions stay JS — V8 JIT startup/parse per isolate is already paid
for the runtime itself `[DOC]+[3P]`.

---

## 6. Adaptive chunking / cooperative scheduling under CPU quotas

Sources: [Workers limits — CPU](https://developers.cloudflare.com/workers/platform/limits/),
[Temporal long-running activities](https://docs.temporal.io/design-patterns/long-running-activity),
[Rules of Workflows](https://developers.cloudflare.com/workflows/build/rules-of-workflows/),
[Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) `[DOC]`.
No Cloudflare “adaptive chunking” API was found in the fetched docs
(search-verified absence as of 2026-12-12) `[DOC — absence]`.

### Prior art

- **Cloudflare's own guidance** for CPU-limit errors: increase the limit
  (Paid), optimise, or “process data in smaller chunks across multiple
  requests” / offload to DOs `[DOC]`. Walls: Free 10 ms CPU/invocation;
  Paid 30 s default → 5 min configurable; DO alarm handlers get 15 min
  *wall* per invocation; DO RPC/HTTP wall is unlimited while the caller
  stays connected `[DOC]`. CPU time excludes waiting on network/storage
  I/O `[DOC]`.
- **Temporal heartbeat checkpointing**: long activities heartbeat
  progress (docs example: every 100 lines), heartbeat *details* persist
  to the next attempt for resume-from-checkpoint, heartbeat timeout is
  set to **2–3× the heartbeat interval** (balance 10–30 s), details must
  stay small, last-checkpoint reprocessing must be idempotent, and
  cancellation is only delivered at the next heartbeat `[DOC]`. Without
  a heartbeat timeout, stuck-worker detection waits for the full
  start-to-close timeout `[DOC]`.
- **Workflows granular steps**: “Do not do too much CPU-intensive work
  inside a single step — sometimes the engine may have to restart, and
  it will start over from the beginning of that step”; minimize
  API/binding calls per step so retries are per-unit `[DOC]`. This is
  fixed-granularity chunking with platform restart, not adaptation.
- **DO alarm chunking (the documented multi-timer pattern)**: store the
  schedule, on `alarm()` process due events, persist next run times,
  `setAlarm(next)` `[DOC: alarms example]` — exactly Still's `slice`
  continuation shape (persisted cursor + self-rearming alarm) `[3P]`.

### The Workers clock constraint (load-bearing for “adaptive”)

`Date.now()` “returns the time of the last I/O; it does not advance
during code execution”, and `performance.now()` is reduced to equal
`Date.now()` on Workers `[DOC: web standards]`. Therefore an adaptive
chunker **cannot** poll the clock mid-loop to stop at 8 ms CPU — the
clock is frozen during synchronous work and only jumps at the next I/O.
Adaptation must be *cross-chunk*: measure chunk *n*'s duration at its
end (wall delta across the chunk, including its persistence I/O),
resize chunk *n+1* (AIMD-style: grow toward target utilisation, halve
on overshoot), persist `{cursor, nextChunkSize, lastChunkMs}` in the
same meta row, and continue via `setAlarm(now + smallDelay)` `[DOC
facts + 3P design]`. Each continuation costs one DO request + ~cursor
row + setAlarm row `[DOC]+[3P]` — so adaptation trades *invocations*
(for overshoot safety) against *wasted headroom* (too-small chunks);
the measurable targets are max-CPU-per-invocation ≈ budget, chunks/job,
and wall-clock-to-complete `[3P]`.

Still today: `slice N run hook` uses a *fixed* N (e.g. 100 lines/chunk)
persisted across alarm continuations `[3P: SPEC]` — correct shape,
non-adaptive sizing. Temporal's fixed “every 100” heartbeat is the same
generation of prior art; the frontier move is sizing by *measured
previous-chunk time*, which neither Temporal's example nor CF guidance
specifies `[DOC]+[3P]`.

---

## 7. Area/quorum failure detection — brief prior art for multi-instance silence

Sources: [SWIM paper (Das, Gupta, Motivala, DSN 2002)](https://www.cs.cornell.edu/projects/Quicksilver/public_pdfs/SWIM.pdf),
[Phi Accrual in Akka docs](https://doc.akka.io/libraries/akka-core/current/typed/failure-detector.html) `[DOC]`.

### Phi accrual (per-stream suspicion, no binary timeout)

Akka's implementation of Hayashibara et al. computes
`phi = −log10(1 − F(timeSinceLastHeartbeat))`, where *F* is the CDF of a
normal distribution whose mean/std are estimated from historical
heartbeat inter-arrival times `[DOC: Akka]`. The detector *accrues*
suspicion instead of answering yes/no, decoupling monitoring from
interpretation `[DOC]`. Threshold is configurable: default **8**,
**12** suggested for cloud environments; an
`acceptable-heartbeat-pause` margin absorbs GC pauses/transient network
delay, and a warning fires at ⅔ of that pause `[DOC]`. Low threshold =
fast detection, more false positives; high threshold = slower, fewer
mistakes `[DOC]`. For Still: per `(actor, instance, event)` keep
inter-arrival mean/variance (a few numbers in the existing meta row),
compute φ at alarm time, and *suspect* at φ≥θ₁, *alert/escalate* only
at φ≥θ₂ — replacing today's fixed `lastSeen + afterMs` binary with a
jitter-aware two-stage rule `[3P design]`. Metrics: false-alert rate
per 30 days and detection-delay distribution vs fixed threshold `[3P]`.

### SWIM (fleet dissemination at constant cost)

SWIM separates failure detection (random pairwise probing — “outsourced
heartbeats” instead of all-to-all heartbeats or a central collector)
from membership dissemination (infection-style/epidemic gossip
piggybacked on ping/ack messages) `[DOC: SWIM paper]`. Claimed
properties: constant message load per member, expected-constant
failure-detection time independent of group size, and a **suspicion
subprotocol** — a member is suspected before being declared failed, and
suspicion itself is disseminated so a falsely suspected node can refute
it — reducing false positives with eventual detection guaranteed
`[DOC: SWIM paper]`. Piggybacking means dissemination rides existing
probe traffic; a small constant number of gossip recipients suffices
for epidemic spread `[DOC]`.

### Mapping to Still (area silence)

Still's per-instance DO alarm is authoritative for *that* instance
`[3P]`; quorum only enters when the expectation is over an *area*
(“*any* kitchen sensor pinged recently”). The cheap Still-shaped
version is not full SWIM: a parent/coordinator DO per area receives,
per member event, a tiny summary `(lastSeen, mean, var, φ)` by RPC
(one billed request per summary — §2 `[DOC]`), gossips summaries
member-to-member only on state change (piggyback discipline `[DOC]`),
and fires area-silence when *all* members exceed φ≥θ₂ (or a quorum
fraction `k/n` does) `[3P design]`. Full SWIM's random-probe failure
detector is overkill where producers are push-only sensors; its
suspect/refute step maps directly to “confirm with a second source
before escalating to a human” `[3P]`. Cost guardrail: summaries must be
change-triggered, not per-ping — per-ping gossip re-imports the
rows/requests meters of §2–§3 `[DOC]+[3P]`.

---

## 8. Ranked: the 5 highest-leverage next engineering moves

Ranking criterion: expected movement on a *measured* platform meter
(rows, requests, neurons, CPU-ms, false alerts) per unit of new risk,
for v0.1-shaped programs `[3P judgement from DOC+3P evidence above]`.

| # | Move | Metric it moves (target) |
|---|---|---|
| 1 | **Rows-written diet + observability**: one-row actor snapshot per event (state+meta+counters in a single synchronous-KV `put`/`sql.exec` row), `transactionSync` only where the SQL path is used, counter-journal kept separate; add rowsRead/Written assertions to the workerd bench (`cursor.rowsWritten` is billing-exposed `[DOC]`) and a compiler cost-report line for rows/day next to writes/day `[3P]` | Rows written/event **2 → 1**; rows/day at 1 ping/s **172,800 → 86,400** (back under the 100k/day free limit `[DOC]`); Paid $/M-rows headroom ×2. Guard: p95 ping latency + cold-wake reads must not regress (1 row read vs 2 lists `[3P]`) |
| 2 | **Neuron-calibrated AI `parse-due`**: compiler-emitted estimator (`in_rate·est_in + out_rate·max_out`, config table per model — *excluding* deprecated plain/FP8 8B `[DOC]`), charge-before-call via existing `spendNeurons` gate `[3P]`; default to a JSON-mode-viable model or prompt+validate for small models, handle “JSON Mode couldn't be met”, no streaming `[DOC]` | Neurons/parse **~2–4** at email sizes on small/fast models `[3P]`; parses/day within a 200-neuron actor budget **~57** (FP8-fast, 600/30) `[3P]`; deterministic-parser miss rate → coverage % on a labelled email corpus (the capability metric) |
| 3 | **Adaptive cross-chunk slicing** (with an optional Workflows-step backend A/B): replace fixed `slice N` with AIMD chunk sizing from previous-chunk measured time, persisted `{cursor,nextSize,lastMs}` in the meta row, continuation via alarm — Temporal checkpoint discipline `[DOC]` adapted to the frozen-clock constraint `[DOC]`; compile the same `slice` either to DO-alarm continuations (default) or to granular `step.do` chunks (opt-in, respecting 1 MiB step results / step ceilings `[DOC]`) | Max CPU/invocation → **≤ budget (8 ms free target) with ~0 overshoot kills**; invocations/job and wall-clock-to-complete on a 200k-item local job vs fixed-100 baseline `[3P]`; $/job if Workflows backend chosen (steps × $0.80/100k `[DOC]`) |
| 4 | **Gated Wasm kernels**: only emit a Wasm derived/`run` kernel when a workerd break-even harness (ops × recomputes/wake, flat-array data) proves JS loses; instantiate **once at top level**, `wasm-opt`, SIMD where shaped `[DOC]`; hard gates: bundle ≪64 MiB `[DOC]`, instantiation inside 1 s startup `[DOC]` | Derived recompute µs/call on workerd (not Node) `[3P]`; bundle KiB gzip + `startup_time_ms` from `wrangler deploy` output `[DOC]`; break-even N published in the bench so the gate is evidence, not taste |
| 5 | **Phi-accrual two-stage silence (+ area quorum sketch)**: store inter-arrival mean/var per expectation in the meta row (§3 row budget), compute φ at alarm time, suspect at θ₁ / alert at θ₂ (defaults 8/12 per Akka guidance `[DOC]`), never escalate on suspect alone; area form: parent DO + change-triggered summaries, quorum k/n `[DOC]+[3P]` | False alerts per 30 days on a jittery ping trace **↓ vs fixed-threshold**; detection delay p50/p95 **vs** fixed `afterMs` rule `[3P]`; extra rows/requests per member ≈ 0 steady-state (same meta row, summaries on change only) |

### Explicitly *not* in the top 5 (and why)

- **Replace DO alarms with Workflows wholesale** — loses the per-ping
  economics (§1) and imports replay/determinism discipline `[DOC]` for
  the shape Still already solves at 3 alarms/30 days `[3P]`; Workflows
  enters only as move #3's optional backend.
- **`transactionSync` as a billing optimisation** — it does not change
  rows billed `[DOC]`; it appears in move #1 only for atomicity on a
  future SQL path.
- **Ungated Wasm rewrite** — startup/size taxes are documented `[DOC]`
  and locally measured at ~24–28× bundle for negative gain on watch-
  shaped work `[3P]`.

## Source index (all fetched or search-verified 2026-12-12)

**Cloudflare Workflows** — limits: <https://developers.cloudflare.com/workflows/reference/limits/> ·
pricing: <https://developers.cloudflare.com/workflows/reference/pricing/> ·
rules: <https://developers.cloudflare.com/workflows/build/rules-of-workflows/> ·
sleeping & retrying: <https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/> ·
Workers API: <https://developers.cloudflare.com/workflows/build/workers-api/> ·
local dev: <https://developers.cloudflare.com/workflows/build/local-development/> ·
step billing changelog: <https://developers.cloudflare.com/changelog/post/2026-07-07-workflows-billing-updates/> ·
step-limit changelog: <https://developers.cloudflare.com/changelog/post/2026-03-03-step-limits-to-25k/>

**Durable Objects / RPC / SQLite** — invoke methods: <https://developers.cloudflare.com/durable-objects/best-practices/create-durable-object-stubs-and-send-requests/> ·
rules (gates): <https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/> ·
RPC: <https://developers.cloudflare.com/workers/runtime-apis/rpc/> ·
RPC lifecycle: <https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle/> ·
SQLite storage API: <https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/> ·
pricing: <https://developers.cloudflare.com/durable-objects/platform/pricing/> ·
limits: <https://developers.cloudflare.com/durable-objects/platform/limits/> ·
alarms: <https://developers.cloudflare.com/durable-objects/api/alarms/> ·
gates blog: <https://blog.cloudflare.com/durable-objects-easy-fast-correct-choose-three/> ·
SQLite billing changelog: <https://developers.cloudflare.com/changelog/post/2025-12-12-durable-objects-sqlite-storage-billing/>

**Workers AI** — pricing: <https://developers.cloudflare.com/workers-ai/platform/pricing/> ·
JSON mode: <https://developers.cloudflare.com/workers-ai/features/json-mode/> ·
deprecations: <https://developers.cloudflare.com/changelog/post/2026-05-08-planned-model-deprecations/> ·
FP8 model page: <https://developers.cloudflare.com/workers-ai/models/llama-3.1-8b-instruct-fp8/>

**Workers / Wasm** — limits: <https://developers.cloudflare.com/workers/platform/limits/> ·
Wasm: <https://developers.cloudflare.com/workers/runtime-apis/webassembly/> ·
Wasm in JS: <https://developers.cloudflare.com/workers/runtime-apis/webassembly/javascript/> ·
web standards: <https://developers.cloudflare.com/workers/runtime-apis/web-standards/> ·
how Workers works: <https://developers.cloudflare.com/workers/reference/how-workers-works/>

**Cooperative scheduling / failure detection** — Temporal long-running activities: <https://docs.temporal.io/design-patterns/long-running-activity> ·
SWIM (Das et al., DSN 2002): <https://www.cs.cornell.edu/projects/Quicksilver/public_pdfs/SWIM.pdf> ·
Phi accrual (Akka implementation docs, after Hayashibara et al.): <https://doc.akka.io/libraries/akka-core/current/typed/failure-detector.html>

**Local Still evidence** — `docs/PERF-AUDIT.md`, `docs/COMPARISON.md`,
`SPEC.md`, `src/runtime/engine.ts`, `src/runtime/do.ts` (in this repo).
