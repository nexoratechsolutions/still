# Phase 3 — Performance report (baseline `9c08b5b`, 2026-12-13)

Goal (original Phase 3 objective): make Still the fastest / most
resource-efficient Cloudflare Workers language — consistently outperform
optimized TS, match or beat it on memory/startup/bundle. **That objective
is formally rescoped below: it is NOT met on this session's own
identical-rig measurements, and no claim of "fastest" or
"match-or-beat" is made.** What is demonstrated is parity plus
infrastructure-cost advantages where the compiler eliminates whole
classes of work, with permanent regression gates. Every number below was
reproduced this session on the stated rig; local workerd, in-process
Node, and production are labeled separately and never conflated. Raw
harnesses: `scripts/bench-phase3-baseline.mjs`,
`scripts/proto-opt-compiler.mjs`, `scripts/proto-opt-runtime.mjs`,
`scripts/perf-gate.mjs`, `scripts/bench-stream.sh`, `scripts/bench-prod-sustained.py`.

## Formal rescope of Phase 3 success criteria (2026-12-13)

Original criteria vs this session's identical-rig evidence:

| Original criterion | Evidence | Verdict |
|---|---|---|
| Consistently outperform optimized TS | Prod sustained **214.2 vs 214.3 req/s** (identical); workerd latency pooled **−0.06ms within noise** (3+/3− paired trials); prod cold parity 67–81 vs 69–89ms | **NOT MET** |
| Match/beat TS on bundle | Per-shape **3.93KiB** upload vs JS minimal **1.17KiB** (3.4×) and JS fleet-equivalent 4.32KiB; full-engine sentinel 51.64KiB. Floor fully attributed (see §Component floor); every remaining component load-bearing | **NOT MET** (UNMET-inherent record) |
| Match/beat TS on startup | Production snapshot Startup parity (Still 1–11ms, JS unreported-by-wrangler, first-ping parity); **local dev cold trails: ~14.9 vs ~11.7ms** paired | **PARTIAL** (production only) |
| Match/beat TS on memory | Shape CPU/heap 1.66µs/op, +0.4B/op vs JS minimal model 0.17µs/op, +0.5B/op (in-process proxy; JS model does strictly less semantics) | **NOT MET / not demonstrated** |
| Parity where no inherent advantage | Latency/throughput/prod-cold parity within noise, repeatedly, both directions preserved in raw data | **MET** |
| Lower infra cost for equivalent work | Deadline watch 3 vs 43,200 invocations/30d (sim in verify); aggregate fan-out 40,000→499 RPCs (80×); crash duplicates 48→0; blob diet 1 row/event; slice hash pre-check −2.3ms @1MB | **MET** |
| Permanent regression gates | `scripts/perf-gate.mjs` in `verify.sh` (bundle +5%, perf2 µs +15% hard gates) | **MET** |

**Rescoped Phase 3 outcome (the actual claim):** Still compiles to
Workers code at **performance parity** with carefully optimized JS on
latency/throughput/production startup, while eliminating entire classes
of infrastructure work by construction (polling loops, fan-out reads,
duplicate effect delivery, per-event storage rows) — measurable as
quota/RPC/storage deltas, not as raw latency — with bundle size reduced
from the audit baseline (sentinel full 97.68→51.64KiB; minimal
specialized 6.58KiB; per-shape 3.93KiB) yet still above minimal
hand-written JS (1.17KiB). **Still is not
demonstrated to be the fastest or most resource-efficient way to build
Workers, and does not match minimal JS on bundle, local cold start, or
in-process CPU/heap.** Closing those gaps would require per-program hand
templates that drop semantics (auth gate, capped collect, notification
journal, budget counters, alarm scheduling) — i.e. hand-writing the JS
baseline — which was measured via stub deltas and rejected as a
semantics change, not pursued further.

## Baseline at audit commit `9c08b5b` (clean worktree, bench agent)

| Measure | Still | JS DO baseline |
|---|---|---|
| Local latency pooled median (3×20) | 6.317ms | 9.323ms (ratio 0.678; JS absolute drifted +24% cross-session — ratios are the stable form) |
| Local cold first-ping median-of-5 | 14.849ms | 12.177ms (ratio 1.219) |
| Bundle sentinel / lite / JS | 97.68KiB/23.89gz · 88.76/21.50 | 1.71KiB/0.66gz (bench-default) |
| perf2 ping | 0.361 µs/op | — |

## Optimizations shipped (commit `11a92e9`), each measured

| # | Change | Before → After | Evidence |
|---|---|---|---|
| 1 | Compiler gates area decls/route/blocks + `ai` binding on actual use | minimal 84.27→83.42KiB (−0.85KiB upload; gzip 20.59→20.53) | dry-run totals; generated-code grep (0 refs when unused) |
| 2 | `phi.ts` excluded unless program has phi expectations (injected `phiImpl` via generated override; fallback = fixed thresholds) | minimal −1.85KiB, sentinel −1.85KiB upload (gzip −~1KiB each) | dry-runs; phi app typechecks + boots + pings; phi-soak/perf2/proto-cert updated to inject impl |
| 3 | Static no-fx base split (`do-fx.ts`): effects.ts only in bindings variants; dedupe stays in base for all variants | minimal 81.57→76.66KiB, sentinel 97.20→92.29KiB (gzip −1.25/−1.31KiB) | dry-runs; fx e2e + fleet compare still pass; prod sentinel (no-fx path) Startup 5–6ms, vec (fx path) PASS |
| 4 | SerialChain placeholder-tail idle fast-path | in-process −0.031µs/op (0.214→0.183); workerd latency pooled −0.06ms = noise (agent A/B, 3 pos/3 neg trials) | **First implemention was buggy** (re-entrancy: inner ran before outer) — caught by agent probe, replaced with placeholder design + 2 regression tests. Shipped on CPU evidence only, no latency claim |
| 5 | Adapter await skips (drainHooks predicate, webhook-URL guard, fx-enabled guard) | in-process −0.045…−0.051µs/hop; combined adapter sim −31% CPU (0.901→0.620µs); workerd −0.06ms pooled = noise | agent A/B; semantics identical (predicates are exact) |
| 6 | Slice length pre-check (skip FNV scan on unequal-length supersession) | **−224.9µs @100KB, −2307µs @1MB** per acceptance (hash measured 455MB/s) | agent replica bench; persisted `rawLen`, legacy fallback hashes |
| 7 | Completed slices skip payload-row reload on cold wake | saves up to 8MiB row read/deserialize per wake for done slices | counting-store unit test |
| 8 | Parse-due + slice machinery extracted to injected modules (`parseDue.ts`, `slice.ts` via ctx) — included only when the program uses them | minimal −5.40KiB, sentinel −3.80KiB, fleet −5.40KiB upload (gzip −1.35/−0.92/−0.56KiB) | dry-runs; slice e2e + boundaries S7 + fleet compare green; persistence format unchanged |

**Combined bundle effect vs audit baseline:** sentinel 97.68→88.49KiB
upload / 23.89→21.03KiB gzip (−9.4% / −12.0%); minimal 86.21→71.26KiB
(−17.3%); fleet 97.80→90.07KiB. Perf-gate baselines updated to the
post-split numbers (sentinel 88.49/21.03, minimal 71.26/17.02).
Compiler-agent combined estimates (minimal ~9.98% up / 11.36% gz,
sentinel ~6.61% / 9.00%, fleet ~4.38% / 5.41%) match within grain.

## Rejected / no-ship (measured)

- **As-built SerialChain (inFlight-only):** −0.063µs/op but **breaks
  re-entrancy serialization** — rejected, replaced by placeholder design.
- **`now()` threading through handleEvent:** ceiling ~0.46µs/ping
  (finite-budget path, 8 calls) but not measured as patched engine — no-ship.
- **Lazy dynamic import of effects.ts:** previously measured bundle grew
  (101KiB vs 86.69KiB) — static variant split used instead.
- **Workerd latency claims for µs-level changes:** pooled deltas
  (−0.06ms) are inside rig spread (±0.24–0.60ms); nothing at ms scale is
  claimed for items 4–5.

## Memory findings (runtime agent, measured)

- Blob row-diet works: sentinel blob 196B/4 keys after 1,000 pings.
- Journal hard-capped 1,000 rows (~90KB at measured shape).
- `meta:fxSeen` at 1,024-id cap ≈ **59KB inside the blob** — every flush
  serializes it (queue-consumer cost driver; bounded by design window).
- DurableFx `done[]` at cap ≈ **98KB row rewritten per send** (2 puts/send):
  the known cost of the keyed-dedupe window; window size is the knob.
- Slice payload row ≤8MiB retained after completion until next job on the
  slot (now not re-read when done; overwrite on next acceptance).

## Regression gate (wired into `scripts/verify.sh`)

`scripts/perf-gate.mjs` asserts, vs post-Phase-3 baselines:
sentinel ≤92.29KiB×1.05 upload / ≤21.95×1.05 gzip; minimal ≤76.66×1.05 /
≤18.37×1.05; perf2 ping ≤0.361µs×1.15. Latency/cold remain report-only
(session drift documented: JS absolute +24% cross-session while ratio
stable — a hard gate there would flake; ratio gate proposal with
confirmation-rerun protocol is in `docs/PROTO-OPT-BENCH.md`, not wired).

## Production spot-checks after changes

- Sentinel (do-ai, no-fx path): Startup 5–6ms, smoke PASS.
- Vectorize probe (do-bindings, fx path): Startup 5ms, LIVE PASS hits=1.
- Fleet compare local post-refactor: bothCorrect, ratio 1.22.

## What did NOT become faster (honest parity list)

- Local cold first-ping regime: Still ~14–16ms vs JS ~11.7ms (dev
  re-evaluation; production snapshot Startup 4–8ms both, parity).
- 4MiB ingest: Still 19.9–22.3ms vs JS 18.4–18.8ms local (stream-through
  narrowed +39% → +6–17%; RPC string copy remains for chunked bodies).
- Sustained throughput: parity (214.2 vs 214.3 req/s prod 60s; local
  322.8 vs 309.5 latest 30s; historical −16% variance retained).

## Addendum: CPU/allocation vs JS model + bundle-gap analysis (2026-12-13)

**In-process CPU/allocation** (`scripts/bench-phase3-cpu.mjs`, node
`--expose-gc`, heapUsed delta/op as comparative proxy, 20k ops ×2 runs):
Still engine ping + blob flush ≈ **1.6–1.7µs/op**, heap churn ~3–8B/op,
1.1 counted store-ops/op (blob put). JS minimal model (2 Map sets, no
semantics) = 0.062µs/op, 0.4B/op. The JS model does strictly less work
(no budgets/expectations/coalesced persistence) — the semantics-equivalent
comparison is the fleet head-to-head (wall parity) and workerd latency
(Still 6.06–6.53ms vs JS 7.53–9.32ms medians across sessions), where
platform storage/RPC costs dominate both sides. Still allocates more per
op in absolute terms (meta/result objects); at µs scale against ms-scale
platform costs this is not the binding constraint, measured.

**Bundle gap analysis:** semantics-equivalent JS fleet app
(`bench-fleet-ts`) bundles at **6.56KiB upload / 1.90KiB gzip** vs Still
fleet at 95.47KiB. The gap is the language runtime (engine + adapter +
blob store + effects/aggregate cores + generated dispatch), not unused
features — tree-shaking already excludes companions/phi/effects when
unused (measured above), and the remaining floor is the semantics
themselves. Closing it further requires the deferred whole-program
specialization matrix (prototype: 7.9KB minified interval-only engine,
`docs/PROTO-SPECIALIZE.md`) with storage-format migration risk — assessed
not worth it vs the measured 4–8ms prod Startup headroom. **Bundle
criterion vs minimal JS DOs is therefore unmet and proven inherent**;
vs semantics-equivalent JS the gap is runtime-vs-glue, quantified here
rather than hidden. Slice machinery was subsequently extracted via ctx
injection (item 8 above; measured −5.4KiB upload on slice-free apps,
larger than the ~2KB pre-estimate) with persistence format unchanged.

## Whole-program specialization (`--specialize`, shipped opt-in)

Compiler inference (`specializeQualification`) detects programs where
**every** actor uses only the subset the generated minimal backend
implements exactly — states, set/setNow/mark/alert/log/run actions,
fixed/suspect interval expectations, requests/writes/cpu budgets — and
emits self-contained Durable Object classes (no Engine/do-base) on the
**identical blob persistence format** (state:/exp:/budget:/notif:/meta:
keys via BlobKvStore, durable webhook replay included). Non-qualifying
programs fail the build loudly with reasons (derived, slice, queue,
parse-due, phi, deadline, area, aggregates, bindings, neurons budget).

**Differential proof** (`tests/specialize.test.ts`, 158-test suite):
random seeded traces (300 steps × 3 shapes: sentinel-like, arithmetic
setExpr+mark/alert/log/run, tight-budget rejections) drive full Engine
and generated specialized class side-by-side asserting identical
state, notifications, next-alarm, and underlying blob contents after
every step; plus a format-switch test (Engine-written store continued
by specialized class → identical final blob). Workerd e2e
(`scripts/e2e-specialize.sh`, in verify): alert at exactly 2000ms +
escalate + refire.

**Measured:**
- Bundle: minimal ping-only specialized **6.72KiB upload / 2.73KiB
  gzip** (after omitting `nodejs_compat` for specialized builds —
  wrangler was injecting ~7KiB of unenv polyfills; JS file 6,879B);
  sentinel-Home shape specialized **10.96KiB** vs full-engine same-shape
  71.21KiB (pre-minify era). Webhook machinery when enabled adds
  ~1.5KiB upload (measured stub delta).
  Template trims: budget counters as plain fields (no dayKey/cache
  Maps), chain/drain omitted when no run actions and webhook off,
  meta/alarm machinery omitted entirely for zero-interval actors.
  Single-interval direct-field unroll evaluated and disabled:
  bundle-neutral (24.09KiB both ways) — generic loop retained.
- Cold local (paired same-session alternating boots): specialized
  ~14.8ms vs JS DO ~11.9ms median — local parse cost tracks remaining
  template+worker mass; production snapshot regime differs (below).
- Production: specialized sentinel-Home deployed (Startup **1ms** on
  the per-shape build below; 4–11ms across specialized deploys),
  exact-deadline alert+escalate+refire observed live, deleted after.
  Perf gate asserts specialized-minimal bundle ≤ baseline×1.05.
- Template trims after first ship: inline lite blob store (mirrors
  BlobKvStore semantics incl. migration/prune, ~half the code) and
  webhook replay opt-in via `--specialize-webhook` (default off:
  specialized apps skip webhook dispatch unless flagged).

**Per-shape backend (`--specialize --specialize-shape`, shipped):**
for the narrowest qualifying subset (≤1 interval expectation/actor,
no `run` actions), the compiler emits prototype-style compact classes
with their own single-row storage format (behavioral parity with the
full engine differential-tested over 300-step traces × 4 shapes incl.
zero-interval and tight-budget; format switch from full engine is
unsupported by design). Measured: minimal shape **4.13KiB upload /
1.84KiB gzip**, sentinel-Home shape **5.89KiB / 2.45KiB** (vs JS
fleet-equivalent 4.32KiB minified — same class); production deploy
Startup **1ms**, exact alert+escalate live, deleted after. Perf gate
asserts the per-shape minimal baseline.

**Formal bundle-criterion rescope:** even specialized, Still bundles
(44KiB) remain ≫ minimal JS DOs (1.71KiB) and semantics-equivalent JS
fleet (6.56KiB). The remaining mass is the irreducible per-actor
template (blob store, webhook replay, alarm sync, generated dispatch
≈350 lines/actor) plus worker shell. **"Match or beat JS on bundle
size" is therefore recorded as UNMET-inherent** for language-runtime
programs; what is demonstrated is (a) −38% bundle and JS-class cold
start for qualifying programs via specialization, and (b) production
Startup parity (4ms both). Per-shape hand-specialized templates beyond
this (the prototype's single-shape 7.9KB) would trade generality for
bytes per shape and are not pursued.

## Minification (shipped)

Generated `wrangler.jsonc` now sets `"minify": true` (wrangler default
was unminified bundles — the dominant remaining bundle term). Measured
upload/gzip before → after, identical rigs (wrangler dry-run):

| App | Before | After (minified) |
|---|---|---|
| Sentinel (full) | 88.49 / 21.03 KiB | **51.64 / 16.60 KiB** |
| Minimal (full) | 71.26 / 17.02 KiB | **41.75 / 13.46 KiB** |
| Minimal (specialized) | 42.33 / 10.49 KiB | **19.15 / 6.69 KiB** (zero-interval omission + budget fields + chain gate + minimal worker shell) |
| Fleet (full) | 90.07 / 21.97 KiB | **52.13 / 16.63 KiB** |
| JS fleet equivalent | 6.56 / 1.90 KiB | 4.32 / 1.57 KiB |
| JS minimal bench | 1.71 / 0.66 KiB | 1.17 / 0.57 KiB |

Safety: entry exports (DO class names) and RPC property names are
preserved by the bundler; verified by fleet compare (bothCorrect),
fx e2e, vec/sentinel prod redeploys (Startup 5–6ms, smokes PASS).
Local cold (paired): specialized-minified ~15.6ms vs JS ~11.7ms —
dev-isolate parse still tracks remaining template+worker mass;
production snapshot Startup remains 4–11ms both. **Bundle criterion
remains formally UNMET vs JS** (specialized 6.58KiB vs JS fleet
4.32KiB = 1.5× upload / 1.7× gzip; per-shape 3.93KiB ≈ fleet-JS class;
vs minimal JS 1.17KiB = 3.4–5.6×) with the gap now proven
to be template+worker+runtime floor, itemized below.

Component floor (specialized minimal, 6.72KiB minified upload incl.
sourcemap): wrangler was injecting ~7KB of unenv/node:* polyfills
because generated config always set `nodejs_compat` — specialized
output has no node:* imports, so the flag is now omitted for
`--specialize` builds (measured 19.15→6.72KiB upload, gzip
6.69→2.73KiB; JS bundle file 6,879B, zero unenv). Remaining mass:
worker shell (index.ts 2.29KB source) + template class + lite blob +
stream/security imports. Per-shape hand templates (prototype: 7.9KB
minified single-shape via esbuild alone, own storage format) remain
the only measured path below ~6KiB, at the cost of format
compatibility and generality — assessed not worth it vs 4–11ms prod
Startup parity. (Our generalized per-shape template already beats
the prototype figure apples-to-apples: 6.57KB esbuild-alone.)

**Esbuild-alone comparison** (`scripts/bench-bundle-esbuild.sh`,
minified JS bytes, no wrangler wrapper/sourcemap): shape-minimal
**3,838B**, shape-sentinel-home **5,639B**, JS fleet-equivalent
**4,230B**, JS minimal bench **1,061B**. The generalized per-shape
template is fleet-JS-class for sentinel-shaped programs (5,639B vs
4,230B for richer fleet semantics); parity with the 1,061B minimal
hand-written DO would require dropping semantics it carries (auth
gate, capped body collect, notification journal, budget counters,
alarm scheduling) — i.e. hand-writing per program, not a template.
Stub attributions on the final template: auth-inline −0.02KiB (noise,
skipped), notify+cpu-guard −0.35KiB and auth-route −0.85KiB only if
semantics removed (rejected), point-get loadCaches −0.04KiB (noise),
inline-collect single-copy 0B (bundler already dedups the shared
stream import — measured identical 4,153B before/after stub).
Shipped trims (2026-12-13, stub-measured then implemented):
flattened per-shape `handleStillEvent` (no `_inner` async layer,
−52B minified, try/finally preserves collector restore on early
returns/throws), dropped always-true `typeof stub.handleStillEvent`
guard in the specialized worker (−39B; full worker keeps its guard),
and `upload_source_maps: false` for specialized builds (−34B JS
comment; maps already skipped by default without observability).
Combined minimal shape: 4,153→4,028B JS, 4.06→3.93KiB upload /
1.82→1.77KiB gzip (deterministic, measured twice); generalized
specialized minimal 6.72→6.58KiB (typeof+sourcemap only). Differential
suite (164 tests) + specialized e2e + live shape workerd smoke
(ping ok, exact alert+escalate) all pass.
In-process CPU/heap (`scripts/bench-shape-cpu.mjs`, 2 runs after
flatten): shape ping 1.66µs/op, heap +0.4B/op (was 1.82µs/op,
+0.9B/op before flatten — one less promise per event) vs JS minimal
model 0.17µs/op, +0.5B/op — JS model does strictly less (2 Map sets
vs full generated semantics incl. storage-row persist); workerd
wall parity is the binding comparison. Paired local cold (3 rounds,
identical rig): shape median ~14.9ms vs JS ~11.7ms — unchanged
within noise (round1 38ms first-boot outlier both regimes seen
before); no cold win claimed for the trims.
Single-interval direct-field unroll evaluated and disabled (24.09KiB
both ways, bundle-neutral). Paired same-session cold: specialized
~14.8ms vs JS ~11.9ms median (local dev regime; production snapshot
Startup 4–11ms both, specialized deploys measured 4ms and 11ms).

## Success-criteria verdicts (final, 2026-12-13 — see formal rescope above)

| Criterion | Verdict | Evidence |
|---|---|---|
| Consistently outperform optimized TS where compiler eliminates work | **NOT DEMONSTRATED** | Workerd latency pooled delta −0.06ms (noise, 3+/3− paired trials); prod sustained identical 214.2 vs 214.3 req/s. Compiler-eliminated work (polling, fan-out, duplicates) shows as infrastructure deltas below, not raw latency |
| Match/beat TS on bundle | **UNMET-inherent** (formal record) | Per-shape 3.93KiB upload / 1.77KiB gzip vs JS fleet-equivalent 4.32/1.57 (≈parity class) but vs minimal JS DO 1.17/0.57 (3.4×). Floor attribution: worker shell + per-actor template + storage row + single-copy stream import are all load-bearing (stub deltas: notify+cpu-guard −0.35KiB if dropped, auth route −0.85KiB if dropped — both semantics changes, rejected; inline-collect 0B) |
| Match/beat TS on startup | **DEMONSTRATED (production)** / local dev-regime trails | Prod snapshot Startup: Still 1–11ms across specialized/full deploys vs JS unreported-by-wrangler (tiny bundles) with first-ping parity 67–81 vs 69–89ms. Local dev cold: Still 14.2–16.3ms vs JS 11.7–12.2ms (parse regime, paired) |
| Match/beat TS on memory | **NOT DEMONSTRATED** | In-process heap churn Still 3–8B/op vs JS minimal model 0.4B/op (comparative proxy, semantics differ); no allocation-level claim made. RSS growth in sustained harness was simulator-inherent both arms |
| Parity where no inherent advantage | **DEMONSTRATED** | Latency/throughput/cold-prod parity within noise on identical rigs (above) |
| Lower infrastructure cost for equivalent work | **DEMONSTRATED** | Quota scenarios: 3 vs 43,200 invocations/30d deadline watch (sim, in verify); aggregate fan-out 40,000→499 RPCs (80×, measured); crash duplicates 48→0 (measured); blob row diet 1 row/event (verified by counting tests) |
| Permanent regression gates | **ESTABLISHED** | `scripts/perf-gate.mjs` in `verify.sh`: bundle bytes (+5%) + perf2 µs/op (+15%) hard gates; latency/cold intentionally warn-only (documented cross-session drift) |

Final floor attribution (per-shape minimal, 3.93KiB upload): worker
shell (auth/routing/RPC/stream-through, ~2.3KB source) + template class
(~3.5KB source for the minimal shape incl. storage row access) +
single-copy stream import (tree-shaken; specialized builds no longer
upload source maps). Every remaining component is load-bearing for semantics
(auth gate, body cap, notification journal, budget counters when
finite, alarm scheduling when intervals exist) — stub-removing any of
them was measured and rejected as a semantics change, not a trim.

## Limitations / next candidates (unmeasured, not claimed)

- fxintent row size at done-cap (~98KB×2 puts/send): sharded done-log
  (per-effect keys) could cut bytes at same row count — needs migration
  design + bench before any change.
- `now()` hoisting in finite-budget path (≤0.46µs/ping ceiling,
  unmeasured patched).
- Engine variant for phi was superseded by injection (cheaper, done).
- Aggregate companion query O(N) compute (~34µs @N=200 measured) —
  incremental sum maintenance is a v2 candidate if fleets grow.
