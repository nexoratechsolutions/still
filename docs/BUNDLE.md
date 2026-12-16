# Still bundle / module-graph audit

Snapshot: 2026-12-12 20:32 UTC, HEAD `e20aa8e` ("P0 runtime fixes…", `src/`
clean at snapshot), Node v22.24.0, esbuild 0.28.2. The main agent was editing
`src/` concurrently earlier in the day (queue ack/retry landed as `8c91bde`);
every number below is from two consecutive identical script runs at the
snapshot. Re-run the script to refresh. Line refs are to the snapshot tree.
This doc proposes codegen changes only — no `src/` changes were made.

```bash
npm run build && node scripts/bundle-audit.mjs   # prints JSON; builds into /tmp/bundle-audit/{full,lite,noai,nobindings,noarea}
```

Per-PERF-AUDIT's bundle section (docs/PERF-AUDIT.md, "Memory & boot
analysis"): the sentinel bundle was 25,370 B unminified / 15,196 B minified /
5,323 B gzip-min at that snapshot. It has since grown to
66,319 / 38,054 / 12,870 (full variant below) — mostly new runtime surface
(bindings helpers, AI fallback, area companion, blob store, phi math,
workflow-slice delegation, queue settlement) that is retained by default
even when the program uses none of it. Recovering that retention is the
subject of this audit.

## Method and variants

`scripts/bundle-audit.mjs` builds each variant with
`node dist/src/cli.js build … --app-name still-bundle-<variant>`, then
bundles `src/index.ts` with esbuild (`--bundle --format=esm
--platform=neutral --external:cloudflare:workers`), once minified and once
not, with `--metafile` for both. It reports minified bytes, gzip bytes
(`zlib.gzipSync`, level 9, of the minified bundle), unminified bytes,
output (chunk) count, and per-input-module `bytesInOutput` from the
metafiles, plus generated-code markers and runtime files copied to the app
but excluded from the bundle.

| Variant | Source | CLI flags | Isolates |
|---|---|---|---|
| `full` | `examples/sentinel.still` | — (defaults) | baseline |
| `lite` | `examples/sentinel.still` | `--no-ai --no-bindings` | AI + bindings cost |
| `noai` | `examples/sentinel.still` | `--no-ai` | AI cost |
| `nobindings` | `examples/sentinel.still` | `--no-bindings` | bindings cost |
| `noarea` | sentinel minus `area quorum 3;` (synthesised into `/tmp/bundle-audit/_sources/`, `examples/` untouched) | — | AreaWatch/area cost |

There is no `--no-area` flag (`src/cli.ts:57-67` parses only `--no-ai` /
`--no-bindings` among feature flags), hence the synthesised source.
`examples/e2e.still` was not used for `noarea`: its Home actor also declares
`area quorum 3`, so it cannot isolate the area cost. Sentinel is the right
base for all five: it exercises interval + deadline expectations, an
`on email → parse-due` handler, an area quorum, and **no** `uses`
bindings, phi, slice, queue, or workflow declarations.

## Measured variant sizes

| Variant | Minified B | gzip-9 B | Unminified B | Chunks | Δ min vs full | Δ gzip vs full |
|---|---:|---:|---:|---:|---:|---:|
| full | 38,054 | 12,870 | 66,319 | 1 | — | — |
| lite | 31,085 | 10,547 | 53,432 | 1 | −6,969 (−18.3%) | −2,323 |
| noai | 34,416 | 11,590 | 59,653 | 1 | −3,638 (−9.6%) | −1,280 |
| nobindings | 34,748 | 11,843 | 60,171 | 1 | −3,306 (−8.7%) | −1,027 |
| noarea | 35,243 | 12,201 | 61,690 | 1 | −2,811 (−7.4%) | −669 |

Chunk count is 1 in every variant, as expected: the entry must export the
Durable Object classes (`src/compiler.ts:368`), so there is one isolate
script; code-splitting would not reduce deployed bytes. Attribution:
**AI adapter = 3,638 min B** (full−noai; `runtime/ai.js` 3,059 B plus the
`do.js`→`do-bindings.js` adapter difference), **bindings = 3,306 min B**
(full−nobindings; `runtime/bindings.js` 3,184 B plus adapter difference),
**area = 2,811 min B** (full−noarea; see breakdown in F1), and
lite ≈ AI + bindings (6,969 ≈ 3,638 + 3,306 + 25 B adapter rounding).

Spot checks with the same method (not script variants, for applicability):
`e2e.still` full 37,501 B / lite 30,533 B (Δ 6,968 — identical AI+bindings
cost despite having no parse-due handler), `calc.still` full 34,902 B /
lite 27,936 B (Δ 6,966), `slice-workflow.still` 35,070 B (with
`workflowSlice.js` correctly retained at 323 B), `bindings.still` 34,655 B.

## Per-module retained bytes (full, minified metafile)

| Module | bytesInOutput (min) | bytesInOutput (unmin) | Share |
|---|---:|---:|---:|
| `runtime/engine.js` | 15,953 | 27,216 | 41.9% |
| `runtime/do-base.js` | 6,434 | 9,923 | 16.9% |
| `src/index.ts` (generated worker) | 3,295 | 5,977 | 8.7% |
| `runtime/bindings.js` | 3,184 | 5,964 | 8.4% |
| `runtime/ai.js` | 3,059 | 5,681 | 8.0% |
| `runtime/blobstore.js` | 1,788 | 3,278 | 4.7% |
| `runtime/phi.js` | 1,537 | 2,446 | 4.0% |
| `src/actors.ts` (generated) | 966 | 1,864 | 2.5% |
| `runtime/do.js` | 717 | 1,190 | 1.9% |
| `runtime/security.js` | 512 | 1,162 | 1.3% |
| `runtime/stream.js` | 294 | 558 | 0.8% |
| `runtime/area.js` | 250 | 713 | 0.7% |

Rows sum to 37,989 B; the remaining ~65 B is esbuild wrapper attribution.
Presence across variants: `ai.js` only in full/nobindings, `bindings.js`
only in full/noai, `area.js` in all but noarea, `do-lite.js` present in lite
metafile inputs at **0 bytesInOutput** (pure re-export, `src/runtime/do-lite.ts:4`),
`workflowSlice.js` in none (correctly conditional, below). `phi.js`,
`security.js`, and `stream.js` are retained in **every** variant.

## Findings

### F1 (bug + waste): AreaWatch subset is gated inconsistently; dangling class when no `area quorum`

The compiler computes `areaActors` correctly — actors with
`areaQuorum !== undefined` **and** an interval expectation
(`src/compiler.ts:291-293`) — and gates on it for the import
(`src/compiler.ts:299`), the worker re-export list (`src/compiler.ts:367-368`),
and wrangler bindings/migrations (`src/compiler.ts:517,523`). But the
generated subclass is emitted on a different predicate — *any* interval
expectation (`src/compiler.ts:312-318`, `interval` at `:304`), with
`quorum: actor?.areaQuorum ?? 3` papering over the absence.

Consequence, verified on the generated `noarea` app: `src/actors.ts:50`
contains `export class HomeAreaWatch extends AreaWatch` with **no**
`AreaWatch` import (`tsc` → `TS2304: Cannot find name 'AreaWatch'`; the
full app typechecks clean). Any interval actor without `area quorum`
declarations hits this. The deployed bundle still works — the unexported
class is tree-shaken because the worker does not re-export it — which is
why `full−noarea` measures the true area cost (do-base differential
6,434−3,910 = 2,524 B for the `AreaWatch` class at
`src/runtime/do-base.ts:250`, plus `area.js` 250 B, plus 24 B of worker
maps, ≈2,811 B total). But generated apps fail typecheck (`src/cli.ts`
users running their own `tsc`, cf. `build:example` in `package.json`).
Fix is in R5: emit the subclass under the same `areaActors` predicate.

Related waste: even in `noarea` (and `calc`), the generated worker still
contains the full area machinery — `AREA_EVENTS`/`AREA_TIMEOUTS`/
`areaLastPing` (`src/compiler.ts:369-371`), the `/area/…` route
(`src/compiler.ts:417-423` in template terms), and the per-event area
throttle block (`src/compiler.ts:446-459`). The script's markers confirm
`"_AREA": 2` occurrences in the noarea `src/index.ts`. Patch experiment
(deleting that block from a copy of the generated noarea app and
rebundling): **−656 min B / −180 gzip B** still paid by every no-area app.
The block also runs per event today: `AREA_EVENTS[…]` lookup and
`` env[`${ACTOR}_AREA`] `` string interpolation execute for every event
even for actors with no area companion (`src/compiler.ts:446-448`).

### F2: AI and bindings adapters are default-on regardless of program features

CLI defaults both features on (`src/cli.ts:57-58`, passed at `:75`);
compiler treats anything-not-false as on (`src/compiler.ts:250-252`).
Neither adapter is justified by sentinel's program shape:

- **Bindings (3,306 min B measured).** Sentinel declares no `uses`
  bindings (the compiler collects declared bindings into a map at
  `src/compiler.ts:532` for wrangler, finding none), and the generated
  actor classes are empty apart from `__stillConfig`
  (`src/compiler.ts:307-309`), so `this.bindings` is never referenced in
  generated code. It is retained solely because the `bindings` getter in
  `src/runtime/do.ts:18-21` constructs `StillBindings`
  (`src/runtime/bindings.ts:127-396`: KV/R2/D1/queue/analytics/vectorize/
  hyperdrive/workflow/cache helpers), which esbuild cannot shake
  method-by-method. The intended consumer is a hand-edited hook — but such
  a hook needs a wrangler binding entry anyway, which is only generated
  for declared `uses` (`src/compiler.ts:526-555`).
- **AI (3,638 min B measured; legitimate for sentinel, waste elsewhere).**
  Sentinel's Invoice has `on email → parse-due` with a neurons budget, so
  the fallback (`src/runtime/do.ts:23-45` → `src/runtime/ai.ts:256-264`)
  is at least reachable. But `examples/e2e.still` and `calc.still` have no
  parse-due action anywhere, yet pay the identical 3,638 B. The runtime
  already knows: `maybeAiParse` scans handlers for a parseDue action per
  event (`src/runtime/do.ts:27-30`) — a predicate the compiler can evaluate
  at codegen time from the AST.

### F3: `phi.js` retained in every variant; no example uses phi

`src/runtime/engine.ts:102` imports `phiAccrual, phiThresholds`
unconditionally; call sites are behind runtime `e.phi` checks
(`src/runtime/engine.ts:662-665`, `:937-961`, `:1030`). The compiler only
writes `phi` into a config when the AST has it (`src/compiler.ts:157`),
and no file in `examples/` uses phi at all — sentinel included. Retained:
**1,537 min B** every variant. Patch experiment (stubbing `phi.js` in a
copy of the lite app): **−1,492 min B / −826 gzip-9 B**. Unlike the engine
monolith (F5), phi is already its own module (`src/runtime/phi.ts:71,88`),
so this is the cheapest large win available (R4).

### F4: Generated worker emits optional handlers unconditionally

The compiler already computes every relevant predicate, then the
`workerTs` template ignores most of them. Patch experiments (delete the
block from a copy of the generated app, rebundle minified; deltas vs the
unpatched base):

| Block | Template ref | Predicate already computed | Saving when absent |
|---|---|---|---:|
| `/__workflow/…` route | `src/compiler.ts:409-416` | `workflowBindings`+`sliceWorkflowBindings` `:265-285` | 440 B / 108 gz |
| `queue()` handler + `QUEUE_ROUTES` | `src/compiler.ts:372,481-500` | `queueRouteEntries` `:349-357` (empty `{}` in sentinel) | 477 B / 156 gz |
| `email()` handler | `src/compiler.ts:465-480` | `emailBindings` `:358-361` (empty `[]` in e2e/calc generated workers) | 339 B / 96 gz (calc base) |
| ASSETS fallbacks ×2 | `src/compiler.ts:401-403,430-432` | `opts.assets` gates wrangler only (`:571`) | 58 B / 24 gz |
| area worker code | see F1 | `areaActors` `:291-293` | 656 B / 180 gz (noarea base) |

Sentinel pays the first, second, and fourth rows despite empty
predicates. The email row is paid by every app with no `on email` actor.

### F5: Engine monolith retains feature machinery the config proves unused

`runtime/engine.js` is 41.9% of the full bundle and is a single module, so
metafile attribution cannot separate its internal features. Segment sizes
below are byte counts in `dist/src/runtime/engine.js` (34,578 B total),
converted at the engine's overall minify ratio (15,953/34,578 ≈ 0.46) —
labelled estimates, ±~20%:

- **Slice machinery** — `sliceKey`/`stepSlice`/`sliceActions`
  (`src/runtime/engine.ts:748-872`), slice list construction
  (`:287-296`), continuation loops (`:927-929`, `:1019-1020`): 4,234 dist B
  → **~1.9 KB min** when no handler has a `slice` action (true for all five
  audit variants and for calc/e2e). Bundle markers `"slice "` /
  `"complete ("` appear twice in every variant's minified bundle.
- **Parse-due cluster** — `MONTHS`+`parseDueText`
  (`src/runtime/engine.ts:137-175`) plus `applyParseDue`/`applyParsed`
  (`:874-917`): 3,332 dist B → **~1.5 KB min** when no parse-due action
  exists *and* AI is off (calc-lite/e2e-lite shape). With AI on, `ai.ts:257`
  still calls `parseDueText`, so only `apply*` (~800 B est.) is removable.
- **Derived machinery** — `getDerived`/`evalDerived`/`evalExpr`
  (`src/runtime/engine.ts:496-538`) and invalidation (`:590-600`):
  1,621 dist B → **~0.75 KB min** when `derived: []` and no `setExpr`
  actions (sentinel, e2e). `evalExpr` is shared with `setExpr` (`:712`),
  so the gate needs both predicates false.
- **Dead `EngineOptions` plumbing (all generated apps)** — the `aiParse`
  branch (`src/runtime/engine.ts:874-891`) can never fire in a generated
  app: the adapter constructs `Engine` with only `onNotify`/`customAction`
  (`src/runtime/do-base.ts:42-50`), and AI fallback is instead done by
  `maybeAiParse` rewriting the payload. Its `aicache:` key logic literally
  duplicates `src/runtime/ai.ts:206` (two `aicache:` sites in the full
  bundle, one — the dead engine one — in lite). Likewise the coalesce
  cache (`src/runtime/engine.ts:351,639-646,729-734`) is never enabled by
  the adapter. Both options are exercised only by direct-`Engine` tests
  (`tests/still.test.ts:371,472,574`). Combined est. **~0.5 KB min** in
  every generated bundle.

### F6: Workflow-slice delegation in the DO adapter is unconditional

`handleStillEvent` begins by searching handlers for a `slice … via
workflow` action (`src/runtime/do-base.ts:140-159`) — a `find` over
handlers+actions on **every event**, plus ~1.3 KB dist B of delegation
code — although the compiler knows exactly which actors have such actions
(`src/compiler.ts:272-285`, used to gate the `workflowSlice` import at
`:297` and the generated workflow classes at `:322-334`; verified: the
slice-workflow example retains `workflowSlice.js` at 323 min B, sentinel
retains none). Patch experiment (deleting the branch from a copy of the
lite app's `runtime/do-base.js`): **−688 min B / −227 gzip-9 B**. The
worker-side mirror, the `/__workflow/` route, is F4 row 1.

### F7: Security gate is unconditional (deliberate — opt-in only)

Worker imports `isAuthorized`/`contentLengthOk` unconditionally
(`src/compiler.ts:365`, used at `:408,438` in template terms);
`runtime/security.js` retains 512 min B in every variant
(`src/runtime/security.ts:55-84`, `timingSafeEqual`/`extractBearerToken`
pulled in by `isAuthorized`). Patch experiment (removing the worker gate;
`do-base` still imports `MAX_EVENT_BYTES`, `src/runtime/do-base.ts:18`, so
the module collapses to the constant): **−759 min B / −252 gzip-9 B**.
This is a *deliberate* default (shared-secret gate, docs/DESIGN.md safety
section) — the proposal (R9) is an opt-in `--no-auth` flag, never a
default change.

### F8: CLI copies the entire runtime into every generated app

`src/cli.ts:141-147` copies all 14 runtime `.js` files (75,696 B in the
audit snapshot) plus `.d.ts` files into every app, regardless of variant.
Tree-shaking excludes the unimported ones from the bundle — full app
excludes 2,862 B of JS, lite 17,987 B (ai, bindings, three alternate
`do-*` adapters, workflowSlice), noai 10,449 B, nobindings 10,325 B,
noarea 4,688 B (script field `runtimeJsExcludedBytes`) — so this is not
deploy-bundle waste, but it bloats the source tree, watch/typecheck
surface, and invites importing the wrong adapter variant by hand. The
alternate `do-ai`/`do-bindings`/`do-lite` files are dead weight in every
app but one.

### F9: wrangler grants the AI binding even in lite/noai builds

`ai: { binding: "AI" }` is emitted unconditionally (`src/compiler.ts:513`);
the script confirms `wranglerAiBinding: "AI"` in all five variants,
including `--no-ai`. Zero bundle bytes, but an unused platform binding
grant and a misleading config. One-line fix bundled with R1.

### F10: Small duplications (investigated, mostly non-issues)

- **Config JSON is not duplicated in the bundle.** `actors.ts` emits one
  pretty-printed object per actor and references it from the class static
  (`src/compiler.ts:306-308`); unique config strings (`owner`,
  `neighbour`, `receipt matches amount`) each occur exactly once in the
  minified bundle. Pretty-printing costs 490 B of *source* indent in
  sentinel's `actors.ts` (2,222 B; stripping all leading indent → 1,730 B)
  but the minified delta measured **0 B / 0 gz** — do not "optimize" this.
- **AREA_EVENTS/AREA_TIMEOUTS duplicate data** already present in
  `__areaConfig` (`src/compiler.ts:315` vs `:369-370`) and in the actor
  config's expectation (`event`/`afterMs`). Tens of bytes per area actor;
  subsumed by gating the area block (R5).
- **Route table is not built per request.** `routesCache` is a `WeakMap`
  keyed by `env`, built once (`src/compiler.ts:376,424-427`). No action.
- **Duplicate import/export name lists** in generated code (two import
  statements from the same `do-*` module in sentinel's `actors.ts`;
  import+export lists at `src/compiler.ts:296-300,367-368`) are merged by
  the bundler: 0 bundle bytes. Source hygiene only, if touching the
  template anyway.

### Already good (verified tree-shaken, no action)

`WriteBatcher`, `Slicer`, `MemoryStore` (`src/runtime/engine.ts:82,1066,1109`),
`linesFromStream` (`src/runtime/stream.ts:31`), `AreaTracker`
(`src/runtime/area.ts:143`), and `chunkItems`
(`src/runtime/workflowSlice.ts:17`) are absent from all bundles — they are
library/test exports only (`src/index.ts:19-21,29,31,33`). The conditional
imports that do exist work: `AreaWatch` import (`:299`), `WorkflowEntrypoint`
+ `runSliceChunks` (`:296-297`), and the `do-*` adapter variants by flag
(`:250-252`) — `workflowSlice.js` appears only in the slice-workflow spot
check. Type-only imports are erased in `dist` (e.g. no `bindings.js`
runtime import in `do-base.js`).

## Ranked optimizations (for the main agent; no src changes made here)

Evidence key: **measured** = variant delta or patch experiment above;
**est.** = segment-size estimate ×0.46 (F5), ±~20%. Savings are minified
bytes / gzip-9 bytes. Segments for R3/R6/R7/R8 are within `engine.js` and
disjoint except as noted; R4/R5/R6 patches are in separate files and
additive with engine savings.

| # | Proposal | Saving | Applies when | Evidence | Risk / effort |
|---|---|---|---|---|---|
| R1 | **Infer AI/bindings defaults from the program** instead of default-on: bindings off unless some actor declares `uses` (map at `src/compiler.ts:532`) or `--bindings` forced; AI off unless some handler action is `parseDue` or `--ai` forced. Implementation: make CLI feature flags tri-state (`undefined` → infer in compiler; explicit `--no-*`/`--*` win). | bindings **3,306 / 1,027 measured**; AI **3,638 / 1,280 measured** where no parse-due; 6,969 total for lite-shaped programs | bindings: sentinel (no `uses`); AI: e2e/calc/bulk-shaped programs (sentinel keeps AI — Invoice parse-due is real) | full−nobindings, full−noai deltas; `src/cli.ts:57-65`, `src/compiler.ts:250-251` | LOW–MED. Caveat: hand-edited hooks using `this.bindings` without `uses` would break — but they'd have no wrangler binding to call anyway; document `--bindings` opt-in |
| R2 | **Fix the AreaWatch gating bug + gate worker area code** (F1): emit `HomeAreaWatch` subclass only for `areaActors` (same predicate as import/wrangler); omit `AREA_*` consts, `/area/` route, and throttle block when `areaActors` is empty. | bug fix (no size); **656 / 180 measured** for no-area apps | every interval actor without `area quorum` (bug); all no-area apps (bytes) | noarea patch experiment; `tsc` TS2304 on generated noarea `actors.ts:50` | LOW. Predicate already computed (`src/compiler.ts:291`) |
| R3 | **Gate engine slice machinery**: split an engine-core variant without `stepSlice` et al. (mirroring the `do-*` variant files), selected when no config handler contains a `slice` action. | **~1,900 / ~650 est.** | all audit variants, calc, e2e (no slice actions) | F5 segment 4,234 dist B; markers present in all bundles | MED. Touches alarm/recompute loops (`src/runtime/engine.ts:927,1019`); slice persistence must stay identical in the slice variant |
| R4 | **Gate phi out of the engine**: compiler picks a phi-free engine variant when no expectation has `phi` (config predicate at `src/compiler.ts:157`). Phi is already a separate module. | **1,492 / 826 measured** (stub patch) | every current example program | F3; `src/runtime/engine.ts:102` | LOW |
| R5 | **Gate optional worker handlers by existing predicates** (F4): emit `__workflow` route only if workflow/slice-workflow bindings exist; `queue()` only if `queueRouteEntries` non-empty; `email()` only if `emailBindings` non-empty; ASSETS fallbacks only if `opts.assets`. | sentinel: queue 477 + workflow 440 + assets 58 = **975 / 288 measured**; +339/96 (no-email) +656/180 (no-area) where applicable | most apps (sentinel pays 975 today) | F4 patch experiments; predicates at `src/compiler.ts:265-285,349-361` | LOW. Omitting `email`/`queue` keys from the default export is valid when wrangler declares no such bindings (same predicates drive wrangler) |
| R6 | **Gate do-base workflow-slice delegation** (F6): only include the branch (or a `do-slicewf` adapter path) when some actor has `slice … via workflow`. | **688 / 227 measured** | all non-workflow-slice apps (sentinel, calc, most) | lite patch experiment; `src/compiler.ts:272-285` predicate | LOW–MED. Also removes per-event handler `find` (`src/runtime/do-base.ts:140`) |
| R7 | **Gate parse-due cluster** when no `parseDue` action and AI off: exclude `parseDueText`+`applyParseDue`/`applyParsed` from the engine variant. | **~1,500 / ~500 est.** (apply-only ~800 with AI on, since `src/runtime/ai.ts:257` still needs `parseDueText`) | calc-lite/e2e-lite-shaped programs | F5 segments (1,620 + 1,712 dist B) | MED. `applyParsed` carries Invoice proof logic for parse-due programs — predicate must be exact |
| R8 | **Gate derived machinery** when no actor has `derived` and no handler uses `setExpr`. | **~750 / ~260 est.** | sentinel, e2e (calc keeps it) | F5 segment 1,621 dist B; `src/runtime/engine.ts:496-538,590-600,712` | LOW–MED. `getDerived` is public API for direct-Engine users — gate only the generated-app engine variant, keep full `Engine` for library/tests |
| R9 | **Remove dead `EngineOptions` plumbing from generated-app engine**: `aiParse` branch + coalesce cache (F5). Keep full `Engine` for tests/library; adapter uses slim core (or const-fold via variant). | **~500 / ~170 est.** | every generated app | `aicache:` marker count 1 even in lite; `src/runtime/do-base.ts:42-50` never passes either option; tests at `tests/still.test.ts:371,472,574` | MED. API-split design decision for main agent |
| R10 | **Opt-in `--no-auth`** worker flag omitting the security gate. Default stays on. | **759 / 252 measured** | trusted/local deploys only | F7 patch experiment | LOW effort, MED policy: never default off |
| R11 | **Copy only the runtime closure** into generated apps (variant file + transitive imports per active features) instead of all 14 JS + `.d.ts`. | 0 bundle B; **2.9–18.0 KB JS** less per app source tree | every generated app | F8; script `runtimeJsExcludedBytes` per variant | LOW. Closure list must track R3/R4/R7/R8 gating decisions |
| R12 | **Emit wrangler `ai` binding only when AI is on** (`src/compiler.ts:513` under the R1 predicate). | 0 B (config hygiene) | lite/noai builds (all variants today) | F9; script `wranglerAiBinding` | LOW, trivial |

Combined illustrated potential (disjoint-segment assumption, estimates
marked): sentinel `lite` at 31,085 B minus phi 1,492 + slice ~1,900 +
derived ~750 + dead-opts ~500 + worker gating 975 + delegation 688 ≈
**24.8 KB minified (−20% vs lite, −35% vs full)**, gzip-9 roughly
10,547 − (826+650+260+170+288+227) ≈ **8.1 KB**. These are the numbers to
re-measure after implementation, not guarantees.

Explicitly **not** recommended: compacting config JSON (0 B measured, F10),
route-table caching changes (already cached), import-list deduplication in
generated source (0 B), and chunk splitting (single-script deploy model).

Secondary per-event CPU notes (bytes-neutral, fold into R2/R6): worker area
lookup per event (`src/compiler.ts:446-448`), adapter slice `find` per
event (`src/runtime/do-base.ts:140-142`), and AI-variant handler scan per
event (`src/runtime/do.ts:27-30`) all run on hot paths for actors that
cannot trigger them; codegen predicates above remove the first two, and R1
removes the third along with the module.

## Reproduce

```bash
npm run build
node scripts/bundle-audit.mjs            # JSON table; apps in /tmp/bundle-audit/
node scripts/bundle-audit.mjs --out /tmp/elsewhere
```

Patch-experiment method (F3/F4/F6): copy a generated app under `/tmp`,
delete the cited block from the copy's `src/index.ts` (or stub
`runtime/phi.js` / delete the delegation branch in `runtime/do-base.js`),
rebundle with the same esbuild flags plus `--minify`, and diff against the
unpatched copy. Segment estimates (F5): byte ranges between the cited
function markers in `dist/src/runtime/engine.js`, scaled by the engine's
minified/dist ratio.
