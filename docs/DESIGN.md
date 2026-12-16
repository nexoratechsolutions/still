# Still Design

## Thesis

Most edge programs are not request→response functions. They are **expectations
over time**: a ping that must keep arriving, a payment that must arrive by a
date, a document that must not expire unnoticed. Still makes two things
first-class that every other model treats as boilerplate:

1. **Expectation** — "this must happen, by when, and what happens if it doesn't"
2. **Budget** — "this program may spend at most X CPU / writes / requests / neurons"

The compiler turns expectations into Durable Object alarms (zero idle cost,
no polling) and budgets into compile-time estimates plus runtime enforcement
on the exact metered units Cloudflare charges for.

## Why Cloudflare is the only substrate that makes this language natural

- **Durable Objects** = virtual actors (Orleans/Erlang lineage) with attached
  SQLite storage and hibernation: a waiting program costs nothing while asleep.
- **Alarms** are guaranteed at-least-once, self-reschedulable timers — the
  documented primitive for "many timers, one alarm". (A published case study
  showed a cron trigger silently never firing for a dead-man switch; the fix
  was exactly this self-rearming alarm pattern.)
- **Concrete quotas** give budgets physical meaning: 10ms CPU/invocation and
  1,000 KV writes/day on free are the walls programs actually die on.
- **Email + fetch triggers** are the event sources expectations watch.

## Architecture

```
.still source
  -> lexer (single pass, hand-written)
  -> parser (recursive descent + precedence climbing)
  -> checker (refs, cycles, types, expectation wiring, budget warnings)
  -> cost report (events/day, writes/day, cpu estimate, polling avoided)
  -> codegen
       src/actors.ts   one StillActor subclass per actor + embedded config
       src/index.ts    router Worker (DO RPC fast path, email forwarding)
       wrangler.jsonc  SQLite-backed DO classes
  -> runtime (copied into generated app)
       engine.ts  pure, storage-agnostic expectation/budget engine
       do.ts      Durable Object adapter (sync KV store, alarms, RPC)
```

Key decision: **compile to TypeScript, no custom VM.** Penelope proved a
stack-capturing VM is a multi-year surface (VM, JIT, debugger, self-hosting).
Still's continuations are explicit — (actor state, next alarm) — so codegen
to idiomatic TS + the platform's own V8 JIT keeps the compiler small and the
generated code fast. The runtime interprets a *compiled config*, but with
precomputed dispatch maps and in-memory caches the hot path measured
0.89µs/event locally (before RPC/alarm-sync optimizations).

## Performance principles (measured, see docs/COMPARISON.md)

- **No polling, ever.** Expectations compile to one alarm at the exact next
  deadline. A 30-day deadline watch costs 3 alarm invocations, not 43,200
  cron sweeps.
- **Alarm-sync quantization.** On a ping stream the platform `setAlarm` is
  not called per ping: an existing alarm at-or-before the next deadline is
  kept; it fires, rechecks state, and reschedules. Fewer platform storage ops.
- **RPC, not subrequests.** Generated Workers call `handleStillEvent` via
  Durable Object RPC instead of `stub.fetch` serialization. Local workerd
  ping latency: ~6.2ms median vs ~9.3ms for an equivalent fetch-based
  hand-written DO (20 curls, loopback; platform floor included).
- **Skip unlimited-budget writes.** Counter writes only happen when a
  budget is actually declared. A ping with unlimited budgets does 2 storage
  writes (state + expectation meta) and 0 steady-state reads.
- **Cached day keys.** Budget counters key by UTC day without allocating a
  `Date` per operation.
- **Write batching where it is safe.** `WriteBatcher` collapses counter-style
  writes (10,000 sets → 24 sink writes/day at hourly flush). Critical state
  is never buffered — the tradeoff is explicit.
- **Row diet (1 row/event).** SQLite DO storage bills per row written
  (free 100k/day): naive state+meta = 2 rows/ping = 172,800/day at 1 ping/s.
  `BlobKvStore` coalesces all state+meta writes of a unit of work into one
  `blob:main` row per flush (86,400/day at 1/s — inside the free limit),
  with legacy per-key fallback reads. Budget counters are additionally
  buffered in memory (flush every 100 bumps / on alarm).
- **Time-slicing.** The `slice N run hook` action processes a payload in
  budgeted chunks: first chunk on the event, continuations from the actor
  alarm with persisted progress — work that would blow the 10ms wall in one
  invocation completes across many. (Automatic transformation of arbitrary
  loops is future work; slice is explicit.)
- **Incremental derived values.** Memoized with transitive dependency
  invalidation (Adapton idea, simplified): unrelated writes don't recompute.
- **Small boot surface.** Zero runtime dependencies; generated bundle is
  ~10KB minified. CLI check: ~30ms / 48MB RSS locally vs Penelope's
  ~41ms / 57MB (both Node-process baselines — edge boot is isolate-based
  and hibernation makes idle memory zero).

## Safety principles

- Typed state; checker rejects unknown refs, derived cycles, type mismatches
  (including set/mark/now() field-type rules), unfed expectations, duplicate
  bindings, and warns when a CPU budget exceeds the platform's free-tier wall.
- Generated Workers gate actor routes behind an optional shared-secret
  (`STILL_ACTOR_TOKEN`, constant-time compare, open only when unset for
  local dev) and reject event bodies over 8 MiB before dispatch.
- Bindings fail fast: `this.bindings.*` throws a named error when a binding
  is unconfigured, instead of a platform TypeError deep in a hook.
- Bounded everything: notification journal retention cap, per-day budgets
  that reject cleanly instead of platform 429s, actor-isolated storage.
- Idempotent alarms: expectation firing marks state *before* notifying, so
  at-least-once alarm retries cannot double-fire.
- No manual memory, no unbounded user loops in the DSL (actions are a closed
  vocabulary; custom logic goes through the `run` hook).

## Known, deliberate limits (v1)

- `parse-due` is deterministic regex extraction (0 neurons), not AI.
- CPU budget enforcement is wall-clock approximation + compile-time estimate.
- No Wasm kernels: local measurement (AssemblyScript fib(28) vs JS) shows
  Wasm ~1.36× on sustained recursion but JS wins on tiny derived expressions
  and startup; compiler heuristic for large derived graphs is future work.
- `run` hooks are synchronous fire-and-forget.
- One alarm per actor (platform constraint) multiplexes all expectations —
  fine at actor scale, documented in SPEC.
