# Phase 4 E6 — Capability-driven code generation (class-bound floor)

Objective: emit only the runtime capabilities a program actually
needs, shrinking the class-bound floor (minimal-full: engine +
do-base + blobstore ≈ 91% of bundle because unused methods inside a
class cannot be tree-shaken), without weakening any semantics and
without per-actor runtime duplication or a variant matrix.

**Outcome: mixed, reported as measured.** Capability *exclusion*
works where a program doesn't use the capability (sentinel −311 B,
bulk-slice −713 B, no-setExpr −745 B esbuild vs pre-E6). Programs
*using* the extracted capabilities pay delegation plumbing and
regress slightly (minimal/setExpr +403 B, calc +403 B, aggregate
+1,629 B, fx-bindings +405 B). No runtime CPU regression was
measured (perf2 within drift). The architecture (capability impls
in single modules, generated subclass provides them only when the
program declares the capability — the existing phi/slice injection
pattern) is the deliverable; at current capability sizes
(0.3–1.7 KB minified each) plumbing ≈ gains for users of a
capability. Details and per-slice attribution below.

## 1. Baseline attribution (pre-E6, measured)

Esbuild metafile for minimal-full (29,369 B): engine.js 15,344 B,
do-base.js 9,030 B, blobstore.js 2,321 B = 91%. Method inventory
(`dist` unminified spans): engine derived (getDerived/evalDerived/
evalExpr ≈ 2,067 B), parse-due apply ≈ 1,114 B, aggregate engine
(register/pending/noteAck ≈ 1,033 B), neurons ≈ 391 B; do-base
aggregate push ≈ 1,608 B, webhook dispatch+replay ≈ 1,892 B,
replayFx ≈ 823 B, trace ≈ 565 B. Companion classes
(AreaWatch/AggregateWatch) were **already** tree-shaken when unused
(absent from minimal metafile) — moving them gains nothing.

## 2. Shipped extractions (injection pattern, one impl module each)

- **Derived** (`src/runtime/derived.ts`, new): evalDerived/evalExpr/
  getDerived + invalidation moved verbatim; Engine delegates with
  primitive args (no per-call context objects). Compiler provides
  `createDerivedImpl()` iff the actor declares `derived` or uses a
  binop `set` (runtime setExpr). Standalone Engine without injection
  throws an explicit injection error (slice-action precedent).
- **Parse-due apply** (`parseDue.ts`): `applyParsedImpl` (formerly
  Engine.applyParsed) injected via new `parseDueApply` hook iff the
  actor has parse-due handlers. Extractor function type unchanged.
- **Aggregates** (`aggregate.ts`): engine bookkeeping
  (`createAggEngineImpl`: register/pending/noteAck) and adapter push
  drain (`createAggregatePushImpl`, host interface implemented by
  the adapter) extracted; generated subclass provides both iff the
  actor declares aggregates. Push ordering/failure semantics
  unchanged (pending retained on failure, acks buffered to flush).
- **Webhook: prototyped and REVERTED.** Extracting dispatch/replay
  to `webhook.ts` behind a generated factory measured **+850 B on
  every default build** (module + host plumbing vs inline original
  code) with savings only under a new `--no-webhook` opt-out
  (−848 B esbuild on minimal). Since webhook activation is
  env-driven (`STILL_WEBHOOK_URL`), compile-time exclusion requires
  an opt-out flag whose default path regresses — rejected for E6,
  removed entirely (code, flag, module) rather than shipped as a
  default tax. Recorded here as the measured limitation: env-driven
  capabilities cannot be program-gated without an opt-in declaration.

Compiler: generated subclass overrides only (derivedImpl,
aggEngineImpl, aggregatePushImpl, parseDueApply) gated per actor;
no per-actor runtime duplication (impls are shared modules);
no new variant files (variant matrix untouched).

## 3. Bundle results (esbuild-alone bytes; wrangler upload/gzip)

Deterministic builds, same rigs as E0/E1 (`results/p4-e6/`):

| Program | Pre-E6 | Post-E6 | Δ | Notes |
|---|---|---|---|---|
| minimal (setExpr ping) | 29,369 B / 29.25·9.50 KiB | 29,772 B / 29.88·9.71 | **+403 B** | uses setExpr → derived impl included |
| sentinel (ai, parseDue) | 38,940 B / 39.11·12.63 | 38,629 B / 39.00·12.54 | **−311 B** | parse-due apply + agg exclusion |
| calc (derived) | 29,708 B / 29.59·9.59 | 30,111 B / 30.08·9.79 | **+403 B** | derived used: plumbing tax |
| aggregate | 31,866 B / 31.83·10.22 | 33,495 B / 33.71·10.83 | **+1,629 B** | agg + setExpr both used (worst case) |
| durable-fx (bindings) | 38,984 B / 51.47 KiB | 39,389 B / 52.10·16.78 | **+405 B** | fx path unchanged behaviorally |
| bulk (slice) | 32,529 B / 32.41·10.41 | 31,816 B / 31.89·10.20 | **−713 B** | derived/agg/parseDue excluded |
| no-setExpr probe | 29,289 B / 29.18·9.47 | 28,544 B / 28.51·9.19 | **−745 B** | derived.ts absent from bundle (metafile-verified) |

Module-presence (metafile): derived.js present only in
setExpr/derived programs; parseDue.js only in parse-due programs
(pre-existing); aggregate impls only in aggregate programs.

## 4. Runtime verification (separated rigs, no pooling)

- `[LOCAL-NODE]` perf2 quick: ping 0.364–0.373 µs/op across runs
  (baseline 0.361; observed drift band 0.338–0.373 in E1/E2 runs —
  no meaningful change); derived recompute-15: 8.338 µs/op
  (Stage-1 measure 8.280; +0.7% within drift).
- `[LOCAL-WORKERD]` e2e: aggregate (push drain through extracted
  impl, companion state persists across restart ✓), durable-fx
  (dedup/processing ✓), sentinel/minimal boots in verify lite
  variant section ✓. No paired latency/cold rerun for full apps in
  E6 (paired-bench cold/latency modes target shape-vs-twin);
  bundle-size-driven startup claims are not made.
- Production: not re-deployed in E6 (E1 prod smoke stands for the
  ai-variant config; E6 changes are adapter-internal with identical
  behavior proven by differential/e2e above). Recorded as a limit.

## 5. Correctness

- Differential: specialize/shape differential suites vs full Engine
  green (harness updated to inject impls on the reference Engine);
  E0 twin gate green (per-shape untouched); fx boundaries ALL HELD;
  aggregate workload equivalence (499 RPCs, means equal) in verify.
- All in-repo standalone Engine constructions updated to inject
  (still.test helpers, specialize harness, perf2/perf-audit/
  fuzz2/proto-cert/compare/bench-cert-proof). Missing injection is
  an explicit thrown error, slice-precedent style.
- Full verify rc=0: **175/175 tests**, PERF GATE PASS.
- Perf-gate baselines updated to measured post-E6 values
  (sentinel 39.00/12.54 — a win locked in; minimal 29.88/9.71 —
  the +403 B plumbing regression codified deliberately so future
  growth trips the gate; E1's tighter 29.25 baseline no longer
  describes the shipped architecture). Other baselines unchanged.

## 6. Limitations / where tree-shaking is not achievable

- Programs using a capability pay delegation plumbing (~0.4 KB per
  capability in delegates/hooks/hosts/factories); at current
  capability sizes (0.3–1.7 KB) that exceeds gains — aggregate
  program (+1,629 B) is the worst case (derived + agg both used).
  Exclusion wins scale with capability size; plumbing is fixed.
- Env-driven capabilities (webhook, trace via STILL_COLD_TRACE)
  cannot be program-gated without opt-out declarations; the
  webhook extraction measured negative by default and was reverted.
- Remaining class-bound bulk: Engine core (handleEvent/alarm/
  recompute loops incl. phi/slice/deadline branches ~small spans),
  do-base core (ctor, syncAlarm, fetch, replayFx, trace, via-slice
  branch), blobstore. Further extraction (phi feed, deadline
  computation, slice branches, trace) has smaller slices than
  plumbing cost at current sizes.
- Standalone Engine API now requires explicit injection for
  derived/setExpr/parse-due/aggregates (documented in code;
  generated apps unaffected).

**Next:** owner review. E5 (per-actor template factoring in
spec/shape templates) not started, per instructions.
