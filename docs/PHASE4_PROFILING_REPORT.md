# Phase 4 — Profiling report & experiment proposals (Stage 1)

Baseline: Phase 3 closed under owner Decision A at `adfed66` (code
`ff0bc06`, formal rescope `1eb13f0`). `docs/PHASE3_PERFORMANCE_REPORT.md`
is the historical baseline and is **unchanged** by this report; its
verdicts stand (parity + infrastructure-cost advantages demonstrated;
fastest / match-or-beat bundle/memory/startup not demonstrated).
Hyperdrive remains permanently excluded.

**Status: Stage 1 (profiling) complete. No runtime/compiler code was
modified. No optimizations are implemented.** Implementation awaits
owner review of the ranked experiments in §6.

Rig labels used throughout (never pooled): `[LOCAL-NODE]` in-process
Node (CPU floors / counts only), `[LOCAL-WORKERD]` loopback workerd
wall, `[PROD]` workers.dev (RTT-dominated), `[DET]` deterministic
bytes/counts. Unproven items are labeled explicitly.

## 1. Architecture inventory

Source: 7,209 LOC. `src/compiler.ts` 1,883 (full + `--specialize` +
`--specialize-shape` codegen, injected feature variants, wrangler
emission), `src/parser.ts` 598, `src/cert.ts` 523, `src/cli.ts` 208.
Runtime: `engine.ts` 1,147, `do-base.ts` 748, `blobstore.ts` 176,
`effects.ts` 254, `slice.ts` 220, `aggregate.ts` 92, `area.ts` 208,
`bindings.ts` 423, `ai.ts` 264, plus small adapters (`do-lite` 4,
`do-ai` 33, `do-fx` 35, `do-bindings` 18, `do` 48), `phi.ts` 98,
`parseDue.ts` 45, `security.ts` 84, `stream.ts` 49.

Three generated backends share semantics with three implementations
(full Engine/do-base; generalized specialized template on the
identical blob format; per-shape template on its own single-row
format). Any behavioral fix may need to be made and re-pinned in 2–3
places; the differential suite (`tests/specialize.test.ts`, 164-test
suite) is the parity harness. Known divergence to pin before any
template work: per-shape `_notify` webhook delivery is
fire-and-forget with no durable replay cursor, unlike specialized
(opt-in durable replay) and full (always compiled).

Bundle composition (esbuild metafile, minified JS; wrangler upload
adds `nodejs_compat` polyfills where the flag is set):

| App | Upload/gzip KiB | Esbuild-alone | Dominant modules |
|---|---|---|---|
| Sentinel full | 51.64 / 16.60 | 38,980 B | engine 15,348 + do-base 11,596 + ai 3,057 (69%+ engine/adapter) |
| Minimal full | 41.75 / 13.46 | 29,407 B | engine 15,344 + do-base 9,068 + blobstore 2,321 = 91% |
| Minimal `--specialize` | 6.58 / 2.67 | 6,488 B | actors template 8,179 B source |
| Minimal per-shape | 3.93 / 1.77 | 3,838 B | actors 3,312 + worker 3,161 B source; worker = 43% of bundle |
| Home per-shape | 5.70 / 2.37 | 5,639 B | actors 3,673 + worker 1,640 + stream 294 B |

Variant costs measured (esbuild): `--ai` +4,675 B, `--bindings`
+6,418 B over lite; `--specialize-webhook` +1,415 B over spec;
per-shape `--no-auth` −731 B (auth is load-bearing semantics, stub
only). Specialization coverage measured over `examples/*.still`:
`--specialize` qualifies 1/16, `--specialize-shape` 0/16; sentinel
has 4 independent blockers (area, neurons, deadline, parse-due).

## 2. Methodology & fairness audit (summary)

Full protocol is normative for Phase 4 (§7). Headline findings:

- `bench-default` (JS minimal) omits auth, body cap/read, budgets,
  notification journal, webhook (and is penalized by an awaited
  `setAlarm` per ping). It is **not** an equivalent-semantics control
  for ping latency or CPU; net bias sign is unknown a priori. Named
  missing semantics ≈1.2 KiB of the 3.93 KiB per-shape bundle (~31%);
  the rest is worker shell + generalized template.
- Phase 3 in-process JS *models* (2-Map-set loops) differ 2.7×
  between harnesses (0.062 vs 0.17 µs/op) — retyped models are
  uncontrolled and must not be cited as JS-vs-Still CPU. Phase 4
  compares real generated classes against a real equivalent-semantics
  JS twin over identical fake storage.
- Genuinely equivalent prior evidence: fleet head-to-head outcomes +
  op counts, durable-fx crash bench (48→0 duplicates), prod
  interleaved sustained (214.2 vs 214.3 req/s), stream ingest ≤1 MiB.
- Past latency/cold harnesses were mostly block-sequential single-arm
  (`bench-prod-sustained.py` round-robin is the exception and the
  template). Cross-session JS absolute drift +24% measured; ratios
  are the stable statistic. Three different median/percentile
  definitions exist in-repo — Phase 4 pins one estimator and retains
  raw samples.
- Broken/stale rigs (do not cite): `hook-bench.mjs`,
  `proto-opt-runtime.mjs`, `perf-audit.mjs` crash post-extraction;
  `bench-phase3-cpu.mjs` finite/unlimited arms are byte-identical
  configs (delta is noise, not a budget-cost measurement);
  `comparison-results.json` is a stale Still-only snapshot.
- `heapUsed` delta/op measures retained heap at sample instant, not
  allocation rate. Phase 4 reports serialized bytes/op + store
  ops/op (platform currency), retained-slope snapshots, and logical
  retained bytes in-actor. Workerd `%time_total` is wall, never CPU.

## 3. Measured bottlenecks (ranked by evidence strength × impact)

### B1. `nodejs_compat` polyfill tax on full-path lite/ai builds `[DET]`
The only `node:*` import in the full graph is `AsyncLocalStorage`
(`src/runtime/do-base.ts:14`), used solely for the fx work-key whose
only consumer is the fx variant (`src/runtime/do-fx.ts:32`); lite/ai
variants never read it. Stub (flag removed from generated config
copies, dry-run): minimal-full 41.75→29.29 KiB upload (13.46→9.52
gzip), sentinel 51.64→39.15 (16.60→12.65) — **~12.5 KiB upload**
on every lite/ai app. Deterministic, reproduced twice in Phase 3
for the specialized path (19.15→6.72 KiB era).

### B2. DurableFx deep-clone dominates send cost at cap `[LOCAL-NODE]`
Steady-state keyed send = **641 µs/send** (100 sends at window cap),
2 puts/send of the whole `fxintent:main` row (86,501 B final).
JSON deep-clone of the ~95 KB row costs 285 µs ×2 per send ≈570 µs
of the 641; `structuredClone` slower (406 µs); shallow array copy
0.4 µs. In production the clone is *also* serialized by the platform
on put (double serialization, µs unproven — §5). Semantics argument
for removal: entries are immutable post-push and production
put/get serializes/deserializes fresh copies; only by-reference test
stores observe mutation.

### B3. `meta:fxSeen` (≤1024 consumer ids) inflates every blob flush `[DET]`
Seen-set lives inside `blob:main`: **55,219–61,363 B** JSON at cap
(id-length dependent), re-serialized on every flush thereafter, plus
a fresh ≤1024-element array allocation per consumed fx event
(`src/runtime/do-base.ts:91`). Bytes proven; workerd serialization
µs unproven (needs workerd counting-KV rig, §5).

### B4. Full-path class floor is feature-independent `[DET]`
Minimal-full vs Home-full differ by 31 B esbuild despite different
features: engine+do-base+blobstore = 26,733 B (91%). Single classes
cannot be tree-shaken by method; only whole modules gate (variant +
injection, already exploited in Phase 3: −9.4% sentinel upload).
Dead-branch share inside engine/do-base for interval-only programs
is **hypothesis H1, unproven** (no stub deletion measured; sentinel
needs most branches).

### B5. Per-actor template duplication (spec/shape) `[DET]`
Marginal cost per extra identical actor: shape-min +1,849 B,
spec-min +2,651 B, shape-Home +3,594 B, spec-Home +6,942 B (esbuild).
Identical `fetch()` body alone is ~730 B/actor (stub-measured
−723/−759/−740 B across templates). `_SpecBlob` already factored
(spec only). Beyond `fetch`, shared `_notify`/`_syncAlarm` savings
are **hypothesis H5, unproven** — shared bases reintroduce the
indirection specialization removed; shape CPU baseline 1.66 µs/op
must not regress.

### B6. Slice checkpoint puts `[LOCAL-NODE counts]`
10k-line job = 29 invocations, **630 cursor puts** (74 B each,
checkpoint every 16 items) + 1 payload put (118,891 B) + blob +
notif. 21.7 slice sets/invocation. Put wall cost on workerd is
unmeasured (Node wall meaningless for Map sets); checkpoint
frequency is a durability/replay contract (16→64 expands the
re-execution window on CPU-kill), so this is **semantics-adjacent —
owner decision required before any change**, not a pure optimization.

### B7. Aggregate companion whole-record puts + O(N) query `[LOCAL-NODE]`
Each applied delta persists the whole `aggmembers` record (299 puts
per 99-change workload; bytes scale with members×fields, unmeasured
in bytes). Query compute 33.99 µs @N=200 (modeled latencies in the
workload bench are formulas, not workerd wall; RPC counts 499 vs
40,000 fan-out are exact).

### B8. Stream collect copies `[LOCAL-NODE]` + `[LOCAL-WORKERD]` (Phase 3)
`collectStreamText`: per-chunk `TextDecoder` into `string[]` + final
join (≥2 copies); 1 MiB ≈1.7 ms, 4 MiB ≈5.6 ms in-process. Workerd
4 MiB: Still 19.9–22.3 ms vs JS `request.text()` 18.4–18.8 ms
(Phase 3; >256 KiB bodies already stream-through). `linesFromStream`
is 0.28–0.37 µs/line vs `split` 0.03–0.06 µs/line but has **no
production callers** — zero current impact.

### B9. `_now()` call counts (finite paths) `[DET]`
Full finite ping: 8 calls/event (2 unlimited); spec-Home: 7
(`_rollDay` recomputes `Date.now()` ×5); shape: 2 (+2 in cpu-exceeded
branch, whose expression calls `_now()` 3×). Node cost ≈53 ns/call
⇒ ceilings ≤0.46 µs (full) / ~0.27 µs (spec-Home) — **sub-noise on
workerd** per Phase 3 pooled latency (±0.24–0.60 ms). In-process
gates only; no latency claims. `Number()` coercions: −11 B stub per
numeric ref.

### B10. Notification & webhook paths are already dieted `[DET]`
Steady-state webhook replay scans **0 rows/event** (was 1000);
journal = 1 passthrough put + ≤1 delete at cap per notification
(103,894–157,894 B retained at 1000 rows by shape). Remaining cost
is awaited sequential replay fetches only when webhook configured
and rows pending — IO-wait by design, off the unconfigured hot path.

## 4. Hot-path accounting (steady state, per event)

Full engine ping (`[LOCAL-NODE]` counting store, 1000 events):
**1.000 kv puts** (`blob:main`, 196 B) unlimited or finite; finite
costs 8 `_now()` vs 2, same puts (blob coalescing makes counter
flush free in production; direct MemoryStore would show +2 sets).
Alert+agg-set: 2 puts (1 `notif:*` + 1 blob), +1 delete at journal
cap. Alarm nothing-due: 0 puts (flush early-return). Perf2 floors:
ping 0.360 µs/op (no blob flush, MemoryStore), ping+blob-flush
1.6–1.8 µs/op; shape ping 1.66–1.67 µs/op, retained +0.4 B/op
(`bench-shape-cpu`, 2 runs/20k). Async hops: SerialChain idle
≈0.14 µs over plain async; guarded awaits ≈0.05 µs/hop — all
sub-noise at workerd wall (Phase 3 A/B pooled −0.06 ms).

Retained memory (verified): `meta:fxSeen` 55–61 KB @1024 in blob;
`fxintent` done[] 65,535 B unkeyed / 98,217 B keyed @1024; slice
payload ≤8 MiB retained after completion until next job; journal
59–158 KB @1000 by shape; blob baseline 109–196 B.

## 5. Limitations & unproven items

1. Workerd serialization µs for large rows (58 KB blob, 98 KB
   fxintent, 118 KB slice payload) — bytes known, µs never measured.
   Needs a workerd counting-KV rig before B2/B3/B6 latency claims.
2. Ctor fire-and-forget replays (`do-base.ts:236-248`) run outside
   `SerialChain`; first-event racing is plausible but **undemonstrated**
   (consumer dedupe may absorb). Correctness probe, not perf.
3. Aggregate latencies in `bench-aggregate-workload.mjs` are modeled
   formulas; only RPC/put counts and CPU totals are measured.
4. `linesFromStream` slowness has zero production impact today.
5. Engine dead-branch share (H1), shared-template-base savings
   beyond `fetch` (H5), spec router CPU (H3), many-handler dispatch
   (H4) — all unproven hypotheses requiring stub prototypes first.
6. Local dev cold/startup ≠ production snapshot regime; orderings do
   not extrapolate. Prod CPU time is not directly measurable;
   platform-cost bridge = ops/bytes counts + in-process floors.
7. Three bench harnesses are broken post-extraction (§2) and must be
   repaired or retired before Phase 4 relies on them.

## 6. Ranked experiment proposals (owner review required before any implementation)

Ranking = expected impact × confidence ÷ cost. Every experiment
preserves all semantics (auth, body limits, journal, budgets,
alarm scheduling, storage-format parity where applicable) unless
explicitly flagged. "Acceptance" = measurable gate that must pass
before the change is kept; bundle baselines update only on
deterministic repeats (×2 identical builds).

### E0. Measurement prerequisites (gate for all latency claims; do first)
Build `bench-equivalent-home` JS twin (auth/cap/coalesced-blob
budgets/journal/alarm/webhook-off rig, differential-trace gate vs
generated Still) + patch `bench-fleet-ts` gaps (sensor alarm,
budgets, auth/cap, op-count audit); workerd counting-KV rig for
serialization µs; repair-or-retire the 3 broken harnesses; fix
`bench-phase3-cpu` identical arms. *Cost: M. No semantics risk.
Acceptance: twin differential 300-step traces identical (state/
notifications/next-alarm/budget rejections) + workerd e2e 401/413/429/
exact alert cadence; rigs emit trial-level JSON.*

### E1. Move `fxAls` into fx variant; omit `nodejs_compat` for lite/ai `[B1]`
Baseline: sentinel 51.64/16.60, minimal-full 41.75/13.46 KiB.
Change: base work-key becomes sync/no-op abstraction; `do-fx.ts`
owns the real `AsyncLocalStorage`; compiler omits compatibility
flag when variant ∈ {lite, ai}. Predicted: **−12.5 KiB upload /
−3.9 KiB gzip** on lite/ai apps (stub-measured). Acceptance:
dry-run ×2 identical at ≤39.15/12.65 sentinel, ≤29.29/9.52 minimal;
workerd boot+ping+alarm green with flag off; fx e2e green on
bindings variant (flag retained there); 164-test suite green.
Risk: medium (abstraction leak into fx path). Cost: M.

### E2. DurableFx: array-copy snapshot instead of JSON deep-clone `[B2]`
Baseline: 641 µs/send at cap `[LOCAL-NODE]` (clone ≈570 µs), 2
puts/send, 86,501 B row. Change: `{...row, pending:[...],
done:[...]}` snapshots in `load`/`persist` (entries immutable
post-push — audit every mutation site). Predicted: **≤200 µs/send**
in-process at cap; put bytes/count unchanged. Acceptance:
`bench-durable-fx-boundaries` S1–S7 `ALL HELD`; crash bench
duplicates naive 48 → DurableFx 0; fx test suite green; workerd
counting-KV rig confirms no regression. Risk: medium (by-ref fake
stores). Cost: S.

### E3. Compact `fxSeen` encoding inside the same blob key `[B3]`
Baseline: 55,219–61,363 B at cap inside every flush. Change:
per-inc sorted seq ranges/ints + raw-list fallback for foreign ids,
dual-read migration, same key (atomicity preserved). Predicted:
blob at cap **≤10 KB** `[DET]`; flush-serialization saving to be
measured on workerd rig before any µs claim. Acceptance: FIFO
window tests identical (order/eviction exact incl. multi-inc
interleaving + foreign producers); boundaries atomic seen-mark
scenario held. Risk: medium. Cost: M.

### E4. Aggregate: per-field member rows + incremental sum/count `[B7]`
Baseline: whole-record put per delta (299 puts/workload), query
33.99 µs @N=200. Change: persist `aggmembers:<field>` rows;
maintain running sum/count in apply/prune (max/min keep scanning).
Predicted: put bytes ÷ nFields; sum/count/mean query **≤5 µs**
@N=200 `[LOCAL-NODE]`. Acceptance: workload equivalence
(allEqual=true, means identical) + aggregate e2e + prune/replace
transition tests (no double-count). Risk: medium-low. Cost: S–M.

### E5. Factor shared `fetch()` (then `_notify`/`_syncAlarm`) in spec/shape `[B5]`
Baseline: +1,849…+6,942 B per extra actor; fetch stub −730 B/actor.
Change: one shared helper per `actors.ts` (like `_SpecBlob`),
parameterized by per-actor constants. Predicted (measured part):
**−730 B per extra actor**; 2-actor spec-Home 17,761→≤16,800 B
esbuild is the acceptance target for the full factoring (beyond
fetch = H5 hypothesis, prototype first). Acceptance: differential
suite green ×2 templates; shape CPU within +5% of 1.66 µs/op;
single-actor bundles byte-unchanged. Risk: medium. Cost: M–H.

### E6. Add `derived` to specialized qualification `[B4 coverage]`
Baseline: `calc.still` blocked by derived only; full→spec delta
for ping-class = 41.75→6.58 KiB. Change: emit derived evaluation
in spec template with engine-identical memo + single-`now`
snapshot semantics. Predicted: calc-class programs −75…−85%
bundle (estimate from ping/Home deltas; calc baseline measured at
Stage 3). Acceptance: differential derived traces (derived-on-
derived, `now()` in derived, cycles) identical vs full Engine.
Risk: medium-high. Cost: M.

### E7. Optional `--no-webhook` full-path variant (default on) `[B10]`
Baseline: webhook machinery stub −970 B esbuild (minimal-full);
spec equivalent +1,415 B when on. Change: base variant split for
`dispatchNotification`/`replayPendingWebhooks`, mirroring spec gate.
Predicted: **~−1.2 KiB wrangler** for opt-out apps only.
Acceptance: default builds byte-identical; opt-out bundle measured
×2; webhook-on behavior unchanged (replay scan bench 0 rows steady).
Risk: low correctness, medium variant-matrix cost. Cost: M.

### E8. Thread `now` through finite-budget paths; hoist shape cpu line `[B9]`
Baseline: full finite 8, spec-Home 7, shape 2 `_now()`/ping; shape
hoist stub −14 B. Predicted: ≤0.1 µs/ping in-process (ceiling
0.27–0.46 µs); **no workerd latency claim**. Acceptance: perf2 +
shape-cpu within noise bands, fake-clock differential identical
(midnight-boundary consistency improves). Risk: low. Cost: XS–S.

### Deferred / rejected (with reason)
- **Slice checkpoint 16→64 `[B6]`**: deferred — expands re-execution
  window (durability semantics), needs workerd rig + explicit owner
  semantics decision first.
- **Engine expectation-kind splits (H1)**: unproven — requires
  stub-delete prototype measurement before ranking.
- **Spec string-scan router**: measured **+244 B** bundle; CPU win
  unproven on workerd (H3). Reject unless workerd microbench proves it.
- **`Number()` elision** (−11 B/ref): negligible; revisit only if
  touched by E5/E6.
- **`linesFromStream` rewrite**: no production callers; zero impact
  unless slice ingest adopts it (then ~0.05 µs/line target).
- Already rejected in Phase 3 (not reopened): removing auth/notify
  semantics, per-program hand templates, lazy `effects.ts` import,
  single-interval unroll (0 B).

## 7. Benchmark protocol (normative for Phase 4)

- Rig labels on every cell (`LOCAL-NODE` / `LOCAL-WORKERD` / `PROD` /
  `DET`) + env block (HEAD, build timestamp, versions, token/webhook
  env set?, config flags, storage freshness). Never pool rigs.
- Interleaved paired trials: ABBA latency rounds (R=8 typical),
  alternating cold boots ≥7/arm to fresh DO instances, rep-by-rep
  alternating stream arms, ABBA Node CPU reps (7×20k), prod sustained
  round-robin ×3×60s (existing harness, denominator = measured wall).
- Report distributions: per-round medians, pooled p50/p95/p99 +
  p25/p75, min/max/mean, paired sign counts, median paired delta
  with bootstrap 95% CI, ratio of pooled medians, error counts.
  One pinned percentile estimator repo-wide; raw samples in JSON.
  No outlier deletion (flag suspects in-band). Local deltas inside
  ±0.60 ms or sign-split ≤5:3 = parity/noise, no win claimed.
- Twin-equivalence gate (E0) green before any comparative timing.
  Ablations (semantics stripped on twin only) are labeled
  semantics-removals, never wins.
- CPU claims only from `[LOCAL-NODE]` + ops/bytes counts; workerd/
  prod = wall only. Bundle claims deterministic ×2 + esbuild-alone.
  Cold local vs prod snapshot reported separately, never extrapolated.

## 8. Proposed Phase 4 execution plan & regression requirements

- **Stage 1 (this report):** profiling + proposals. Owner review gate.
- **Stage 2 (prerequisites, E0):** equivalent-semantics JS twin(s),
  workerd counting-KV rig, broken-harness repair/retirement. No
  optimization claims until the equivalence gate is green.
- **Stage 3 (implementation, ranked):** E1 → E2 → E3 → E4 → E5 →
  E6 → E7 → E8, one experiment per commit-sized increment, each with:
  measured baseline on the §7 protocol, differential/behavioral tests
  (boundaries suites where applicable), e2e smokes, and perf-gate
  baseline updates **only** on repeatable (×2) deterministic wins.
  Any experiment missing its acceptance criteria is reverted/documented,
  per Phase 3 discipline.
- **Stage 4 (candidate new gates, add only if justified by Stage 3
  measurements):** DurableFx send µs/op at cap (E2), blob bytes at
  fxSeen cap (E3), twin-vs-generated latency ratio bands (report-only
  until ≥3 sessions calibrate). Existing gates unchanged until then:
  bundle bytes +5%, perf2 ping µs +15% (`scripts/perf-gate.mjs`).
- **Stage 5 (production validation, separate rig):** redeploy smokes
  for changed backends only, labeled `[PROD]`, never extrapolated
  from local. Hyperdrive permanently excluded throughout.

Regression requirements per increment: full `scripts/verify.sh`
green, differential parity for every touched template, boundaries
suites for fx/slice changes, and raw trial JSON retained with the
commit. Phase 3 criteria/verdicts are not revisited by Phase 4 work;
any future superiority claim requires the §7 protocol on equivalent
semantics, repeated and interleaved.

## 9. Evidence index

Commands (workdir `/home/ubuntu/still`, this session): esbuild
metafile bundle attribution (sentinel-full/spec/shape); wrangler
dry-run totals ×2 per app; `node scripts/perf2.mjs --quick`;
`node --expose-gc scripts/bench-shape-cpu.mjs` (shape 1.671 µs/op,
+0.4 B/op; JS model 0.163 µs/op); `bench-durable-fx*.mjs` (641
µs/send at cap; dup 48→0); `bench-notif-scan.mjs` (0 rows steady);
`bench-aggregate-workload.mjs` (499 vs 40,000 RPCs; 33.99 µs/query);
counting-FakeKv engine runs (1.000 puts/event, 8 vs 2 `_now()`);
inline clone microbenches (JSON 285 µs, structuredClone 406 µs,
shallow 0.4 µs @~95 KB); Phase 3 report/progress numbers cited
in-line where reused. Raw outputs retained in session transcripts;
harnesses listed in §2/§5.
