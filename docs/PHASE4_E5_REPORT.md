# Phase 4 E5 — Reduce per-actor generated-code duplication (2026-12-13)

Owner review note: E6 was accepted and closed with its mixed results
preserved exactly (capability exclusions kept, capability-using
regressions documented, webhook extraction rejection recorded).
This report covers E5 only and does not alter E6 verdicts,
baselines, or its report.

## 1. Baselines (pre-change, deterministic)

Multi-actor programs (2 minimal ping actors; 2 interval+finite-budget
actors with distinct constants), esbuild-alone minified bytes:

| Program | Single-actor | Two-actor | Marginal / extra actor |
|---|---|---|---|
| shape minimal pair | 3,838 B | 5,688 B | 1,850 B |
| spec minimal pair | 6,488 B | 9,140 B | 2,652 B |
| shape Home pair | 5,639 B | 9,735 B | 4,096 B |
| spec Home pair | 10,819 B | 17,815 B | 6,996 B |

Attribution (generated `actors.ts` spans): duplicated identical
sections per actor — fetch ≈1,222–1,651 B, alarm logic ≈1,190 B
(shape), notify 401–509 B, syncAlarm 439–626 B, persist/dayRoll/
nextAlarm ≈600 B, plus handleStillEvent prologue/epilogue. Unique
per actor: handler bodies, state defaults, interval constants.

## 2. Change

Multi-actor programs (≥2 actors) in both specialized templates now
emit shared helper functions once per generated file; per-actor
methods become one-line delegates. Single-actor emission is
byte-identical to before (verified: shape-min 3,838 B, spec-min
6,488 B, shape-Home 5,639 B, spec-Home 10,819 B esbuild unchanged),
so E1/E3-era single-actor perf-gate baselines are untouched.

Shape template shared helpers: `_shInit` (main-row load/defaults/
alarm seeding), `_shPersist`, `_shNotify`, `_shDayRoll`,
`_shNextAlarm` + `_shSyncAlarm` (constants as params), `_shAlarm`
(event/after/suspect/targets as params), `_shFetch` (actor name +
stateOf lambda as params). Handler bodies stay per actor (flattened
in-place, collector/counters/epilogue unchanged).

Spec template shared helpers (blob format preserved — identical
store-op sequences): `_shNotify`, `_shDispatchWebhook`/
`_shReplayWebhooks`/`_shWebhookUrl` (webhook builds),
`_shRecompute`, `_shSyncAlarm`, `_shCallHook`/`_shDrainHooks`,
`_shAlarmInner` (intervals + finite + webhook as params),
`_shGetState`, `_shFetch`. Deliberately **not** factored in spec:
`_init`, `_loadCaches`, `_rollDay`/`_bump`/`_flushCounters`,
`_setState`, `_expMeta`/`_saveExpMeta`, `_inner` handler logic —
remaining duplication there (~1.6 KB marginal on spec-minimal pair)
is documented in §5 rather than forced.

No runtime dispatch added to hot paths beyond one delegate call
per persist/notify/fetch (handleStillEvent itself stays inline
per actor in both templates).

## 3. Results (deterministic, `results/p4-e5/`)

| Program | Before | After | Δ esbuild | Upload before→after | Gzip before→after |
|---|---|---|---|---|---|
| shape minimal pair | 5,688 B | 4,717 B | **−971 B (−17%)** | 5.76→4.88 KiB | 1.84→1.96 KiB (up) |
| spec minimal pair | 9,140 B | 8,135 B | **−1,005 B (−11%)** | 9.19→8.25 KiB | 2.77→2.85 KiB (up) |
| shape Home pair | 9,735 B | 7,352 B | **−2,383 B (−24%)** | 9.71→7.52 KiB | 2.54→2.67 KiB (up) |
| spec Home pair | 17,815 B | 14,862 B | **−2,953 B (−17%)** | 17.68→14.90 KiB | 4.02→4.17 KiB (up) |

Marginal cost per extra actor: shape-min 1,850→879 B (−52%),
shape-Home 4,096→1,713 B (−58%), spec-min 2,652→1,647 B (−38%),
spec-Home 6,996→4,043 B (−42%). Raw/upload bytes fall materially;
gzip rises slightly (+0.08–0.15 KiB) because the removed repetition
was highly compressible — both metrics reported, neither hidden.

## 4. Correctness & runtime evidence

- **Differential (before any timing):** 4 new multi-actor tests in
  `tests/specialize.test.ts` — shape+spec × minimal-pair and
  interval-pair with distinct constants/state names, 200–250 seeded
  steps per actor vs full Engine (state/notifications/next-alarm/
  results every step; spec also asserts identical blob contents).
  All pass. Existing single-actor differential suites unchanged.
- **Generated-code typecheck:** multi-actor shape app `tsc --noEmit`
  clean (helpers use `any`-typed self, consistent with template style).
- `[LOCAL-NODE]` CPU (`scripts/bench-multi-cpu.mjs`, pre-E5 worktree
  build vs post-E5, same script/rig, 5 reps × 20k ping-pairs):
  median **0.130 vs 0.131 µs/op** — no meaningful CPU regression
  (delegate calls are ns-scale vs storage ops). Absolute values are
  rig-specific (transpiled classes over clone KV); the pre/post
  pairing is the evidence.
- `[LOCAL-WORKERD]` smoke: two-actor shape app — ping A routes and
  updates only A's state (`seenAt` stays 0 on B), independent alarm
  cadences fire correctly (A alert+escalate at 2001 ms to [owner],
  B at 3001 ms to [team]).
- Full verify rc=0: **179/179 tests** (175 + 4 multi-actor
  differential), PERF GATE PASS with unchanged baselines (single-
  actor outputs byte-identical), fx boundaries held.

## 5. Limitations / where sharing was not applied

- Spec template still duplicates per actor: `_init`/`_loadCaches`
  (cache seeding with per-actor states/intervals), `_rollDay`/
  `_bump`/`_flushCounters`, `_setState`, `_expMeta`/`_saveExpMeta`,
  and `_inner` handler logic. These are entangled with blob-format
  store-op ordering; factoring them is plausible future work but was
  not done here — spec marginal remains 1,647–4,043 B/actor.
- Shared helpers are emitted only for ≥2 actors; the fixed helper
  cost (~1–3 KB once per file) is amortized only there. Programs
  with exactly one actor are byte-identical to pre-E5 by design.
- Gzip slightly regresses on multi-actor bundles (repetition was
  compression-friendly); upload/raw bytes are the improved metric.
- Shape shared fetch/stateOf and spec shared fetch were verified
  behaviorally (differential via fetch routes + workerd smoke);
  no production deployment was made for multi-actor specialized
  apps in E5 (single-actor prod smokes from E1 stand).

**Next:** owner review. No further stages started.
