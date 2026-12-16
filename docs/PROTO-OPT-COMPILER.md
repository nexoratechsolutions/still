# PROTO-OPT-COMPILER — generated-code dead weight, priced per block

Measurement only (no `src/` changes). Harness: `scripts/proto-opt-compiler.mjs`
(exit 0, one JSON report on stdout, logs on stderr). All apps are built with
the real CLI into `/tmp`; dry-runs are unauthenticated and deploy nothing.

## Method & reproducibility

- Baseline tree: commit `9c08b5b` (the script was run against a pristine
  `git archive 9c08b5b` extract in `/tmp`, because `src/` carried concurrent
  uncommitted edits by another session during measurement; when run in-repo
  the script records `HEAD` + dirty `src/` files in its JSON). It was also
  verified green in-repo (`--no-build`): on an already-gated tree the trims
  degrade to `removed=false`, delta 0, exit 0, and stub deltas reproduce
  within wrangler's rounding grain.
- Apps: (a) synthesised minimal ping-only actor (no area quorum, no
  parse-due, no `uses`, no aggregates, no phi → `do-lite`), (b)
  `examples/sentinel.still` (→ `do-ai`), (c) `examples/fleet-watchdog.still`
  (→ `do-bindings`).
- Metric: `wrangler deploy --dry-run` Total Upload + gzip, printed rounded
  to 0.01 KiB (~10 B grain; sub-grain deltas are indistinguishable from 0).
  Bytes below are parsed back to bytes (KiB = ×1024).
- Trims are cumulative hand-edits of the *generated* files in `/tmp` copies,
  dry-run re-measured after each step, and each trimmed copy is
  `tsc --noEmit`-checked (esbuild bundles some broken trims that tsc
  rejects; a failed trim must never read as a saving — this gate caught a
  real trim bug during development, fixed before the numbers below).
- Runtime attribution: replace `runtime/<module>.js` with a same-exports
  stub in a `/tmp` copy; report the dry-run delta only if the copy both
  typechecks (against the shipped `.d.ts`) and bundles. Stubs never
  execute — a stub delta on a *live* feature prices that feature, it is
  not a saving.
- Versions: node v22.24.0, wrangler 4.173.1.

## Baselines (dry-run)

| App | Variant | `src/index.ts` | `src/actors.ts` | Total Upload | gzip |
|---|---|---:|---:|---:|---:|
| minimal (ping-only) | `do-lite.js` | 6,337 B | 1,212 B | 86,211 B (84.19 KiB) | 21,105 B (20.61 KiB) |
| sentinel | `do-ai.js` | 7,461 B | 2,228 B | 100,024 B (97.68 KiB) | 24,463 B (23.89 KiB) |
| fleet-watchdog | `do-bindings.js` | 8,529 B | 2,751 B | 100,147 B (97.80 KiB) | 24,064 B (23.50 KiB) |

All three generated `wrangler.jsonc` files carry `"ai": {"binding": "AI"}`
at baseline, and all three list `env.AI` in the dry-run bindings block —
including minimal and fleet, whose selected variants never read `env.AI`.

## Per-block attribution (minimal app, cumulative trims)

| Step | Block removed | Upload saved | gzip saved | Cumulative vs baseline |
|---|---|---:|---:|---:|
| baseline | — | — | — | 86,211 / 21,105 B |
| A | `/area/<actor>/…` route block (422 source B) | **359 B** (0.42%) | **31 B** (0.15%) | 85,852 / 21,074 B |
| B | `AREA_EVENTS`/`AREA_TIMEOUTS`/`areaLastPing` decls + both area-ping reference blocks (large-body + RPC) + `handleAreaPing?` type member | **1,628 B** (1.89%) | **236 B** (1.12%) | 84,224 / 20,838 B |
| C | `ai` binding in `wrangler.jsonc` | **0 B** | **0 B** | 84,224 / 20,838 B |

A+B total: **1,987 B upload (2.30%) / 267 B gzip (1.27%)**. The same A+B
trim on the fleet app (no area quorum there either): **1,986 B / 246 B**
(100,147 → 98,161 upload, 24,064 → 23,818 gzip). Sentinel was not trimmed:
its `AREA_EVENTS` map is non-empty (Home declares `area quorum 3`), so
these blocks are live and the gate below excludes that shape — savings 0
by construction.

Risk per block if removed *under the gate* (`areaActors` empty):

- **A (route):** nothing routable is lost — no `<ACTOR>_AREA` DO binding is
  emitted without area actors (`compiler.ts:630,639` baseline), so today
  the block only ever 404s with "unknown area". After gating, `/area/…`
  falls through to the unknown-actor 404. Only observable change.
- **B (decls + refs):** with no area actors `AREA_EVENTS[actor]` is always
  `undefined`, so both reference blocks are dead branches today; removing
  them preserves semantics exactly on both the large-body (stream-through)
  and RPC paths. Also removes the per-isolate `new Map()` allocation at
  module load. The `handleAreaPing?` type member is type-only (0 bundle
  bytes itself; removed for source hygiene). Risk is purely mechanical:
  the refs must be removed from *both* paths or the trimmed worker
  references undeclared names (caught by the tsc gate above).
- **C (`ai` binding):** 0 bundle bytes — the binding lives in config, not
  in the uploaded script, in every shape. The win is surface, not bytes:
  no `env.AI` binding to accidentally spend neurons through, and the
  dry-run binding list matches what the code uses. Runtime risk is nil
  when gated on `aiOn=false`: `do-lite`/`do-bindings` inherit the base
  `maybeAiParse` no-op (`do-base.ts:346-348`) which never touches
  `env.AI`; when `aiOn` is true (`do-ai`/`do`) the binding must stay, and
  even there the fallback is optional at runtime (`env.AI` absent →
  deterministic payload passes through, `do-ai.ts:12-13`).

## Runtime-module attribution

Every generated app copies the same 16 `runtime/*.js` files
(100,232 B uncompressed, 25,727 B at `gzip -9` in total; largest:
`engine.js` 38,294/8,237, `do-base.js` 23,374/5,067, `bindings.js`
7,759/1,879, `ai.js` 6,460/2,002, `effects.js` 5,688/1,641, `phi.js`
2,873/1,122). Copied ≠ bundled: unreachable modules cost 0 bundle bytes
(see aggregate/area rows). Stub deltas (independent, vs each app's
baseline; every stub below typechecked **and** bundled):

| Module | App | Copied `.js` | Stub delta upload | Stub delta gzip | Verdict |
|---|---|---:|---:|---:|---|
| effects (DurableFx) | minimal | 5,688 B | **−4,219 B** (4.89%) | −1,086 B (5.15%) | **dead** in `do-lite`: constructed by do-base, fx never enabled |
| effects | sentinel | 5,688 B | **−4,219 B** (4.22%) | −1,157 B (4.73%) | **dead** in `do-ai`: `enableDurableFx` never called |
| effects | fleet | 5,688 B | −4,219 B (4.21%) | −1,075 B (4.47%) | **live** (`do-bindings` enables fx) — feature price, not a saving |
| phi | minimal | 2,873 B | **−2,397 B** (2.78%) | −1,045 B (4.95%) | **dead**: no phi expectation; calls guarded by `exp.phi` |
| phi | sentinel | 2,873 B | **−2,396 B** (2.40%) | −1,044 B (4.27%) | **dead** (same) |
| phi | fleet | 2,873 B | **−2,396 B** (2.39%) | −1,055 B (4.38%) | **dead** (same) |
| aggregate | minimal | 1,674 B | 0 B | 0 B | already tree-shaken (no `AggregateWatch` import) |
| area | minimal | 1,826 B | 0 B | 0 B | already tree-shaken (no `AreaWatch` import) |
| area | sentinel | 1,826 B | −624 B (0.62%) | −133 B | live core (`areaStatus`); feature-proportional |
| ai | sentinel | 6,460 B | −6,072 B (6.07%) | −1,751 B (7.16%) | live-but-conditional (`aiFallbackPayload`); feature price |
| aggregate | fleet | 1,674 B | −727 B (0.73%) | −195 B | live core; feature-proportional |
| bindings | fleet | 7,759 B | −6,594 B (6.58%) | −1,495 B (6.21%) | live (`StillBindings` queue sends); feature price |

Notes: `phi.js` punches above its uncompressed size in gzip terms (the
`normInv` polynomial constants compress poorly). `ai.js`/`bindings.js` are
copied into the minimal app (14,219 B combined) but never bundled — the
existing variant inference already works; copying is disk-only cost.

## Cold-start proxy (minimal, before/after A+B+C)

`scripts/cold-bench.sh`, 3 boots each, first POST after "Ready on"
(`wrangler dev --local`; the harness now deletes its stale log first — a
reused label can otherwise time a refused curl at ~0.1 ms):

- baseline: boots 35.2 / 16.0 / 16.4 ms → **median 16.4 ms**
- fully trimmed: boots 41.5 / 17.3 / 16.2 ms → **median 17.3 ms**
  (trimmed copy verified HTTP 200 + `tsc` clean)

No measurable delta: a 2.3% smaller bundle moves parse time by well under
the ~16 ms dev-boot/DO-spawn overhead, and n=3 first-boot outliers
(35–42 ms in both arms) swamp it. Cold-start is a bundle-size wash locally;
the case for gating is bytes + binding surface, not cold latency.

## Recommended compiler gating rules (baseline locations)

Line numbers are `src/compiler.ts` at `9c08b5b` unless stated.

1. **Gate all area-worker code on `areaActors.length`** (computed
   `compiler.ts:338-340`). Emit only when non-empty:
   - decls `AREA_EVENTS`/`AREA_TIMEOUTS`/`areaLastPing` — `:435-437`
   - `handleAreaPing?` stub-type member — `:440` (type-only, hygiene)
   - `/area/…` route block — `:501-507`
   - large-body reference block — `:527-538`
   - RPC-path reference block — `:552-565`
   This follows the precedent already in the same function: the aggregate
   route is gated on `aggregateActors.length` (`:490-500`) and the
   email/queue handlers on their binding sets (`:571-613`). Savings:
   minimal/fleet **1,987/1,986 B upload, 267/246 B gzip**; sentinel 0
   (live). Risk: §per-block A+B above; the one mechanical hazard is
   missing a reference site (both paths + decls together, or neither).
2. **Gate the `ai` wrangler binding on `aiOn`** (computed `:296` from
   `hasParseDue` `:294` / explicit `features.ai`): wrap `:626`
   (`ai: { binding: "AI" }` in the config at `:618-644`) as
   `...(aiOn ? { ai: { binding: "AI" } } : {})`. Savings: **0 B** upload
   and gzip in every shape (measured); removes unused `env.AI` from the
   deployment surface for minimal/fleet-shaped apps. Sentinel keeps it
   (`aiOn=true`). Risk: nil when `aiOn=false` (base `maybeAiParse` no-op);
   the runtime fallback already treats a missing binding as
   deterministic-only.
3. **Split the DurableFx machinery out of the fx-disabled base** —
   `do-base.ts:17` (static `effects.js` import), fields `:32-39`,
   `enableDurableFx`/`fxBindingsDeps` `:42-60`, `replayFxBestEffort`
   `:110-130`, unconditional `new DurableFx(…)` in the constructor
   `:162-180`. Only `do`/`do-bindings` enable fx (`do.ts:20`,
   `do-bindings.ts:14`); `do-lite` (re-export, `do-lite.ts:4`) and `do-ai`
   (no `enableDurableFx` call) pay for `effects.js` dead. Rule: a
   no-fx base variant (inline no-op `fxSeen*`, no-op replay) selected for
   the `aiOn=false`-bindings-off and ai-only variants at the existing
   variant switch (`compiler.ts:299`), keeping the current base for
   bindings variants. Savings where dead: **4,219 B upload** in both
   minimal (4.89%) and sentinel (4.22%), ~1.1 KB gzip. Risk: `this.bindings`
   already throws in fx-disabled builds (`do-base.ts:135-137`), and the
   fx-dedupe path is reachable only via the generated queue handler,
   which requires queue actors → `bindingsOn` → the fx base; `--no-bindings`
   with `uses queue` is a pre-existing variant hazard, not a new one.
   Do **not** substitute dynamic import: prior measurement was worse
   (101 KiB vs 86.69 KiB, lazy-split experiment reverted) — a static
   variant split is the proven pattern here (rules 1–2 and the existing
   `do-*.js` matrix).
4. **Gate `phi.js` on programs with no phi expectation** — `engine.ts:111`
   unconditional import; both call sites are already guarded
   (`phiThresholds` under `exp?.phi`, `engine.ts:790-793`; `phiAccrual`
   under `e.phi && intervals ≥ 3`, `engine.ts:1068`), so a no-phi program
   never calls them. Predicate: no interval expectation carries `phi`
   (fully determined by the AST → `toActorConfig`, `compiler.ts:187`).
   Implementation follows the variant pattern: an engine variant with
   phi stubbed inline, selected at `compiler.ts:303-305` (`engineImport`)
   next to the `do-*.js` switch (`:299`); interim alternative is shipping
   a stub `phi.js` from the CLI copy step (`cli.ts:154-163`). Savings
   where dead (all three measured apps): **~2,396 B upload (2.4–2.8%),
   ~1,045 B gzip (4.3–5.0%)**. Risk: a zero-returning stub would corrupt
   suspect/alert elapsed times *if* a phi expectation existed — the gate
   predicate and the existing call-site guards make that unreachable for
   generated apps; keep the predicate over the compiled configs, not the
   source text.
5. **No action: aggregate/area cores and variant exclusion.** Measured
   stub delta 0 wherever the companion class is not generated — the
   bundler tree-shakes `AreaWatch`/`AggregateWatch` (and their
   `area.js`/`aggregate.js` cores) out of `do-base`. Their live costs
   (area 624 B, aggregate 727 B upload) are already gated by companion
   generation (`compiler.ts:347-351,364-385`).

## Expected savings by shape (independent deltas; combinations approximate)

| Shape | Rules 1–2 (compiler.ts gates) | Rules 3–4 (runtime splits) | Combined approx. |
|---|---|---|---|
| minimal | 1,987 B up / 267 B gz (2.30% / 1.27%) + `env.AI` surface removed | effects 4,219/1,086 + phi 2,397/1,045 | ~8,603 B up (**9.98%**) / ~2,398 B gz (**11.36%**) |
| sentinel | 0 / 0 (area + ai live) | effects 4,219/1,157 + phi 2,396/1,044 | ~6,615 B up (**6.61%**) / ~2,201 B gz (**9.00%**) |
| fleet | 1,986 B up / 246 B gz (1.98% / 1.02%) + `env.AI` surface removed | phi 2,396/1,055 (effects/bindings/aggregate live) | ~4,382 B up (**4.38%**) / ~1,301 B gz (**5.41%**) |

Combined figures sum independently-measured stub/trim deltas and are
approximate (minifier/gzip interactions and the 0.01 KiB reporting grain
shift totals by tens of bytes); rules 1–2 alone move minimal 84.19 →
82.25 KiB and fleet 97.80 → 95.86 KiB upload.

## Caveats

- Dry-run totals are wrangler-reported bundle sizes at 0.01 KiB grain;
  per-block deltas near ~10 B (the route block's 31 B gzip) carry ±10 B
  grain uncertainty.
- Stub deltas price modules against the shipped `.d.ts`; the stubs are
  measurement artefacts in `/tmp` only and would break live semantics for
  the rows marked live.
- Cold numbers are local `wrangler dev` (n=3/arm) — a parity result, not a
  production Startup measurement.
- Reproduce: `node scripts/proto-opt-compiler.mjs --cold` (JSON on stdout;
  apps under `/tmp/proto-opt-compiler`).
