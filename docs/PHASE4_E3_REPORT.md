# Phase 4 E3 — Reduce DurableFx fxSeen serialization (2026-12-13)

Objective: shrink the `meta:fxSeen` data serialized in every blob
flush at the 1024-id cap (measured 55–61 KB) without weakening
deduplication, crash recovery, atomicity, or ordering. E1/E2 behavior
and gates intact; Phase 3 report untouched.

## 1. Lifecycle (traced)

Consumer path (`src/runtime/do-base.ts` queue handler →
`handleStillEventInner`): fx id extracted from the envelope;
`fxSeenHas` checked **before** the handler runs (deduped → ack, 0
marginal rows); after handler + hook drain + aggregate pushes,
`fxSeenAdd` buffers the mark in the blob buffer and the same
`blobStore.flush()` commits seen-mark **atomically with handler
state/effects**. Crash before flush ⇒ redelivery reprocessed
(documented at-least-once); crash after ⇒ deduped. The seen set lives
inside `blob:main`, so every flush serializes it (platform put).
`effects.ts` helpers mirror the same semantics for test/consumer
code paths. IDs are `sfx1.<actor>.<instance>.<incarnation>.<seq>` —
highly structured, which is what makes compression possible.

**Rejected by design:** moving fxSeen to a separate row. A separate
put either commits seen-before-handler (crash ⇒ deduped but never
processed = loss) or after-handler (crash in between ⇒ duplicate
processing) — both weaken the atomicity guarantee. The compact
encoding therefore stays under the same blob key.

## 2. Candidate representations measured `[LOCAL-WORKERD]`

Counting rig (`bench-counting`, put+get per iteration, 5 reps,
order rotated; `results/p4-e3/counting-packed.json`):

| Representation | Serialized bytes | µs/iter p50 | Verdict |
|---|---|---|---|
| v1 `{ids:[...]}` (current) | 61,449 B | 85 (80 in prior session) | baseline |
| v2 nested pairs `[[gi,seq],...]` | 11,331 B | 225 | **rejected**: 1024 sub-arrays serialize slower despite fewer bytes |
| v2 flat mixed array | 9,283 B | 75 | viable, slower than packed |
| **v2 packed string** `"gi.seq,..."` | **9,283 B** | **15** | **chosen: −85% bytes, −82% put+get time** |

Serialization cost in workerd tracks object-graph nodes, not just
bytes — the packed single string is one node. Per-flush saving is
the put half of the put+get delta (~35 µs at cap); the rig measures
put+get pairs, reported as such.

## 3. Implementation

Stored form (same key `meta:fxSeen`, same flush):
`{v:2, g:[<actor>.<instance>.<inc>,...], e:"<gi>.<seq>,...,~<foreign>"}`.
Arrival order preserved exactly (packed token order = FIFO order);
foreign ids ride as `~`+URI-encoded tokens; sfx1 ids with
non-canonical seq tails (leading zeros) stay verbatim foreign.
Decoding dual-reads legacy v1 `{ids}` (first add after upgrade
rewrites as v2).

Placement (measured lesson, see §5): the incremental encoder lives
in the **fx variant** (`do-fx.ts` overrides `fxSeenSet/Has/Add`),
maintaining the packed string with O(1) append/evict per add and
dead-group compaction at load. `effects.ts` helpers encode
straightforwardly on add (test/consumer paths). Base (lite/ai)
keeps the original compact v1 methods — lite/ai bundles are
byte-identical to post-E1 (perf-gate baselines unchanged).

Encode/decode CPU `[LOCAL-NODE]`: straightforward helpers
277 µs encode / 232 µs decode at cap (once per wake in the adapter;
amortized over the isolate's events). Break-even vs per-flush
platform saving is ~6–7 flushes/wake: long-lived isolates win on
CPU too; single-event wakes may net CPU-negative while still saving
serialized bytes. Stated, not hidden.

## 4. Results

- Serialized fxSeen per flush at cap: **61,449 → 9,283 B (−85%)**
  `[DET]` (Home/kitchen-shaped ids; 55–61 KB family by id length).
- Workerd put+get at cap: 85 → **15 µs/iter** packed (counting rig,
  5 reps, p25=p50=p75=15); ops counts unchanged (200 puts + 200 gets
  per spec run both forms).
- Bundle: lite/ai **unchanged** (sentinel 39.11/12.63, minimal
  29.25/9.50 KiB — E1 baselines still pass). FX builds carry the
  encoder: durable-fx example 51.47/16.58 KiB with flag retained
  (one-time ~2 KiB of code vs ~52 KB saved on every capped flush).
- Storage operations per event: unchanged (same blob key, same flush).

## 5. Regression caught during E3 (fixed before commit)

First implementation placed the incremental encoder in `do-base`
(all variants). Perf-gate caught lite/ai bundle growth
(minimal 29.25→30.92 KiB, sentinel gzip over gate) — code paid by
every lite app for a path only fx builds exercise. Fixed by moving
the encoder behind the fx-variant override (§3); lite/ai returned
to exact E1 baselines. The gate doing its job is recorded here as
evidence the gate set is load-bearing.

## 6. Correctness evidence

- New E3 tests (`tests/still.test.ts` ×3): ≤12 KB serialized at cap;
  v1 dual-read → v2 migration incl. dotted-instance, leading-zero,
  trailing-dot and comma/tilde foreign ids round-tripping in order;
  200-step multi-incarnation FIFO eviction vs reference model with
  reload-per-add (encode+decode exercised every step).
- `bench-durable-fx-boundaries.mjs`: **ALL DOCUMENTED GUARANTEES HELD**
  (helpers path, S1–S7).
- `scripts/e2e-durable-fx.sh` (adapter path, workerd): duplicate
  `job:7` suppressed, `job:8` processed — dedupe across events with
  v2 stored in the blob.
- Full verify rc=0: **175/175 tests**, PERF GATE PASS (incl. E1
  baselines and E2 fx-send gate), boundaries held.

## 7. Limitations

- **Rollback:** pre-E3 code reading v2 sees no `ids` → empty window
  (dedupe lost; at-least-once fallback). Deploy v2 before any
  rollback consideration; variant switches on existing DO storage
  (bindings→lite) likewise lose the window (lite reads v1 only).
  Documented in code comments.
- Decode-at-load (~180–230 µs `[LOCAL-NODE]`) is paid once per wake;
  single-event wakes may not recoup it in CPU (bytes still saved).
- Pathological producer churn (1024 distinct incarnations in one
  window): groups table ≈ ids table size — no worse than v1, no win.
- Foreign-id tokens lengthen via URI-encoding (helper paths only;
  production fx ids are always `sfx1.*`).

**Next:** owner review before E5 (per-actor template factoring) or
E6 (derived in specialization). No further experiments started.
