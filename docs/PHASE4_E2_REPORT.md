# Phase 4 E2 — Eliminate unnecessary DurableFx deep cloning (2026-12-13)

Objective: remove avoidable JSON deep-clone overhead in DurableFx
while preserving every durability/isolation/crash-recovery/dedupe
guarantee, persistence ordering, and FX work-key/ALS behavior (E1).
Target: ≤200 µs/send at the done-window cap (profiling baseline
~641 µs/send at a ~93 KB row; this session's bench row is 142,249 B,
see §2). **Target met in-process: ~35 µs/send.** E1 and all prior
gates intact (plus one new fx-send gate, §5). Phase 3 report untouched.

## 1. Clone trace (pre-change code)

Two clone sites, both whole-row `JSON.parse(JSON.stringify(row))`:
- `load()` — once per instance (first touch). Purpose (code comment):
  in-memory mutation must never leak into a by-reference store;
  un-persisted edits must vanish with the instance (crash semantics).
- `persist()` — every intent/done write: 2× per `send()`, 2× per
  `sendBatch`, 1× per `replayPending()` finish.

Mutation audit of everything reachable from `this.row`:
`nextSeq++`; `pending.push` (send/sendBatch); `pending = filter(...)`
(finish reassigns); `done.push`; `done.splice` (window trim).
`FxPendingEntry` objects are created complete and **never mutated
afterwards** anywhere in the codebase; `done` entries likewise.
Entry `body` is the caller's object — the one freely mutable input.

## 2. Reproduction (pre-change, E0 paired protocol)

`scripts/bench-fx-send.mjs` (new): original-logic replica vs current
`DurableFx`, ABBA blocks, identical counting by-reference store,
prefill 1024 keyed sends (~142 KB row — fx ids + slice-like keys are
longer than the Stage-1 probe's row), warmups discarded, 7 reps ×
200 sends/block. Pre-change session: old replica p50 **1,142.7 µs/send**,
current (then identical code) 1,138.0 — replica validated (paired
median Δ +6.8 µs, CI includes 0). Clone microbench: JSON round-trip
of the 142,249 B row = **574.5 µs** ×2/send ≈ the entire send cost.
Puts/send = 2.00 both arms throughout (E2 does not change ops).

## 3. Change (smallest semantics-preserving design)

`src/runtime/effects.ts` only:
- `snapshotRow()`: `{...row, pending: entries copied, done: entries
  copied}` replaces both JSON deep clones (`load` + `persist`).
  Everything DurableFx mutates (row scalars, both arrays, entry
  objects) is structurally isolated from any by-reference store —
  the exact guarantee the clone comment required.
- `ownedBody()` at entry creation (`send` + `sendBatch`): object/array
  bodies are JSON-round-tripped once so the journaled entry owns its
  body; caller mutation afterwards cannot rewrite the intent in any
  store. Primitives pass through. (Pre-E2 this isolation was provided
  incidentally by the persist-time whole-row clone — for by-reference
  stores only; production stores serialize synchronously at put.)
- Transport envelope still built from the caller's original `body`
  argument exactly as before; stored/replayed body is the owned copy.
  For JSON-value bodies (the only kind a platform queue accepts) the
  owned copy is value-identical. Exotic bodies (BigInt fields, Dates,
  `undefined` props) are normalized at journal time instead of at
  platform-send time — documented behavior clarification, §6.

Persistence ordering unchanged: intent persist → platform send →
done persist, same keys, same 2 puts/send (batch/replay likewise).

## 4. Results (paired ABBA, 3 independent sessions post-change)

| Session | Old replica p50 | Current p50 | Paired Δ (old−new) | Signs |
|---|---|---|---|---|
| 1 | 1,134.7 µs | 34.9 µs | +1,095.1 [1090.0, 1104.8] | 7/7 |
| 2 | 1,130.7 µs | 34.8 µs | +1,098.4 | 7/7 |
| 3 | 1,113.2 µs | 35.0 µs | +1,078.6 | 7/7 |

- **≤200 µs/send target: met with ~5.7× margin** (34–35 µs) in every session.
- Storage ops unchanged: 2 puts/send both arms, all sessions.
- Serialized bytes unchanged: row JSON 142,249 B both arms.
- GC reality check: 0 GC events during 200-send loops in either arm
  (sessions 2–3, perf_hooks observer). Retained-heap-after-gc proxy
  moved +296–298 B/op (new) vs +53–54 B/op (old) — **not** allocation
  evidence (retained-at-sample includes allocator arena state; the
  store's retained row bytes are identical at 142,249 B JSON both
  arms). No allocation-rate claim is made from heap deltas.
- Workerd: `scripts/e2e-durable-fx.sh` passes (duplicate `job:7`
  suppressed, `job:8` processed). Note the in-process win excludes
  platform serialization at put (by-reference rig): in workerd each
  persist still serializes the 142 KB row at the platform boundary
  (counting rig: ~285 µs per put+get op at 93 KB `[LOCAL-WORKERD]`).
  E2 removes the duplicate JS-side clone; a workerd end-to-end
  send-cost measurement at cap was not run in E2 and the workerd
  benefit is bounded by the clone share — stated, not claimed.

## 5. Correctness evidence

- Crash boundaries: `bench-durable-fx-boundaries.mjs` —
  **ALL DOCUMENTED GUARANTEES HELD** (S1–S7 incl. slice replay).
- Crash bench: `bench-durable-fx.mjs` — naive duplicates 48, DurableFx 0.
- New mutation-isolation tests (`tests/still.test.ts`, by-reference
  MemoryStore): (1) caller mutates body (nested + new field) after a
  crash-after-send; hard-killed replay resends the journaled snapshot
  with the identical fx id; (2) stored snapshot object is isolated
  from later live-row pushes/splices/nextSeq edits. Both pass.
- FX e2e in workerd/Miniflare passes (above); E1 ALS work-key behavior
  untouched (no do-fx/do-base changes in E2).
- New regression gate (justified: 32× margin, tight IQRs across
  3 sessions): perf-gate now checks fx send at cap ≤200 µs/op
  (`bench-fx-send --reps=3 --ops=100`, measured 34.0–34.1). Existing
  gates unchanged otherwise.
- Full verify: **172/172 tests** (170 + 2 E2 isolation tests),
  PERF GATE PASS incl. new fx gate, boundaries held.

## 6. Limitations & documented behavior clarifications

- Object/array journaled bodies are JSON-normalized at entry creation
  (was: at persist clone / platform serialization). Bodies must be
  JSON values to reach a platform queue; primitives untouched.
  Bodies with `toJSON` behave as any JSON serialization would.
- The win is measured `[LOCAL-NODE]` (clone CPU). Workerd sends still
  pay platform serialization per persist (2×/send at cap) — that is
  E3 territory (fxSeen/row-size), not claimed here.
- Retained-heap proxy anomaly (+298 vs +54 B/op) is unexplained and
  explicitly not used as allocation evidence; GC-event counts (0)
  and exact serialized bytes are the reported memory measurements.
- `sendBatch` with many items clones each body once (proportional to
  bodies, not the row); batch persist still snapshots the row twice
  total (intent + done), same as before.

**Next:** owner review before E3 (fxSeen compact encoding). No E3
work started.
