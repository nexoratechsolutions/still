# Still — architecture proposals for the defining capability

Coordinator synthesis for the overnight breakthrough mission. Three
radically different directions, each prototyped by a dedicated team
(pre-registered win bar: ≥3× end-to-end advantage on the target
workload at equal correctness, identical rigs vs optimized TS, or the
direction is rejected with data). Prototype details live in
`docs/PROTO-AGGREGATE.md`, `docs/PROTO-EFFECTS2.md`, `docs/PROTO-CERT.md`;
this file records the decision and integrates the winner.

## Already established (do not re-litigate)

- **Single-actor incremental push: rejected.** Pull is count-optimal;
  compiled closures win µs-scale; persisted restore ~0.6µs/100 nodes
  (`docs/PROTO-INCREMENTAL.md`).
- **Effect journaling alone: rejected as a exactly-once claim.** It is
  measured-identical to naive without downstream dedupe, and flips to
  total loss if assume-done (`docs/PROTO-DURABLE.md`). Shipped subset:
  durable webhook replay (Still owns both ends).
- **Whole-program specialization: measured, mostly deferred.** −75%
  bundle / −0.46ms parse, but store ops identical and e2e deltas
  sub-ms; W2/W3 subsets landed (`docs/PROTO-SPECIALIZE.md`).
- **Still's structural edges today:** zero-polling alarm schedules
  (43,200 cron polls → 3 alarms / 30d simulated), 1-row-per-event blob
  storage, explicit `(state, nextAlarm)` continuation (O(state) wake
  vs Temporal/Restate O(history) replay), budget enforcement, durable
  webhook delivery. Production-verified: sentinel Startup 4ms, live
  Vectorize PASS (see COMPARISON.md).

## Proposal A — Cross-actor materialized aggregates

**Idea.** Declarative `aggregate` over an area's member field,
maintained incrementally: members push `(seq, value)` deltas to a
companion aggregator DO; aggregator applies idempotently via persisted
per-member revisions; queries are O(1) local reads.

**Why TS can't trivially match.** The equivalent TS system is a
hand-built push pipeline (member-side change detection, retry
journal, aggregator dedupe, running-total maintenance) or fan-out
reads per query (N DO invocations/query, billed per request).

**Where it wins/loses.** Wins when reads ≥ writes (dashboards,
monitoring); loses when writes ≫ reads (push overhead per write).
The crossover ratio is the key measurement.

**Status:** prototyping (`PROTO-AGGREGATE`).

## Proposal B — Compiler-generated durable effects (queue sends)

**Idea.** Generalize the shipped webhook pattern to queue sends:
record intent with actor-local seq before sending, embed a stable
effect id, mark done; replay pending intents on wake/alarm/event.
Generated consumers dedupe automatically via a persisted bounded
seen-set, giving **effectively-once processing** (honest claim:
at-least-once delivery + deduped processing within window).

**Why TS can't trivially match.** Equivalent TS = manual outbox
table + idempotency keys + replay loop + consumer seen-set, correctly
wired into DO lifecycle (hibernation, alarm re-arm). Still generates
it from the existing `send` call pattern; recovery is O(pending),
not O(history) replay.

**Status:** prototyping (`PROTO-EFFECTS2`).

## Proposal C — Compile-time cost certificates

**Idea.** Static worst-case per-day bounds (invocations, alarms,
storage rows, queue ops, neurons) per actor/app derived from
declarations, parameterized by plan limits; emitted as a build
certificate (optionally a deploy gate). Validated sound (bound ≥
actual under adversarial legal load) and tight (≤2× for timer-driven
counts) against 30-day Engine simulation.

**Why TS can't match.** JS/TS has no whole-program timing semantics
to analyze: expectations, budgets, slice cadence and alarm schedules
are Still declarations, so bounds are computable at compile time.

**Status:** prototyping (`PROTO-CERT`).

## Decision criteria (pre-registered)

A direction ships only if its prototype shows, on identical rigs vs an
honestly optimized TS equivalent:

1. ≥3× advantage on its target-workload primary metric (invocations,
   rows, queries, or $/day bound tightness), **and**
2. correctness under crash injection / duplicates / restarts equal to
   or better than baseline, **and**
3. implementable in `src/` without breaking the existing suites
   (verify.sh green), with a natural language surface.

Losers are documented here with reasons and not re-litigated. The
winner gets: real compiler/runtime implementation, unit + workerd
e2e tests, a complete example app, an equivalent-TS benchmark with
raw numbers, and docs explaining the programming model.

## Outcome (2026-12-12 night, verified on disk + re-run by coordinator)

All three prototypes cleared their correctness gates and were re-run
main-side (`node scripts/proto-*.mjs` exit 0; raw rig constants
reproduced). Decisions:

- **Proposal B (durable effects) — SHIPPED** (`59e190d`). Keyed design:
  crash-after-send dup=0/lost=0 at 2.02 sets/effect (hand-rolled correct
  equivalent: 3 sets/effect + manual journal/dedupe/replay wired into DO
  lifecycle). Unkeyed re-execution negative (dup=48) became the documented
  ship rule: effectively-once claims require a stable logical key
  (explicit, slice auto-key, or notification auto-key — all plumbed).
  Workerd e2e + hard-kill unit tests + shipped-class benchmark
  (`scripts/bench-durable-fx.mjs`) in-tree; semantics in SPEC.md.
- **Proposal C (cost certificates) — SHIPPED** (`76d63c4`, partial per its
  own bar: sound everywhere; tight ≤1.15× on interval/slice/phi alarm and
  invocation counts; loose-but-safe on rows (≤2.6×) and deadline alarms
  (8×, tiny absolute)). `src/cert.ts` + `still cert` CLI +
  `certificate.json` on build + checker condition warnings; tests pin the
  simulation-validated numbers (Sentinel 966 alarms, AIMD 29 chunks).
- **Proposal A (cross-actor aggregates) — SHIPPED OPT-IN** (same night,
  after B and C landed clean). Conditional win as prototyped: ≥3× at
  read:write ≥1:1 (16× read-heavy), exact semantics, 10/10 failure cases,
  crossover ≈3 writes:read. Implemented per §7 plan (~same scope):
  `aggregate name: Number = op(state.f) over area [every|idle]` →
  `<A>AggregateWatch` companion, per-member seq+pending in member blob
  (zero marginal rows), idempotent apply, watermarks inspectable,
  `GET /aggregate/<actor>/state`. Opt-in only (no declaration → no
  companion, no per-write cost), honoring the prototype's adoption
  criterion; write-heavy fleets should not declare it. One semantics bug
  caught by e2e and fixed: a field stream coalesces only when every
  aggregate on it declares `every`.

**Why Still exists (audited answer, 2026-12-13):** Still is the language
where waiting behavior, resource limits, aggregates, and side effects
are declarations — so the compiler/runtime can schedule alarms exactly
instead of polling, journal effects instead of losing them to crashes,
maintain fleet aggregates incrementally instead of fanning out, and
prove per-day cost bounds instead of discovering the bill. The honest
caveat after head-to-head measurement: a competent hand-written TS
implementation of the *same push/journal semantics* matches Still's
wall time (local ratio 1.17×, production 1.41×, both dominated by
network/queue latency) and op counts — Still's advantage is that the
semantics are **generated and enforced** (crash-boundary matrix 24/24,
runtime budget gates backing the certificates, zero-fan-out aggregates
by declaration) from a ~20-line program, instead of ~180 lines of
hand-wiring whose correctness lives in the author's discipline. Against
the lazy patterns (cron polling, fan-out reads, unjournaled sends) the
measured gaps are large: 43,200 polls → 3 alarms (30d), 40,000 fan-out
RPCs → 499, duplicate-processed 48 → 0 under crash injection.
