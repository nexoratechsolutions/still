# PROTO-OPT-RUNTIME: per-event runtime overheads, memory retention, workerd A/B

Profiling only — no `src/` or `tests/` changes by this effort. Harness:
`scripts/proto-opt-runtime.mjs` (in-process + memory by default;
`--workerd-only` runs the workerd A/B; `--quick` scales iterations ×0.25).
Date: 2026-12-13. Node v22.24.0, linux x64.

## Provenance and a working-tree disclosure (read first)

- Audit baseline = git `HEAD` = `9c08b5bc35438ee6bc6694ee617891be09b888ef`.
- **During this session the working tree was found to already contain
  uncommitted implementations of candidates 1–4 below** (`src/runtime/engine.ts`,
  `src/runtime/do-base.ts`, plus `src/compiler.ts`; `dist/` rebuilt and
  `e2e-app/runtime/` regenerated from them). Those edits are not from this
  profiling pass (this pass wrote only the two files named above) and were
  left untouched. All measurements therefore use explicit HEAD replicas
  (byte-identical algorithms copied into the harness) or a HEAD build made
  in `/tmp`, and anything measured against the working-tree `dist/` build is
  labelled "dist as-built". Where the working-tree implementation differs
  from the semantics-preserving sketch below, that is reported as a finding
  (candidate 1, §4.1).

Reproduce:

```bash
node scripts/proto-opt-runtime.mjs            # in-process + memory (~12 s), exits 0
node scripts/proto-opt-runtime.mjs --workerd-only   # HEAD-vs-patched workerd A/B in /tmp
```

## Headline verdicts

| # | Candidate | Measured saving | Level | Meets ship bar? | Verdict |
|---|---|---|---|---|---|
| 4 | Slice length pre-check (skip FNV scan on unequal-length supersession) | **224.9 µs @100 KB, 2307 µs @1 MB per acceptance** | slice-acceptance CPU | Yes — eliminates the scan; 2.31 ms ≈ 29% of an 8 ms CPU budget at 1 MB | **Ship** |
| 2+3 | Skip empty awaits (`drainHooks` predicate, webhook-URL guard, fxEnabled guard, aggregates guard) | **0.045–0.051 µs per hop; 5 hops ≈ 0.26 µs/event** in-process | engine-adapter call | Yes in-process (−31% of simulated adapter ping, with #1); **no** at workerd latency (predicted −0.0003 ms, measured pooled −0.06 ms ± noise) | **Ship as adapter-CPU cleanup; do not claim latency win** |
| 1 | `SerialChain` idle fast-path | dist as-built −0.063 µs/op but **breaks re-entrancy serialization**; placeholder replica −0.031 µs/op, all semantics checks pass | engine-adapter call | Placeholder: only as part of the combined package above (3.4% alone). As-built: **reject** | **Ship placeholder version only** |
| 5 | Thread one `now()` through `handleEvent` (finite-budget ping: 8 `now()` calls) | Upper bound ≈6 × 0.077 µs ≈ 0.46 µs/ping — **not measured as a patched engine** | engine call | No (no patched measurement) | **No-ship** until a `/tmp` patched-engine bench shows ≥5% |

Workerd A/B (both variants warm, §2): pooled median-of-trial-medians
base 6.513 ms vs patched 6.453 ms (**−0.061 ms**), paired per-trial deltas
3 negative / 3 positive — a coin flip, spread (±0.24–0.60 ms) larger than
any delta. The ms-scale movement is rig noise; the in-process prediction
for the bundled patches is −0.0003 ms/event. **No ≥0.2 ms repeatable
workerd win exists for candidates 1–3.** Their justification is in-process
CPU only.

---

## 1. In-process measurements (node, dist Engine + HEAD replicas)

Method: median-of-runs batch timing (perf2 pattern), warmed. HEAD-shape
replicas are used wherever the working tree has already changed the code,
so numbers describe the audit baseline regardless of `dist/` state.

### 1.1 Engine ping on a sentinel-shaped actor

`Home` (state `lastSeen: Time`, `on ping -> setNow`, interval expectation —
the perf2 `homeCfg` shape), `MemoryStore`, injected monotonic `now`:

| Variant | µs/op (median of 5 runs) | `this.now()` calls/ping |
|---|---|---|
| Unlimited budgets (`writes/requests/neurons = -1`) | **0.338** | 2 |
| Finite-huge budgets (`1e9/day`, finite code path, no exhaustion) | 0.629 | **8** |

Finite-path note: the 0.629 µs includes harness-only costs (in the DO,
`budget:` keys are blob-buffered; against `MemoryStore` the finite path
`store.set`s dirty counters per event via `flushCounters()`). The
`now()`-call counts are the portable result: 2/ping unlimited
(`handleEvent`: main timestamp + elapsed check, engine.ts:783/846),
8/ping finite — `dayKey()` (engine.ts:467) calls `this.now()` on every
`budgetCount`/`bumpBudgetKind` even when its day cache is warm, plus
`recomputeNextAlarm` timestamps. `Date.now()` itself costs **0.077 µs**
(1M-call loop, median), `performance.now()` 0.073 µs — so candidate 5's
ceiling is ~6 × 0.077 ≈ 0.46 µs/ping in the finite case (candidate 5, §4.5).

### 1.2 SerialChain idle hop (100k sequential awaited iterations/run)

| Pattern | µs/op |
|---|---|
| Direct sync noop (floor) | 0.009 |
| Direct `await (async()=>42)()` | 0.116 |
| HEAD chain, sync fn | 0.164 |
| HEAD chain, async fn (the `handleStillEvent` shape) | **0.214** |
| Placeholder fast-path replica, async fn (§4.1) | **0.183** (Δ −0.031 vs HEAD) |
| dist as-built fast-path, async fn | 0.151 (Δ −0.063 vs HEAD, **semantics fail**, §4.1) |

### 1.3 Empty-await hops (100k iterations/run)

HEAD `drainHooks` fast-returns when `pendingHooks` is empty but is still an
`async` function: awaiting it costs a promise hop. Same shape for
`replayPendingWebhooks` (no `STILL_WEBHOOK_URL`), `replayFxBestEffort`
(fx disabled) and `pushPendingAggregates` (no aggregates):

| Awaited form | µs/op | Skipped via sync predicate | µs/op | Saving |
|---|---|---|---|---|
| real `engine.drainHooks()` (empty) | 0.107 | `if (hasPendingHooks()) await …` | 0.062 | **0.045 µs** |
| `replayPendingWebhooks` HEAD shape | 0.113 | `if (url !== undefined) await …` | 0.062 | **0.051 µs** |
| `replayFxBestEffort` HEAD shape | 0.106 | (same pattern) | — | ~0.045 µs |
| `pushPendingAggregates` HEAD shape | 0.106 | (same pattern) | — | ~0.045 µs |
| sync noop inside async fn (floor) | 0.055 | | | |

### 1.4 Combined adapter simulation (HEAD `handleStillEventInner` ping path)

Simulated exactly at the ev
...[truncated 14025 chars]