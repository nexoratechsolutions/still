# Phase 5 Stage 1 — CPU attribution & hypothesis discovery (2026-12-13)

Scope: investigation only. **No source/compiler/runtime changes.**
Differential gate (E0 twin, 400-step) re-run and passing before all
comparative measurements. Rigs separated: `[LOCAL-NODE]`,
`[LOCAL-WORKERD]`, `[DET]`. No production runs. Raw data:
`results/p5-stage1/` (node-cpu-repro, attribution, cpuprofiles,
cold-staged). Scripts: `scripts/bench-cpu-attribution.mjs`,
`scripts/paired-bench.mjs --mode node-cpu`.

## 1. Reproduction of the CPU disadvantage

Home-shape ping, ABBA paired protocol (identical CountingCloneKv +
timestamp schedule, 7 reps × 20k ops, warmups discarded):

| Session | Still µs/op (p50) | Twin µs/op (p50) | Paired Δ | Signs |
|---|---|---|---|---|
| E0 (2026-12-13) | 3.339 | 2.997 | +0.302 [0.254, 0.342] | 0/7 |
| Cumulative audit | 3.369 | 3.076 | +0.283 [0.274, 0.381] | 0/7 |
| Stage 1 (this report) | 3.334 | 2.990 | **+0.318 [0.305, 0.346]** | **0/7** |

Three independent sessions agree: Still per-shape is ~9–11% slower
than the equivalent-semantics JS twin on this workload, CI excludes
0 every time. Ops/event identical (1 put, 0 gets both arms).

## 2. Attribution (ablations, interleaved reps, `[LOCAL-NODE]`)

| Workload | Still µs/op med | Twin µs/op med | Δ |
|---|---|---|---|
| ping/full | 3.446 | 3.154 | +0.292 |
| ping/noop-handler (floor) | 0.260 | 0.262 | −0.002 |
| ping/no-persist | 0.308 | 0.300 | +0.008 |
| ping/no-sync | 3.424 | 3.186 | +0.238 |
| ping/no-persist-sync | 0.279 | 0.285 | −0.006 |
| alarm-notify/full (rep0 only, see §6) | 1,058.6 | 6.58 | **+1,052** |
| alarm-notify/no-notify | 0.454 | 0.409 | +0.045 |

Reading:
- **Fixed floor** (async dispatch + harness): ~0.26 µs/op, identical.
  Handler logic excluding persist+sync: ~0.02–0.05 µs over floor,
  **identical both arms** (no-persist-sync Δ≈0). Dispatch, budget
  checks, day-roll, interval feed, cpu guard: no measurable gap.
- **`_now()` calls**: 2/ping both arms — ruled out.
- **SyncAlarm**: ~0.02–0.07 µs/op both arms — ruled out as the gap
  (Δ persists with sync stubbed: +0.238).
- **Persist is the gap**: stubbing `_persist` erases the delta
  entirely. Persist = counting-KV `put` = JSON.stringify (byte
  counting) + structuredClone + Map.set, identical code both arms;
  the *object being persisted* differs.

Clone-shape microbench (exact live `m` objects, isolated):
Still `m` (245 B JSON, 14 keys incl. `notifications: []`):
stringify 0.822 µs, **structuredClone 2.084 µs**.
Twin `m` (226 B, 13 keys, no notifications key):
stringify 0.817 µs, **structuredClone 1.843 µs**.
Clone Δ = **+0.241 µs ≈ the full ping delta**. V8 CPU profiles
(200k-ping loops) agree qualitatively: structuredClone is the top
self-time function in both arms (~28–34%), the rig's counting `put`
next (~20%); handler self-time ~1.8%. (Profiles include ~35%
load/transpile startup noise — disclosed, not used for deltas.)

**Caveat on absolute values:** the `[LOCAL-NODE]` rig's persist cost
is dominated by rig-imposed clone+stringify semantics mimicking DO
storage. Absolute µs do not transfer to workerd (platform
serializes natively); the *attribution* (delta lives in persisted
object shape, not handler logic) is rig-robust, and the direction
is corroborated by workerd counting-rig serialization costs (§3).

## 3. The larger finding: journal-in-row scaling (shape template)

The per-shape template stores the notification journal **inside**
the hot `main` row. Every persist therefore clones/serializes the
entire journal (empty on ping-only workloads — the +0.24 µs clone
delta above — growing to ~113 KB at the 1000-cap). Alarm workload
(rep0 design, §6): Still shape **1,058.6 µs/alarm, 113,142 put-bytes/op**
vs twin **6.58 µs/alarm, 336 B/op** (separate journal rows) and
generalized-spec **10.7 µs/alarm, 154 B/op** (also row-based journal,
independent measurement this session). The full Engine likewise
keeps journal rows passthrough outside the blob. Only the per-shape
template embeds the journal in the persisted row — a bundle-size
optimization (no put/delete/list code) traded against per-event
data cost that scales with journal size.

Why smaller bundle but slower CPU: bundle size measures *code*
bytes; steady-state CPU here is dominated by *data* serialization
of the persisted object graph. Per-shape minimized code by putting
journal state in the row; per-event runtime pays clone/serialize
of that graph every flush. Code size and data cost are independent
axes, and this rig's delta is data-plane, not code-plane.

Inherent vs avoidable:
- **Inherent** (twin pays identically): 1 coalesced put/event,
  budget/day-roll checks, alarm-sync attempt, cpu guard, async
  floor. Measured equal.
- **Avoidable**: notifications array in the hot row (shape only);
  persisted-object key-set/shape (14 keys incl. array vs twin's 13).

## 4. Cold start (separate from steady state; not conflated)

Paired protocol (cumulative + E0): Still median 52.5–54.4 ms vs
twin 32.4–32.5 ms first-ping, paired Δ ≈ +20–21 ms, signs 0/7 in
both sessions `[LOCAL-WORKERD]`. Staged attribution this session
(curl timing, repo-local app dir, 3 boots/arm ×2 sessions):
worker-isolate root fetch similar both arms (~7–10 ms after first
boot); warm ping identical (~6.5 ms); gap concentrates in
first-ping (DO spawn + ctor + alarm sync) with high variance
(Still first-ping 7.1–23.8 ms across boots vs twin 8.6–10.8 ms).
Absolute values differ sharply by rig (fetch vs curl, /tmp vs
repo-local app dir) — cold disparity is **rig-sensitive and
unattributed**; no startup claim in either direction is made from
Stage 1. Next step is in H3 below.

## 5. Memory / allocation (no unsupported claims)

- Retained-heap-after-GC proxy: Still +103 B/op vs twin +18 B/op
  (node-cpu rig) — **not** an allocation measurement (retained at
  sample instant, arena effects unexplained; inconsistent with
  shape-cpu rig where both arms measured +0.4–0.5 B/op). Classified
  UNPROVEN; do not cite as memory advantage/disadvantage.
- Actual measurements available: GC events during 200-send loops =
  0 both arms (E2 bench, perf_hooks observer); serialized bytes/op
  exact (245 vs 226 B ping; 113,142 vs 336 B alarm — §3);
  structuredClone/stringify µs exact (§2). Allocation *rate* was
  not measured by any rig in Stage 1.

## 6. Inconclusive / confounded measurements (explicit)

1. Alarm-workload reps 1–4 are degenerate (timestamps repeat per
   rep → no-op alarms, ~0.45–0.55 µs). Only rep0 (warmup+first rep,
   journal growing to cap) is a valid alarm measurement; the
   spec-vs-shape contrast (§3) used a separate fixed-schedule
   script with the same conclusion. Stage 2 must fix the schedule
   (monotonic across reps) before quoting alarm medians.
2. `[LOCAL-NODE]` absolute µs are rig-dominated (clone+stringify
   ≈ 85–90% of ping cost); workerd absolute costs differ (native
   serialization; counting rig put+get at 93 KB = 570 µs/iter).
   Only deltas/attribution transfer.
3. V8 profiles include load/transpile (~35% samples) — used
   qualitatively only.
4. Cold-start disparity: reproduced under paired-fetch protocol,
   mostly absent under staged-curl protocol — rig-confounded.
5. Retained-heap proxies contradict each other across rigs; no
   memory conclusion drawn.

## 7. Ranked hypotheses for Stage 2 (owner approval required)

**H1 — Extract shape journal from hot row (highest value).**
Move per-shape notifications from `main.notifications[]` to
`notif:<seq8>` passthrough rows (full/spec representation);
main row keeps `notifSeq` only. Migration: dual-read on load
(existing in-row journal written out to rows idempotently, key
cleared on next persist — crash-safe: row puts are keyed by seq).
Predicted: ping clone Δ erased (−0.24 µs/op `[LOCAL-NODE]`, parity
with twin); alarm 1,058→~10 µs/op class; putBytes/op at cap
113 KB→~250 B. Bundle: +~150–300 B/actor where notify used
(put/delete lines; shared helper once in multi-actor mode).
Risks: format migration correctness (differential + crash-window
tests), `/notifications` route reading rows via list (already the
spec/full pattern), journal ordering (seq keys sort lexicographically).
Acceptance: differential gate green incl. new migration test;
paired node-cpu Δ vs twin CI includes 0 or <+0.05 µs; alarm
workload (fixed schedule) <20 µs/op; counting-rig putBytes/op <500 B
at cap; perf-gate shape baselines updated only on measured change.

**H2 — Workerd persist-cost validation for H1 (measurement first).**
Extend bench-counting with Still-shaped rows (with/without journal
at cap) put-only specs: predicts workerd per-flush saving from H1
before any code change. Acceptance: put µs at 113 KB vs 245 B
quantified `[LOCAL-WORKERD]`; if workerd delta ≈0, H1's workerd
value is bytes-only and Stage 2 scope narrows to Node-rig parity.
Cost: XS (rig-only). Do this before implementing H1.

**H3 — Cold first-ping attribution.** Staged trace: worker-isolate
ready → DO spawn (ctor) → alarm sync → first event, via existing
STILL_COLD_TRACE on shape app + equivalent timing probes on twin,
≥5 alternating boots/arm, repo-local app dirs, curl timing.
Predicted: identifies whether +10–20 ms paired-fetch gap is
module-load (stream.js import graph), ctor alarm sync, or rig
artifact (fetch connection setup in paired-bench). Acceptance:
phase-level medians with signs; no code change in Stage 2 for H3
unless attribution is decisive.

Rejected/deprioritized with evidence: handler-logic micro-opts
(identical ex-persist), `_now()` reduction (2 calls both arms),
syncAlarm skips (~0.02–0.07 µs), bundle-size work (code bytes do
not drive this CPU gap).

**Next:** owner review of H1–H3. No Stage 2 implementation begun.
