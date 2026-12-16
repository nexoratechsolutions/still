# Phase 4 E1 — Eliminate unnecessary nodejs_compat overhead (2026-12-13)

Objective: remove the `nodejs_compat` polyfill tax from Still builds
that do not use DurableFx, preserving all behavior and guarantees.
**Classification: bundle-size win only. No runtime performance
improvement is claimed from bundle size alone** (see §4).

## 1. Dependency path (confirmed)

The sole `node:*` import in the runtime graph was
`AsyncLocalStorage` from `node:async_hooks` in
`src/runtime/do-base.ts` (field `fxAls`, `.run` at the notify/custom
wrappers, `.getStore()` only in `src/runtime/do-fx.ts`). Its only
semantic consumer is the DurableFx work-key (`workKey` dep in
`do-fx.ts`, read by `effects.ts` when a journaled send has no
explicit key). Variants: `do-lite.ts`/`do-ai.ts` extend the base
directly (no fx, work-key never read); `do-bindings.ts`/`do.ts`
extend `StillActorFx` (fx journal + ALS genuinely required).
Wrangler's `nodejs_compat` flag injects ~12.5 KiB of unenv polyfills
whenever the flag is present, regardless of use — previously emitted
for every full build.

## 2. Change (smallest capability separation)

- `src/runtime/do-base.ts`: ALS import/field removed. Added
  capability hooks with direct-call defaults:
  `fxRun(store, fn)` (base: `return fn()`) and `fxWorkKey()`
  (base: `undefined`). Notify/custom wrappers now call `fxRun`.
- `src/runtime/do-fx.ts`: owns the real `AsyncLocalStorage`,
  overriding `fxRun`/`fxWorkKey`. The instance is **lazily created**
  because `createDurableFx()` is invoked from the base constructor
  (before subclass field initializers run) — the work-key closure
  evaluates post-construction, so lazy init is order-safe.
- `src/compiler.ts`: `compatibility_flags: ["nodejs_compat"]` now
  emitted only when the selected variant includes fx
  (`specOn || !bindingsOn` omits it). Comment updated with the
  measured delta (previous "~7 KiB" comment corrected to ~12.5 KiB).

FX behavior is byte-for-byte the same code path: fx builds run every
notify/hook callback inside the same ALS store with the same
work-key values (`notif:<seq>`, `meta.workKey`, slice auto-keys via
engine meta). Lite/ai builds previously set an ALS store nobody
could read (the instance was never exported); direct call is
observably identical there.

## 3. Measurements (before → after, deterministic ×2 dry-runs)

| Build (variant) | nodejs_compat | Before upload/gzip | After upload/gzip | Esbuild-alone |
|---|---|---|---|---|
| minimal-full (do-lite) | omitted (was present) | 41.75 / 13.46 KiB | **29.25 / 9.50 KiB** | 29,407→29,369 B |
| sentinel-full (do-ai) | omitted (was present) | 51.64 / 16.60 KiB | **39.11 / 12.63 KiB** | 38,980→38,940 B |
| durable-fx example (do-bindings) | **retained** | — (not gated) | 49.42 / 15.88 KiB | ALS present in bundle |
| parse-due+queue program (do.js) | **retained** | — | 53.88 / 17.59 KiB | ALS present in bundle |
| specialized / per-shape | omitted (unchanged) | 6.58 / 2.67 · 3.93 / 1.77 | unchanged | unchanged |

Delta on lite/ai is −12.50/−12.53 KiB upload (−3.96/−3.97 gzip),
entirely polyfill injection removal; own-code esbuild bytes move
only −38/−40 B (ALS import out, fxRun hooks in). All dry-runs run
twice with identical results (`results/p4-e1/bundle.json`).

## 4. Correctness & regression evidence

- Config regression test `compiler (E1)` in `tests/still.test.ts`:
  lite/ai compile → no `compatibility_flags`; `uses queue` compile →
  flag present + `do-bindings.js`; specialized → absent. Suite:
  still.test 67/67, full suite 170 tests (see §6).
- FX behavior: `scripts/e2e-durable-fx.sh` passes in workerd —
  duplicate key `job:7` suppressed (jobs stays 1), new key `job:8`
  processed (jobs=2). Crash-recovery/dedupe semantics unchanged
  (same ALS context values reach the same DurableFx code).
- Flag-free runtime proof: local workerd boot + ping + state for both
  do-ai sentinel app and do-lite minimal app (no missing-builtin
  errors; previously these graphs required the flag only because of
  the import).
- Production smoke `[PROD]`: sentinel (do-ai, flag-free) deployed at
  39.11 KiB, ping `{"ok":true}`, state correct, worker deleted after.
- CPU: perf2 ping 0.343–0.368 µs/op across runs vs 0.361 baseline
  (known first-run inflation/drift; engine code untouched). Adapter
  lite path replaces an ALS `.run` with a direct call — direction is
  cheaper-or-equal, magnitude unmeasured and **not claimed**.
- Startup: no startup-time number is claimed; the flag-free builds
  boot locally and in production identically in smoke tests. Bundle
  parse cost scales with the −30% upload reduction but was not
  separately measured in E1 (paired cold protocol is the tool when
  a startup claim is needed).

## 5. Limitations

- FX-variant bundles are unchanged in size (flag retained, correctly):
  the win applies only to lite/ai full builds and compounds with
  specialization (already flag-free).
- Wrangler config is the mechanism: a user who manually re-adds
  `nodejs_compat` to a lite/ai app reintroduces the polyfills with
  no benefit; the compiler test pins emission, not user config.
- `enableDurableFx()` in the base remains a no-op-ish opt-in inherited
  by all variants (pre-existing; in lite it enables dedupe paths
  without a journal) — unchanged by E1, out of scope.
- Other node:* needs could exist in future runtime modules; the
  emission rule is variant-based, so any future base-graph `node:`
  import must land in the fx variant or revisit this condition
  (the E1 compiler test + bundle metafile checks guard it).

## 6. Verification (exact)

- `npx tsc` build clean; `npm test`: 170/170 pass (incl. new E1 test
  and E0 differential gate 5/5).
- `scripts/e2e-durable-fx.sh`: PASS (dedup + processing as above).
- `scripts/perf-gate.mjs`: PASS with updated baselines
  sentinel 39.11/12.63, minimal 29.25/9.50 (was 51.64/16.60,
  41.75/13.46); specialized/shape/twin baselines unchanged.
- `scripts/paired-bench.mjs --mode bundle`: rc=0, all apps
  deterministic-identical ×2 (`results/p4-e1/bundle.json`).
- Local workerd smokes (ai + lite flag-free): ping/state correct.
- Production smoke: deploy/ping/state/delete PASS (above).
- `git diff` on `docs/PHASE3_PERFORMANCE_REPORT.md`: 0 lines.

**Next:** owner review before E2 (DurableFx clone removal). No E2
work started.
