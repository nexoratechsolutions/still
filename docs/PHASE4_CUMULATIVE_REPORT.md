# Phase 4 — Cumulative evidence consolidation (2026-12-13)

Documentation/verification/measurement audit only. No source,
compiler, or baseline changes were made. Phase 3 report and the
accepted E6 closure are preserved exactly. Raw data:
`results/p4-cumulative/` (bundle, bundles-matrix, bundles-multi,
counting, fx-send, latency, cold, node-cpu, perf2, shape-cpu).
Rigs never pooled: `[DET]`, `[LOCAL-NODE]`, `[LOCAL-WORKERD]`;
no `[PROD]` runs in this consolidation (see §5).

Pre-Phase-4 baseline = tree at Phase 3 close (`adfed66`, code
`ff0bc06`). Every material Phase 4 claim was re-run this session
under the E0 paired protocol (differential gate first, ABBA
interleaving, distributions + sign counts + bootstrap CIs, no
outlier deletion). Results below are this session's reproductions;
stage reports (E0–E6) are cited for originals. Where a claim could
not be reproduced, it is classified accordingly — not smoothed over.

## 1. Evidence table (baseline → current, reproduced this session)

| # | Claim / metric | Baseline (pre-P4) | Current (reproduced) | Δ | Rig / reps | Class |
|---|---|---|---|---|---|---|
| 1 | E1: lite bundle upload (minimal-full) | 41.75 KiB | 29.88 KiB | −28.4% | [DET] ×2 identical | **PROVEN** (win, minus E6 plumbing §3) |
| 2 | E1: ai bundle upload (sentinel) | 51.64 KiB | 39.00 KiB | −24.5% | [DET] ×2 | **PROVEN** |
| 3 | E1: fx builds retain nodejs_compat+ALS | flag present | flag present, ALS in bundle (52.10 KiB durable-fx) | 0 (correct) | [DET] + fx e2e | **PROVEN** |
| 4 | E2: DurableFx send at cap | 1,138–1,143 µs/send (replica=original sanity) | 37.2 µs/send; replica control same session 1,116.5 | **−97% CPU** | [LOCAL-NODE] ABBA 3 reps×200, paired Δ+1,071 CI[1055,1100] | **PROVEN** (in-process rig) |
| 5 | E2: storage ops/bytes unchanged | 2 puts/send, 142,249 B row | 2 puts/send, 142,249 B | 0 | [LOCAL-NODE] counts exact | **PROVEN** |
| 6 | E3: fxSeen serialized at cap | 61,449 B (v1) | 9,283 B (v2 packed) | **−85%** | [DET] JSON bytes | **PROVEN** |
| 7 | E3: workerd put+get at cap | 80–85 µs/iter (v1) | 15 µs/iter (v2 packed) | −82% | [LOCAL-WORKERD] counting, 5 reps rotated, two sessions | **PROVEN** (platform op cost) |
| 8 | E3: nested-pair encoding rejected | — | 225 µs/iter measured, not shipped | — | [LOCAL-WORKERD] | **PROVEN** (negative result preserved) |
| 9 | E5: multi-actor marginal/actor (shape-min) | 1,850 B | 879 B | −52% | [DET] esbuild | **PROVEN** |
| 10 | E5: multi-actor marginal (spec-Home) | 6,996 B | 4,043 B | −42% | [DET] esbuild | **PROVEN** |
| 11 | E5: single-actor bundles | shape-min 3,838 B etc. | byte-identical | 0 | [DET] metafile | **PROVEN** (no regression) |
| 12 | E5: multi gzip | — | +0.08–0.15 KiB vs own pre-E5 | small ↑ | [DET] | **PROVEN** (regression, reported) |
| 13 | E6: capability exclusion (sentinel) | 38,940 B esbuild | 38,629 B | −311 B (−0.8%) | [DET] | **PROVEN** (small) |
| 14 | E6: bulk-slice exclusion | 32,529 B | 31,816 B | −713 B (−2.2%) | [DET] | **PROVEN** (small) |
| 15 | E6: capability-using programs | minimal 29,369 B | 29,772 B (+403 B); aggregate 31,866→33,495 B (+1,629 B) | **regressions** | [DET] | **FAILED** (as reduction claim; preserved) |
| 16 | E6: webhook extraction | — | prototyped +850 B default overhead, reverted | — | [DET] stub | **FAILED/rejected** (preserved) |
| 17 | vs equivalent twin: Home bundle (shape) | twin 6,054 B esbuild | Still shape 5,639 B | **−6.8%** | [DET] ×2 | **PROVEN** (narrow: this shape only) |
| 18 | vs equivalent twin: Home ping CPU | twin 2.997 µs/op (E0) | Still 3.369 vs twin 3.076 µs/op, paired Δ+0.283 CI[0.274,0.381], signs 0/7 | **Still slower ~9%** | [LOCAL-NODE] ABBA 7×20k, 2 sessions agree | **PROVEN disadvantage** (this workload) |
| 19 | vs equivalent twin: Home ping latency | twin pooled p50 8.151 ms (E0) | Still 8.397 vs twin 8.418 ms; paired Δ−0.071 CI[−0.166,+0.059], signs 4/4 | parity | [LOCAL-WORKERD] ABBA 8×20, 2 sessions | **PROVEN parity** (noise band) |
| 20 | vs equivalent twin: cold first-ping | twin 32.4 ms (E0) | Still 52.5 vs twin 32.5 ms; paired Δ+20.3 CI[6.2,31.3], signs 0/7 | **Still slower** | [LOCAL-WORKERD] alternating 7 boots/arm, 2 sessions | **PARTIALLY PROVEN** (rig confounds: TS entry, app shape, /tmp dir — disparity reproduced, cause unattributed) |
| 21 | Storage ops/event (Home ping) | — | 1 put/event both arms; bytes 245 vs 226 B/ev (Still +8%) | parity ops, Still +bytes | [LOCAL-NODE] counting clone KV | **PROVEN** |
| 22 | Correctness: differential + crash matrix | — | 179/179 tests; twin differential 400-step identical; fx boundaries ALL HELD; fx/agg e2e pass | — | [LOCAL-NODE]+[LOCAL-WORKERD] | **PROVEN** (this session, full verify rc=0) |
| 23 | [PROD] sustained throughput advantage | Phase 3: 214.2 vs 214.3 req/s (identical) | not rerun in Phase 4 | — | [PROD] historical only | **UNPROVEN** (no Phase 4 prod evidence either way) |
| 24 | Memory/allocation advantage vs JS | — | no valid allocation-rate measurement exists; retained-heap proxies only (shape +0.4 B/op vs JS model +0.5 B/op, both proxies; E2 GC events 0 both arms) | — | [LOCAL-NODE] | **UNPROVEN** |
| 25 | "Fastest / most resource-efficient Workers language" | Phase 3: formally NOT MET | Still not demonstrated (see verdict) | — | all rigs | **FAILED** |

## 2. Composition analysis (what stacks, what overlaps)

- **E1 × E6 (compose, additive):** E1 removed polyfill injection
  (−12.5 KiB upload on lite/ai); E6 changed own-code bytes
  (−311 B sentinel, +403 B minimal). Net vs pre-Phase-4:
  sentinel 51.64→39.00 KiB (−24.5%), minimal 41.75→29.88 KiB
  (−28.4%). Mechanisms are disjoint (wrangler injection vs module
  content), so they sum cleanly.
- **E5 × E1/E2/E3/E6 (disjoint paths):** E5 touches only
  spec/shape templates (multi-actor); E1/E6 touch full runtime;
  E2/E3 touch fx internals. No overlap except E3's encoder living
  in do-fx (full path) — bundle-visible only on fx builds
  (+~2 KiB once, §3 of E3 report), independent of E5/E6 deltas.
- **E2 × E3 (same subsystem, different resources):** E2 removed
  JS-side clone CPU `[LOCAL-NODE]`; E3 cut serialized bytes and
  workerd put+get cost. They compose for fx consumers, but no
  end-to-end workerd fx-send-at-cap measurement exists combining
  both — the workerd send still pays platform serialization of
  the (now 93 KB-class) fxintent row twice per send. Combined
  workerd fx-send cost: **UNPROVEN** (only components measured).
- **E0 infrastructure:** no performance effect; it is what makes
  rows 4–21 trustworthy (equivalent twin, paired protocol,
  counting rig). E0 also exposed that three Phase-3-era harnesses
  were broken and one comparison was uncontrolled — those
  Phase 3 numbers remain historical, not retroactively upgraded.

## 3. Ranked remaining bottlenecks (evidence → next experiment)

1. **Full-runtime class floor (~14.6 KB minified engine + ~9–10.6 KB
   do-base for lite).** E6 showed delegation plumbing ≈ gains at
   current capability sizes. Next experiment: mixin/prototype
   composition prototype (capability methods on prototype, no
   impl-object plumbing) measured on minimal+aggregate programs —
   acceptance: ≥1 KB net reduction on capability-*using* programs
   with differential green. (E6 §6 records why delegate pattern
   plateaued.)
2. **Workerd cold-start disparity vs twin (+20 ms paired median).**
   Cause unattributed (TS-entry transpile vs JS, generated-app
   directory artifacts, alarm-sync on first wake). Next: cold-stages
   trace attribution (worker isolate vs DO spawn vs first-ping
   path) on identical entry languages. Until attributed, startup
   claims in either direction are unwarranted.
3. **In-process CPU gap vs equivalent twin (Home ping +0.28 µs/op,
   ~9%).** Next: profile the generated shape handler vs twin
   handler line-by-line (collector wrapper, dayRoll, cpu guard
   `_now()` calls, persist clone in Clone-KV rig) with perf2-style
   attribution; target: identify ≥0.2 µs of the delta or prove it
   is storage-clone rig artifact (put bytes differ 245 vs 226 B).
4. **fxintent row serialization in workerd (93–142 KB × 2 puts/send
   at cap).** E2/E3 removed JS clone + fxSeen bloat; the row itself
   remains. Next: workerd end-to-end fx-send-at-cap measurement
   (counting rig extended to full send path), then evaluate
   done-row sharding (Phase 3 candidate) with bytes measured first.
5. **Spec template residual duplication** (~1,647 B marginal after
   E5: `_init`/`_loadCaches`/`_rollDay`/`_bump`/`_setState`/`_inner`
   per actor). Next: factor `_init`/`_loadCaches` with
   (states, intervals) params under blob-differential guard.
6. **Memory/allocation evidence gap.** No allocation-rate rig
   exists (heapUsed deltas are retained proxies; GC-event counts
   were 0 in-loop in E2 bench). Next: heap-snapshot diff
   (retained structures) + GC-event protocol in paired-bench
   node-cpu mode before any memory claim is attempted.

## 4. Blunt verdict

**The original Phase 4 goal — materially faster and more
resource-efficient than carefully optimized equivalent JS — has
NOT been achieved.**

What Still demonstrably does better (proven, this audit):
- **Bundles vs its own pre-Phase-4 self:** lite/ai full builds
  −24…−28% upload (E1, polyfill removal); multi-actor specialized
  marginal cost −38…−58% (E5); fxSeen serialized bytes −85% (E3);
  fx send CPU −97% in-process (E2). These are improvements over
  Still's Phase 3 baseline, measured reproducibly.
- **One narrow advantage over equivalent JS:** per-shape Home
  bundle is 6.8% smaller than the hand-written equivalent twin
  (5,639 vs 6,054 B esbuild; 5.70 vs 6.15 KiB upload) `[DET]`.
- **Parity** with equivalent JS on workerd ping latency
  (paired Δ within noise, two sessions) and on storage op counts.
- **Infrastructure-work elimination vs naive JS patterns**
  (Phase 3, preserved): polling→alarms, aggregate fan-out
  40,000→499 RPCs, crash duplicates 48→0. Against a *competent
  equivalent* JS implementation these collapse to parity — they
  are advantages of the semantics, not of Still's codegen speed.

What Still demonstrably does **not** do better:
- In-process CPU on the Home ping workload: **~9% slower** than
  the equivalent twin (paired, two sessions, CI excludes 0).
- Dev-regime cold start: **~20 ms slower** paired median under
  the E0 rig (cause unattributed — partly proven at best).
- Full-engine bundles remain far larger than equivalent JS
  (sentinel 39.0 KiB vs fleet-equivalent JS 6.56 KiB upload —
  different feature sets, but no reading makes the full runtime
  bundle-competitive; E6 capability exclusion recovered only
  ~0.3–0.7 KB where capabilities are absent and regressed where
  present).
- Memory/allocation: **unproven in either direction** — no valid
  allocation measurement exists in any rig.

Production: no Phase 4 production measurements were taken; the
Phase 3 prod parity results (identical sustained throughput,
cold parity) remain historical and unrefreshed. Nothing in
Phase 4 changes them, and nothing in Phase 4 should be quoted
as production evidence.

**Classification summary:** E1, E2 (in-process), E3 (bytes +
workerd op cost), E5 (multi-actor marginal) — PROVEN wins over
Still's own baseline. E6 — PARTIALLY PROVEN (exclusion wins
0.3–0.7 KB where absent; FAILED as a reduction for
capability-using programs; webhook extraction FAILED/rejected).
Advantage over equivalent JS — PROVEN only for per-shape Home
bundle (−7%); parity proven for latency/ops; disadvantage proven
for in-process CPU; cold-start disadvantage PARTIALLY PROVEN;
memory UNPROVEN; overall fastest/most-resource-efficient goal
**FAILED** on current evidence.

## 5. Verification record (this consolidation)

- Differential gate (twin) re-run inside paired-bench node-cpu: PASS.
- `npm test`: **179/179 pass**. Full `scripts/verify.sh`: rc=0
  (perf gate PASS with unchanged baselines, fx boundaries held,
  all e2e sections green).
- Bundle/counting/fx/latency/cold/node-cpu/perf2/shape-cpu:
  all re-run above, raw JSON in `results/p4-cumulative/`.
  No samples deleted; suspect flags preserved in cold raw data
  (none triggered this session: all HTTP 200).
- No source, compiler, gate, or baseline files changed by this
  audit (docs + results only). Phase 3 report and E6 closure
  untouched. Hyperdrive untouched/excluded.

Stopping for owner review. No further optimization stage begun.
