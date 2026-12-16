# Still — deep research synthesis (Cloudflare + peer systems)

Date: 2026-12-12. Main-agent synthesis feeding the breakthrough
prototypes (incremental, durable-effects, specialization teams).
Tags: `[DOC]` primary docs/source · `[3P]` third-party · `[ML]` measured here.

## 1. Cloudflare platform facts that constrain design

### Startup snapshots (workerd `docs/startup-snapshot.md`) `[DOC]`
- A throwaway **zygote** isolate evaluates the whole top-level module
  graph once; its context is serialized (`v8::SnapshotCreator`) and real
  isolates deserialize it — **no top-level re-evaluation, bytecode kept**.
- Eligibility: ES modules only, **no Wasm modules**, no inspector,
  bindings must be transferable kinds (`cryptoKey`, `memoryCache`,
  `wrapped` disqualify), not dynamically-sourced. Gated rollout.
- **V8 cannot serialize WebAssembly objects**: any top-level Wasm
  creation/instantiation fails the zygote → worker falls back to full
  evaluation on every isolate. Lazy (request-time) instantiation is safe.
  → Any future Wasm use in Still must be lazy, never top-level, or it
  silently forfeits the snapshot fast path in production.
- Local `wrangler dev` measures are pessimistic for cold start: dev
  isolates re-evaluate (inspector/dev paths), production restores.

### Durable Objects gates + storage billing `[DOC]`
- Input gates close during storage ops; non-storage awaits (fetch, AI,
  another DO) open the gate — events interleave. Output gates hold
  responses until relevant writes commit. (Still mitigates with
  SerialChain + drain-before-flush; see RUNTIME.md.)
- SQLite-backed storage bills **rows read/written** (free 100k written/day):
  every `kv.put`/`setAlarm` is a row. Our blob coalescing (1 row/event)
  and counter buffering are aligned with this; `transactionSync` cuts
  round-trips, not rows.

### RPC `[DOC]`
- Typed RPC methods avoid subrequest serialization; **pipelining**
  (sending dependent calls without awaiting) is documented headroom
  Still does not use (single RPC per event).

### Workflows / Queues / Hyperdrive / Cache `[DOC]`
- Workflows: `step.do` retryable units, `step.sleep` ≤365d does not count
  toward step ceiling but **does bill**; free 3,000 steps/day.
- Queues: per-message `ack()`/`retry({delaySeconds})`, batch
  `ackAll()`/`retryAll()`, DLQ after max retries (default 3 observed locally).
- Hyperdrive: `localConnectionString` bypasses Hyperdrive entirely in
  local dev (direct driver→DB); production pooling/caching lives in the
  provisioned config — our local PG proof exercises the driver path only.
- Cache API: zone-level cache; not available on `workers.dev` subdomains
  in production either (custom domain needed) — local put+match works in
  workerd dev after explicit max-age (measured here).

## 2. Peer systems — what they do well, where they fail

### Temporal / Restate / DBOS (durable execution) `[DOC]`
- Deterministic replay: on recovery, executed steps are replayed from
  Event History/Journal and skipped by recorded results. Cost is
  **O(history)** CPU per recovery and grows with workflow length;
  determinism constraints leak into user code (no wall-clock/random
  outside activities, versioning pain on code changes).
- Restate virtual objects serialize handlers per key and journal flexibly
  (less determinism discipline than Temporal) — closest cousin to DOs,
  but state is rebuilt by replaying the journal in memory.
- **Still contrast**: actor continuation is explicit `(state, nextAlarm)`
  in storage — wake cost is O(state), not O(history), no replay, no
  determinism constraints on user hooks. That is a genuine structural
  advantage for long-lived expectation actors (months-long watches).

### Salsa / Adapton / Differential Dataflow (incremental) `[DOC]`
- Salsa: demand-driven memoization with dependency tracking **and durable
  incrementality** (revisions persisted across restarts; rust-analyzer
  scales to whole-workspace recomputation). Adapton: demand-driven
  incremental with explicit thunks/graph. Differential Dataflow:
  incremental operators witharrangement maintenance at scale.
- Still's derived today: lazy per-actor memoization, in-memory per wake.
  Opportunity: **persisted revisions** (derived values survive wakes
  validated by revision stamps — cold wake reads validated values, zero
  recompute) and **cross-actor aggregates** maintained incrementally
  (area quorum is a hand-built special case of this).

### Orleans / Akka (virtual actors) `[DOC]`
- Transparent grain persistence + reminders (timers) with at-least-once
  delivery; developers hand-roll idempotency. Still's proof-closure +
  per-message settlement + budgets are the typed version of this.

### Fastly Compute / Lambda SnapStart `[3P/DOC]`
- Fastly: Wasmtime AOT modules instantiate in ~35µs (vendor figure) —
  but that is Wasmtime, not CF's V8 (our measured V8 wasm instantiate:
  0.22–0.98ms). Not portable to Cloudflare.
- SnapStart: snapshot-restore cold starts (like CF zygote) with
  uniquenessEntropy caveats; validates the snapshot approach generally.

### Unison (content-addressed code) `[DOC]`
- Definitions addressed by hash: never compile the same code twice,
  duplicate definitions collapse. For Still: content-addressed derived
  expressions / actor code versions could dedupe kernel compilation and
  cache validated deriveds by expression hash across instances — a
  cross-instance memoization JS cannot express.

## 3. Candidate breakthrough directions (ranked, pending prototypes)

1. **Durable effects journal** — one declaration (`alert`, queue send,
   webhook) compiles to record-intent → execute → mark-done, with
   idempotency keys derived from actor+sequence. Exactly-once *effects*
   (not just deliveries) across alarms/queues/workflows, crash-safe.
   JS devs hand-roll this per app and usually get it wrong (see P0s found).
2. **Durable incremental derived** — Salsa-style persisted revisions +
   cross-actor aggregate maintenance compiled from declarations.
   Cold wakes read validated deriveds; aggregates stay current without
   polling or fan-out reads.
3. **Compile-time cost certificates** — static proofs/bounds: max alarms,
   invocations, writes, neurons per day per actor derived from syntax
   (timers × budgets), emitted as a build report JS/TS cannot produce.
4. **Whole-program specialization** — minimal per-shape actors; measured
   small (parse ~0.9ms local proxy) — likely rejected as primary bet.
5. **Event-sourced actor replay** — bounded event journal in blob +
   deterministic replay CLI for debugging/audit (Temporal-style history
   without replay-tax on the hot path: replay is offline tooling).

## 4. What would prove it

Per-aspect measurable criteria are defined in each prototype doc
(`docs/PROTO-*.md`): duplicate-effect counts under crash injection,
recompute counts per workload pattern, cold/warm/bundle deltas on
identical rigs. A direction ships only if it wins end-to-end on its
target workload without regressing the sentinel/queue/alarm suites.
