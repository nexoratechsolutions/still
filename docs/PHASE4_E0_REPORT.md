# Phase 4 E0 — Benchmark Foundation report (2026-12-13)

Scope: E0 only (trustworthy measurement infrastructure). **No E1–E8
optimization was implemented.** `docs/PHASE3_PERFORMANCE_REPORT.md`
unchanged (verified zero diff). Hyperdrive excluded throughout.
Raw trial JSON: `results/p4-e0/` (bundle, node-cpu, counting,
latency, cold, perf2, shape-cpu). Rig labels: `[DET]` deterministic,
`[LOCAL-NODE]` in-process, `[LOCAL-WORKERD]` loopback workerd.
No production runs in E0.

## 1. What was built

### 1a. Harness repairs (all three Stage-1-broken harnesses now exit 0)
- `scripts/perf-audit.mjs`: `parseDueText` import moved to
  `dist/src/runtime/parseDue.js` (Phase 3 extraction); all Engine
  constructions inject `parseDueImpl` + `sliceImplFactory`
  (perf2 pattern). Verified: rc=0, 11 benches + storeOps emitted.
- `scripts/hook-bench.mjs`: `createSliceImpl` injected into the three
  slice-scenario engines (sliceScenario, rejection scenario, cold-wake
  bulk engine). Verified: rc=0, all sections emitted.
- `scripts/proto-opt-runtime.mjs`: `createSliceImpl` injected into the
  slice scenario engine. Verified: rc=0 (`--quick`).
- `scripts/bench-phase3-cpu.mjs` (flagged in Stage 1): the
  "unlimited" arm previously used the same huge finite budgets as the
  finite arm (delta was noise). It now drops the requests/writes
  clause entirely. Single-run check: finite 1.681 µs/op vs unlimited
  1.064 µs/op `[LOCAL-NODE]` (paired protocol required before citing).
  Header heap label corrected: retained-at-sample proxy, not
  allocation rate.

### 1b. Equivalent-semantics JS twin — `bench-equivalent-home/`
Hand-written JS control for the sentinel-Home shape, matching the
generated per-shape Still backend feature-for-feature: budgets
(cpu 8ms / writes 100000/day / requests 1500/day, UTC-day rollover,
exact gate order and error strings), `ping → lastSeen=now()`,
suspect 3m / alert 10m / escalate [owner, neighbour] / refire
cadence with keep-early alarm sync, auth gate (x-still-token >
Bearer, unset=open), Content-Length pre-read 413 + 8MiB capped
collect with cancel, >256KiB stream-through, sequenced notification
journal capped at 1000, CPU guardrail, fire-and-forget webhook
dispatch (per-shape semantics; rigs run URL-unset on both arms).
Storage: coalesced `blob:main` + `notif:<seq8>` journal rows
(full-engine journal representation; behavioral equivalence is the
gate, op/byte deltas are measured by the counting rigs).

### 1c. Differential correctness gate — `tests/equivalent-twin.test.ts` (5 tests)
400-step seeded trace (ping/alarm/day-roll) asserting identical
results/state/budget-counters/journal/next-alarm/persisted
alarmNext/platform alarm after every step; requests-cap gate +
day rollover; writes-cap gate; webhook fire-and-forget payload
equality (alert+escalate, stubbed fetch); twin worker auth/routing
(401 wrong/no credentials, 200 bearer/header/open). **5/5 pass.**
`scripts/paired-bench.mjs` re-runs this gate before every
comparative mode and aborts on failure (`--skip-gate` is debug-only).

### 1d. Workerd counting-KV rig — `bench-counting/`
Bench DO performing counted synchronous kv ops inside workerd,
reporting ops + JSON-serialized bytes + wall per spec (rotated order
across 5 reps). Specs mirror Still storage shapes. Note: workerd
`list()` returns a `ListIterator` — counting iterates entries
(an early version counted 0 rows via `.keys()`; fixed and re-measured,
no samples deleted).

### 1e. Paired protocol — `scripts/paired-bench.mjs`
Modes `node-cpu | counting | latency | cold | bundle`. Pinned
nearest-rank percentile estimator; ABBA/interleaved paired trials;
per-round medians, pooled p50/p95/p99 + p25/p75, paired sign counts,
seeded bootstrap 95% CI; rig label + env block on every result;
suspect samples flagged, never deleted; raw JSON retained.

## 2. Measured results (E0 baselines, this session)

### Bundle `[DET]` (wrangler dry-run ×2 identical for every app; esbuild-alone minified bytes)
| App | Upload/gzip KiB | Esbuild B |
|---|---|---|
| sentinel-full | 51.64 / 16.60 | 38,980 |
| minimal-full | 41.75 / 13.46 | 29,407 |
| specialized-minimal | 6.58 / 2.67 | 6,488 |
| shape-minimal | 3.93 / 1.77 | 3,838 |
| shape-Home | 5.70 / 2.37 | 5,639 |
| **twin-equivalent-home** | **6.15 / 2.58** | **6,054** |
| bench-default (non-equivalent ref) | 1.71 / 0.66 | 1,061 |
| bench-fleet-ts | 6.56 / 1.90 | 4,230 |
| bench-counting | 2.54 / 1.39 | 2,396 |

Note: `bench-default` wrangler config has no `minify` (Phase 3
minified figure was 1.17KiB); esbuild-alone is the comparable column.
The equivalent-semantics twin bundles *larger* than generated
per-shape Still for the same shape (6,054 vs 5,639 B).

### Node CPU `[LOCAL-NODE]` — Home ping, ABBA 7 reps × 20k ops, 2k warmup discarded/arm, identical Clone-KV + timestamp schedule
| Arm | µs/op p50 [p25–p75] | Retained heap Δ/op p50* | Ops/event | Put bytes/ev |
|---|---|---|---|---|
| Still per-shape | 3.339 [3.243–3.385] | +103.4 B | 1 put | 245.4 |
| JS twin | 2.997 [2.989–3.113] | +18.4 B | 1 put | 226.4 |

Paired (Still − twin): median **+0.302 µs/op**, bootstrap 95% CI
[+0.254, +0.342], signs 0/7 (twin faster every rep). *Heap column is
the retained-at-sample proxy (see §1a label fix); the Still arm's
+103 B/op growth is unexplained retained heap, **not** an allocation
claim — flagged unknown in §4.

### Counting-KV `[LOCAL-WORKERD]` — platform storage costs, 5 reps/spec, order rotated
| Spec (sample JSON) | µs/iter p50 | µs/op p50 |
|---|---|---|
| small blob put+get (227 B) | 9 | 4.5 |
| blob58 put+get (46,157 B) | 130 | 65 |
| row98 put+get (93,121 B) | 570 | 285 |
| notif put(+delete/2) (155 B) | 8 | 5.3 |
| list1000 materialize (1000×155 B) | 1,110 | 1,110/list |

IQRs tight (mostly p25=p50=p75). `blob58` sample is 46,157 B vs real
fxSeen-at-cap 58,291 B (id-length dependent; scale by bytes).

### Latency `[LOCAL-WORKERD]` — ABBA 8 rounds × 20 pings/arm, both apps concurrent, warmups discarded, token unset both arms, all HTTP 200
| Arm | pooled p50 | p95 | p99 |
|---|---|---|---|
| Still per-shape Home | 8.004 ms | 9.594 | 13.367 |
| JS twin | 8.151 ms | 9.532 | 12.572 |

Paired round-median delta: **−0.057 ms**, 95% CI [−0.420, +0.247],
signs 4/4 → **parity/noise** per protocol band (±0.60 ms).

### Cold `[LOCAL-WORKERD]` — alternating boots, 7/arm, fresh DO instance per boot, Ready-gated, all HTTP 200, no suspects
| Arm | first-ping p50 | [p25–p75] | range |
|---|---|---|---|
| Still per-shape Home | 54.36 ms | [41.1–63.2] | 35.5–63.7 |
| JS twin | 32.44 ms | [32.3–32.9] | 31.0–33.0 |

Paired delta median **+21.4 ms** (Still slower), CI [+8.2, +30.4],
signs 0/7. **Caveats (do not generalize yet):** Home shape (Phase 3
cold used minimal-P), TS-entry generated app vs JS-entry twin in dev
mode, generated app resident in /tmp, Node-fetch timing vs Phase 3
curl `time_total`. Absolute values (54/32 ms) are also far above
Phase 3's ~14.9/11.7 ms minimal-P figures for the same reason —
different app + harness. Attribution needs cold-stages tracing
(Stage 3 investigation, not an E1–E8 change).

## 3. Phase 3 baseline reproduction & methodology differences

Reproduced: all four perf-gate bundle baselines **byte-identical**
(51.64/41.75/6.58/3.93 KiB); perf2 ping 0.338 µs/op this run
(gate-tracked baseline 0.361; separate gate runs 0.345–0.362;
first-run inflation visible in raw runs as in Phase 3);
bench-shape-cpu minimal-P 1.72 µs/op (Phase 3: 1.66; same rig,
single-run harness, drift-consistent).
**Not reproduced:** production sustained (214.2 vs 214.3 req/s) —
E0 ran no production traffic; that remains a Phase 3 historical
result under its own (single 60s interleaved) methodology. Future
prod claims require ≥3×60s per §7 protocol.
Differences vs Phase 3 methodology: block-sequential → ABBA paired;
curl spawn timing → Node fetch timing (HTTP loopback + wrangler
proxy included in both eras); minimal-P → Home shape for
latency/cold (twin equivalence); fresh DO instance per cold boot;
pinned nearest-rank estimator (Phase 3 shell harnesses used
upper-median definitions — sub-ms values are not directly comparable).

## 4. Proven / partially proven / unknown

**Proven (this session, repeatable):**
- Twin ≡ generated per-shape Still behaviorally on the sentinel-Home
  shape (differential gate, §1c) including budgets day-roll, journal,
  alarm cadence, webhook firing, and worker auth.
- Counting-KV rig reproducible: deterministic ops/bytes; µs IQRs
  tight across 5 rotated reps; platform cost curve vs row size
  measured for the first time (227 B→46 KB→93 KB: 4.5→65→285 µs/op).
- Bundle `[DET]` table exact-reproduced ×2; ABBA protocol executes
  end-to-end in all modes with distributions + raw JSON retained.
- All benchmark harnesses run from the current checkout (3 repaired
  + phase3-cpu arm fix); 164-test suite + perf gate pass (below).

**Partially proven (single session; needs cross-session repeats):**
- Node-CPU Home ping: twin faster by ~0.30 µs/op paired (CI excludes
  0, 7/7 reps) — one session, one workload shape.
- Workerd latency parity Home ping (paired CI includes 0, 4/4 signs).
- Cold disparity (+21 ms median): real under this rig/protocol, but
  confounded by entry-language/app-shape/harness differences (§2).

**Unknown:**
- Workerd serialization µs *inside* live Still/twin event paths (the
  counting rig measures standalone platform ops, not instrumented
  applications); retained-heap growth anomaly (+103 B/op Still arm);
  first-rep inflation cause in perf2-family harnesses; ctor
  fire-and-forget replay racing (Stage 1 flag, unchanged); anything
  production (no prod runs in E0).

## 5. Regression gates

- Existing hard gates **preserved and passing**: bundle baselines
  +5%, perf2 ping +15% (`scripts/perf-gate.mjs`).
- **Added (justified: deterministic ×2):** twin bundle baseline
  6.15/2.58 KiB in perf-gate (guards the control against silent
  simplification; behavior itself is guarded by the differential
  test in the suite).
- **Added (correctness gate):** `tests/equivalent-twin.test.ts` in
  `npm test`, re-run automatically by `paired-bench.mjs` before any
  comparative mode.
- **Deliberately not gated yet:** latency/cold/node-cpu ratios —
  single-session evidence; per protocol they stay report-only until
  ≥3 recorded sessions calibrate bands.

## 6. Verification (exact, this session)

- `node scripts/perf-audit.mjs` rc=0; `node scripts/hook-bench.mjs`
  rc=0; `node scripts/proto-opt-runtime.mjs --quick` rc=0.
- `node --test dist/tests/equivalent-twin.test.js`: 5/5 pass
  (400-step differential + requests/writes gate tests + webhook +
  worker auth).
- `node scripts/paired-bench.mjs --mode bundle|node-cpu|counting|latency|cold`:
  all rc=0; raw JSON in `results/p4-e0/`.
- `node scripts/perf-gate.mjs`: PERF GATE PASS incl. new twin entry
  (6.15 ≤ 6.46, 2.58 ≤ 2.71).
- Full suite/verify: see commit log (164+5 tests at E0 close).
- `git diff` on `docs/PHASE3_PERFORMANCE_REPORT.md`: 0 lines.
  No `src/` changes in E0.

**Next:** owner review of this report before E1 (nodejs_compat/ALS)
or any Stage-3 implementation, per Phase 4 plan.
