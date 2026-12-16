# Testing — Still

Measured 2026‑12‑12, master seed `20261212`, Node v22.24.0.

> **Status update (2026‑12‑13).** This page is the dated measurement report,
> not a live verdict. The three `fuzz2` failure classes in §4 were fixed
> after it was written: `node scripts/fuzz2.mjs` now reports
> `failuresTotal: 0` and `verdict: GREEN`, and the CLI no longer crashes on
> the §4.1 repro (it prints the checker diagnostic and exits 1). The unit
> suite has grown from 122 to the count shown in the README. Treat §4 as a
> historical record of defects that were found and closed.
Scope of this document: the unit suite, `scripts/fuzz.mjs`, `scripts/soak.mjs`,
`scripts/phi-soak.mjs`, the new `scripts/fuzz2.mjs` (multi-source fuzz +
`parseDueText` fuzz + 100k-event engine stress), and measured line/branch
coverage. No `src/` or `tests/` changes were made for this pass.

## Verdict

| Harness | Result |
|---|---|
| Unit tests (`npm test`) | **122 pass / 0 fail** |
| `scripts/fuzz.mjs` (legacy, sentinel-only) | 5,000 cases, **0 internal errors** |
| `scripts/soak.mjs` (30 d × 60 actors) | pass (details §2) |
| `scripts/phi-soak.mjs` (30 d) | pass — all 21 outages detected by every arm |
| `scripts/fuzz2.mjs` source fuzz | **FAIL — 81 internal errors + 108 integrity failures in 12,000 cases**, in 3 reproducible classes (§4) |
| `scripts/fuzz2.mjs` `parseDueText` fuzz | 6,000 cases, **0 failures** |
| `scripts/fuzz2.mjs` stress storm | **0 hard invariant violations** in 100,000 events; 5 naive invariants measured as "cannot hold by design" (§5) |

`fuzz2` exits `1` because of the source-fuzz findings in §4. The stress
storm itself is green under its hard invariants. All failing inputs are
saved under `/tmp/still-fuzz2-failures/` (21 `.still` files + `index.json`
for the recorded run) and every case is reproducible from `(seed, index)`
via the per-case seed derivation documented at the top of
`scripts/fuzz2.mjs`.

## 1. How to run

```bash
npm run build
npm test                                   # 122 unit tests
node scripts/fuzz.mjs                      # legacy sentinel-only fuzz (5,000)
node scripts/soak.mjs                      # 30-day, 60-actor soak
node scripts/phi-soak.mjs                  # phi vs fixed-timeout soak
node scripts/fuzz2.mjs                     # 12k source + 6k parseDue + 100k stress (<60s; ~5s measured)
node scripts/fuzz2.mjs --seed 777 --cases 2000 --parsedue 1000 --stress-events 10000
node --experimental-test-coverage --test dist/tests/*.test.js   # coverage table in §3
```

`fuzz2` prints a single JSON document to stdout (compatible with the
`internalErrors` / `parseDueFuzzBad` keys consumed by `scripts/verify.sh`)
and exits `1` iff internal errors, integrity failures, `parseDueText`
failures, a truncated run, or hard stress violations are found.

## 2. Harnesses that existed before fuzz2

| Harness | Measured result (this pass) |
|---|---|
| `scripts/fuzz.mjs` | 5,000 sentinel mutations: 732 compiled, 4,268 clean `ParseError`/`LexError` failures, **0 internal errors** (~0.2 s) |
| `scripts/soak.mjs` | 30 simulated days, 50 Home + 10 Invoice engines: 1,912,473 ping events, 0 rejected, 24,379 silence alerts, 20 deadline reminders, 5/10 invoices closed by proof, max 746 notifications/actor, ~16 MB heap |
| `scripts/phi-soak.mjs` | 42,906 pings, 21 outages: fixed-10m arm 0 false alerts / 565 s mean detection; phi 1→3 arm 130 false alerts / 4,293 suspects / 57 s mean; phi 2→4 arm 31 false / 844 suspects / 63 s mean. All arms detected all 21 outages |
| `scripts/e2e*.sh`, `latency-compare.sh`, `cold-bench.sh`, etc. | Present in `scripts/`; **not re-run in this pass** (workerd e2e coverage is claimed by those scripts, not measured here) |

## 3. Coverage map

### 3.1 Unit tests by file (122 total, `node --test dist/tests/*.test.js`)

| File | Tests | Primary subject |
|---|---:|---|
| `tests/still.test.ts` | 46 | Lexer/parser shapes & error positions; sentinel checks clean; checker rules (feeding handlers, field types, derived cycles/unknown refs, suspect<alert, phi thresholds, queue `uses`, slice-via-workflow sole-action); compiler output (classes, routes, wrangler, cost report, constant folding, feature variants); CLI check+build round-trip (subprocess); engine semantics (ping/silence, never-seen, invoice amount/due/reminders/proof, wrong-amount non-closure); request/write budgets; derived memoisation + transitive invalidation; run hooks + CPU guardrail; slices (chunks, 16-item checkpoint resume, alarm-throw resume, reentrancy, empty payload); neuron gate; notification retention; coalescing (+bounded cache); notification seq across wakes; cold-wake alarm recompute; fixed + phi two-stage suspect/alert; async hook draining + `SerialChain`; hot-path zero counter writes; `parseDueText` formats; `WriteBatcher`; `Slicer` |
| `tests/bindings.test.ts` | 21 | `StillBindings` against recording fakes: kv/r2/d1/queue/analytics/cache/vectorize (incl. 1000-chunk upsert)/hyperdrive/workflow/AI/secret accessors and error paths |
| `tests/security.test.ts` | 16 | `isAuthorized`, `timingSafeEqual`, `contentLengthOk`, `extractBearerToken`, `MAX_EVENT_BYTES` |
| `tests/area.test.ts` | 11 | `areaStatus` quorum/deadline boundaries; `AreaTracker` ping/prune semantics |
| `tests/ai.test.ts` | 9 | `aiParseDue` JSON extraction, caching, spend-gating, invalid-field handling; `estimateNeuronsDefault` |
| `tests/blobstore.test.ts` | 7 | `BlobKvStore` coalescing, merged reads, legacy-row fallback, cursor-only slice checkpoints + v1 migration, engine-over-blobstore row counts |
| `tests/phi.test.ts` | 5 | `meanStd` (incl. 5% floor), `normalCdf`/`normInv`, `phiAccrual`, `phiThresholdMs` inverse consistency |
| `tests/stream.test.ts` | 4 | `collectStreamText` (split multi-byte, cap `RangeError`), `linesFromStream` (CRLF, partial lines) |
| `tests/workflowSlice.test.ts` | 3 | `chunkItems` boundaries, `runSliceChunks` exact-once + memoized-step replay |

### 3.2 Measured source coverage (Node V8, `dist/*.js` lines)

Command: `node --experimental-test-coverage --test dist/tests/*.test.js`.
The runner's "all files" row (95.02% line / 88.29% branch / 96.01% funcs)
includes the test files themselves, so the per-src-file rows below are the
meaningful numbers. Percentages are over compiled `dist` output.

| Source (`dist` file) | Line % | Branch % | Funcs % | Notes |
|---|---:|---:|---:|---|
| `runtime/security.js` | 100 | 100 | 100 | fully covered |
| `runtime/area.js` | 100 | 95 | 100 | |
| `runtime/workflowSlice.js` | 100 | 84.6 | 100 | |
| `runtime/stream.js` | 100 | 92.9 | 66.7 | tiny file; 1 helper path untested |
| `runtime/bindings.js` | 99.5 | 96.9 | 97.8 | |
| `compiler.js` | 99.0 | 89.4 | 100 | uncovered: a few defensive/feature branches |
| `lexer.js` | 97.0 | 92.7 | 100 | unterminated block comment/string tails |
| `runtime/engine.js` | 97.3 | 87.1 | 94.4 | uncovered: some AI-cache, budget-flush, slice-abandon edges |
| `parser.js` | 93.1 | 81.8 | 100 | uncovered: several error-message branches (token-cap, some member errors) |
| `checker.js` | 93.7 | 80.4 | 90 | uncovered: duplicate-binding path, one cycle-report line, some type-compat arms |
| `runtime/blobstore.js` | 96.6 | 80.7 | 93.3 | |
| `runtime/phi.js` | 95.7 | 79.2 | 100 | erf negative-tail lines |
| `runtime/ai.js` | 80.0 | 72.9 | 92.3 | least-covered runtime file besides CLI: several model-failure branches |
| `cli.js` | 25.2 | 33.3 | 33.3 | one subprocess round-trip test only; the `check --json` error path and most of `build` are not unit-covered (and subprocess coverage is not attributed here) |
| `runtime/do*.js` (`do`, `do-base`, `do-ai`, `do-bindings`, `do-lite`) | — | — | — | **absent from the report: never imported by unit tests.** Exercised only by workerd e2e scripts |

### 3.3 Fuzz2 input coverage

| Mode | Cases (recorded run) | What it generates |
|---|---:|---|
| Corpus mutations | 6,925 | Char + token-chunk mutations (insert/delete/duplicate/replace/truncate, unicode/NUL fragments) of **all 9** `examples/*.still`: sentinel, queue, bindings-live, bindings, calc, bulk, slice-workflow, integrations, e2e |
| Structured generators | 5,075 | From-scratch programs: random actor/budget/state/derived/`on`/`expect` (interval, suspect-after, phi, deadline+proof)/`uses`/`area` fragments with valid and corrupt values (zero/huge/duplicate/mismatched), plus targeted specials: long flat expressions (200–40,000 terms), long derived chains (to 12,000), many-actor programs (to 1,200), deep parens (to 300), derived string/bool literals |
| `parseDueText` fuzz | 6,000 | 44 hand-picked edge strings + structured amount/date templates + random byte-ish strings (lengths to ~26k, truncation boundary at 20k) + mutations thereof |
| Engine stress | 100,000 events | §5 |

Outcome coverage per example source (corpus mode):

| Source | Cases | Clean compile | Compile w/ checker errors | Clean parse/lex fail | Internal | Non-finite accepted |
|---|---:|---:|---:|---:|---:|---:|
| bindings-live.still | 787 | 160 | 0 | 627 | 0 | 0 |
| bindings.still | 798 | 192 | 5 | 601 | 0 | 0 |
| bulk.still | 743 | 352 | 0 | 391 | 0 | 0 |
| calc.still | 770 | 54 | 14 | 702 | 0 | 0 |
| e2e.still | 736 | 78 | 10 | 648 | 0 | 0 |
| integrations.still | 811 | 332 | 3 | 476 | 0 | 0 |
| queue.still | 762 | 260 | 13 | 489 | 0 | 0 |
| sentinel.still | 755 | 83 | 13 | 659 | 0 | 0 |
| slice-workflow.still | 763 | 348 | 0 | 415 | 0 | 0 |

Corpus mutations of real programs stay inside the
succeed-or-`ParseError`/`LexError` contract in all 6,925 cases — the
failures below come from the structured generator.

## 4. fuzz2 results (recorded run, seed 20261212)

Runtime 4.9 s wall for all phases (12,000 source + 6,000 `parseDueText` +
100,000-event storm); slowest single source case 193 ms. Not truncated.

```json
{
  "seed": 20261212,
  "requested": { "sourceCases": 12000, "parseDueCases": 6000, "stressEvents": 100000 },
  "iterations": 12000,
  "compiled": 2462,
  "cleanDiagnosticFailures": 9457,
  "internalErrors": 81,
  "parseDueFuzzBad": 0,
  "integrityFailures": 108,
  "stressHardViolations": 0,
  "failuresTotal": 189,
  "verdict": "FAIL",
  "savedFailureFiles": 21,
  "fuzz.totals": {
    "cases": 12000, "compiledClean": 2007, "compiledWithCheckerErrors": 347,
    "cleanParseLexFailures": 9457, "lexErrors": 2190, "parseErrors": 7267,
    "internalErrors": 81, "acceptedNonFinite": 108,
    "checkerErrors": 3794, "checkerWarnings": 426, "slowCasesOver1s": 0
  },
  "parseDue": {
    "cases": 6000, "failures": 0, "withAmount": 5033, "withDue": 3222,
    "withBoth": 2616, "withNeither": 361, "amountZero": 343,
    "amountOver1e12": 352, "dueYearBeyond9999": 77, "dueBeforeEpoch": 994
  },
  "stress.invariants": {
    "hardViolations": 0, "stateNonFiniteViolations": 0,
    "stateTypeMismatchViolations": 0, "notificationCapViolations": 0,
    "alarmNonFiniteViolations": 0, "alarmRefinedPostDrainViolations": 0,
    "budgetViolationDays": 0, "remindersAfterPaidViolations": 0,
    "alarmNaivePastObservations": 1875
  }
}
```

### 4.1 Findings — three reproducible failure classes

All 189 failures are structured-mode; corpus mode had none. Saved inputs
are in `/tmp/still-fuzz2-failures/` named by class, case index and seed.

**F1 — `compile()` throws a plain `Error` for string/bool expressions (41 cases).**
`Error: non-numeric expression (string) cannot be used here` ×23
(first idx 494, seed 3971062669), `(bool)` ×18 (first idx 207,
seed 2363951458). Minimal repros (verified independently):

```still
actor A { budget cpu 8ms; state x: Number = 1;
  derived y: Number = "hi";            // or: true
  on ping -> state.x = 1; }
```

```still
actor A { budget cpu 8ms; state x: Number = 1;
  on ping -> state.x = x + "hi"; }
```

Two distinct root causes:
- *Derived* literals: `analyze()` correctly reports an error, but
  `compile()` → `toRuntimeExpr` (`src/compiler.ts`) throws a plain
  `Error`. This also crashes the user-facing path —
  `still check` on the first repro exits 1 with a stack trace instead of
  diagnostics, because `src/cli.ts` `check` calls `compile()` for its
  cost report before gating on `hasErrors` (the `build` path does gate).
  40 of the 41 fuzz cases had ≥1 checker error.
- *Handler binops*: `state.x = x + "hi"` is **checker-clean** (0 errors;
  `exprCategory` in `src/checker.ts` computes child categories for a
  `bin` node but discards them and returns `Number`), yet `compile()`
  still throws. 1 of the 41 recorded cases (idx 5971, seed 3889628070)
  is this shape.

**F2 — `RangeError: Maximum call stack size exceeded` on checker-clean long flat expressions (40 cases).**
All 40 had 0 checker errors. First: idx 259, seed 2980200822 (saved file
≈49 KB, a 25,000-term derived sum). A stack capture confirms recursion in
`toRuntimeExpr` (`src/compiler.ts`) over the left-deep tree the parser
builds iteratively; the checker already walks expressions iteratively
(see the comment on `walkExpr` in `src/checker.ts`), and the parser caps
tokens at 200k and paren depth at 200 — but flat `+`-chains have no such
guard on the compile (and engine-eval) side. The overflow threshold is
call-stack-context dependent (10k terms overflowed inside an async
harness, succeeded from a shallower entry point in a probe), so counts
per seed may vary slightly by Node stack size; the class is stable.

**F3 — Non-finite literals silently accepted, generated config becomes `null` (108 programs, 125 values).**
`AcceptedNonFinite(1)` ×92 (first idx 178, seed 2705309809),
`(2)` ×15, `(3)` ×1. A ≥309-digit integer (or a duration whose
digits×multiplier overflows) lexes via `Number(digits)` to `Infinity`
(`src/lexer.ts`); the parser accepts it, checker positivity tests pass
(`Infinity <= 0` is false), `compile()` succeeds, and
`JSON.stringify(Infinity)` writes `null` into the generated actor
config. Verified: a 400-digit `every …s` compiles to
`"everyMs": null` and a 400-digit cpu budget to `"cpuMs": null`, with
`withinCpuBudget: true`. 22 of the 108 programs had 0 checker errors.

### 4.2 `parseDueText` fuzz — green, with measured anomalies

6,000 cases: never threw; every amount was finite and ≥ 0; every
`dueMs` was a finite integer inside the reachable `Date.UTC`
normalisation envelope. Extraction coverage: 5,033 with amount, 3,222
with due date, 361 with neither. Anomalies counted but **not** failures
under the sane-range contract:

- 352 amounts > 1e12 — faithful extraction of very long digit strings
  (finite up to ~1e308; longer inputs overflow to `Infinity` and are
  dropped by the parser's `Number.isFinite` guard).
- 77 due dates with year > 9999 — calendar rollover, e.g.
  `9999-99-99` → year 10007, `2026-13-45` → 2027‑02‑14. Month/day
  components are not range-validated before `Date.UTC`.
- 994 pre-epoch due dates — literal years 0100–0999 are ancient dates,
  and (JS `Date.UTC` quirk) textual years 0000–0099 silently map to
  1900–1999.
- Amount `0` (343 cases) is a faithful literal `0` extraction; downstream
  proof logic only closes on a non-zero outstanding match.

## 5. Stress storm results

One shared fake clock from 2026‑01‑01, 29.35 simulated days, **100,000
`handleEvent` calls + 8,546 `alarm()` calls** (storm loop 357 ms in the
recorded run). Engines: sentinel `Home` (interval), a phi
`PhiHome` (suspect phi 1 → alert phi 3, inline-generated program),
3× sentinel `Invoice` (amounts 100/200/300, due +1d/+10d/+30d),
`Calc` (derived), `Bulk` (slice 100/run), `Queue` (`queue(JOBS)`).
Mix per step: clock advance (80% 0–2 s … 0.5% 3 min–2 h jumps), then
Home ping 26%, Phi ping 16%, invoice email 14% (gibberish / wrong-amount
/ correct-after-due / alternate invoice), calc ping|tick 12%, bulk
slice payloads 8% (0–800 lines), queue 8%, unknown triggers 4%. After
each event, due alarms are drained (≤25 rounds). Alarms are never called
early against a future `nextAlarmAt` except via the drain rule.

### 5.1 Hard invariants — all hold (0 violations)

| Invariant | Measured |
|---|---|
| No NaN/Infinity or mistyped state values (checked every 5,000 events + finally, incl. derived) | 0 violations; final `Calc` state consistent (`price 20, qty 2 → total 41, grand 46`), `Queue.jobs = 8042` = its event count |
| Daily budgets respected (single wake): accepted ok/day ≤ `requestsPerDay`, logical writes/day ≤ `writesPerDay` | 0 violation-days. Tightest observed: Home 1,494 ok/day vs limit 1,500; Invoice writes 49/45/2 per day vs limit 60 |
| Notification journal ≤ cap (caps: Home/Phi/Bulk 250, Invoice 150, Calc/Queue 100) | 0 violations; Home, PhiHome and Bulk each saturate exactly at their 250 cap |
| `nextAlarmAt` finite whenever non-null | 0 violations (fractional phi thresholds included) |
| Refined alarm invariant: after `alarm()` drains due work, `nextAlarmAt` is null or ≥ now | **0 violations** over 100k steps |
| No deadline reminders after proof (`paid`) | 0; 5 reminders fired total (2+2+1), 2/3 invoices proof-closed, third due after storm end |
| Bulk slice exact-once + in-order, no supersession (storm defers new payloads while one is in flight) | 7,985 payloads, **1,154,995 items sent = processed**, 0 order violations, 7,985 completions |

Fired notifications by kind: `log` 7,985 (slice completions),
`alert` 1,044, `escalate` 1,022 (22 repeat alerts fire without an
escalate copy), `suspect` 826, `remind` 5. Main-storm rejections: 0
(Home peaked at 1,494/1,500 requests on its busiest day).

### 5.2 Dedicated probes (inside the storm run)

| Probe | Measured | Reading |
|---|---|---|
| Tight budgets, single wake | requests: 50 accepted of 500 attempts (limit 50/day), writes 50 logical. Writes: 30 accepted of 200, 30 logical writes (limit 30/day) | Hard gates exact within one wake |
| Neuron gate (AI stub, estimate 37/call, limit 100/day) | 2 AI calls, 74 neurons spent, then `neurons budget exceeded` rejections; invoice closed by matching amount | Spend-before-call hard gate holds |
| Hibernation buffer (20 wakes × 20 attempts, limits 5 req / 10 writes per day, Engine discarded per wake) | **without `flushCounters()`: 100 accepted (20× the request limit); with per-wake flush: 5 accepted** | Counters persist only every 100 bumps or on alarm flush (`bumpBudgetKind`, `src/runtime/engine.ts`); discarding an Engine loses <100 increments/kind/wake. Documented soft-bound tradeoff — naive "budgets always respected" **cannot hold** across wakes |
| CPU budget (hook advances clock 50 ms vs 8 ms budget) | `ok: true` + `cpu budget approx exceeded` log | `cpuMs` is advisory (wall-clock approximation), never a rejection |
| Division by zero (`derived z = x / y`, `state.x = 1 / y`) | `z = NaN` at 0/0, `Infinity` at 1/0, `x = Infinity` stored | "No NaN states" **cannot hold** for arbitrary programs; it held in the storm because example programs contain no division |
| Slice supersession (payload `a0..a4` chunk 2, then `b0,b1` before continuation) | processed `[a0,a1,b0,b1]`, 1 completion, `a2,a3,a4` dropped silently | A different-hash payload replaces the in-flight slice; the remainder is abandoned with no notification. Exact-once above holds only under the storm's no-supersede precondition |
| Naive alarm invariant (`nextAlarmAt ≥ last event time`) | **1,875 past-due observations before drain** (e.g. Invoice −2 d: `due-3d` reminder already past when the invoice is created; PhiHome −725 ms … −96 s after clock jumps) | Cannot hold pre-drain by design: a past `nextAlarmAt` means "fire ASAP". The enforceable form is the refined post-drain invariant (0 violations) |

Heap at end of recorded run: 46 MB (harness + 8 engines; run-dependent,
dominated by transient slice payload strings — contrast soak's 16 MB
steady figure).

## 6. The 5 highest-value missing tests (ranked)

1. **CLI/compile contract for checker-rejected string/bool expressions.**
   Tiny repros (§4.1 F1) crash `still check` with a stack trace, and the
   handler-binop shape (`state.x = x + "hi"`) reaches `compile()` with a
   *clean* checker result. One test file can pin all of it: derived
   string/bool (checker error → no stack trace, exit 1, diagnostics
   printed), handler binop literals (checker must flag or be
   type-consistent), and `compile()`'s contract on checker-rejected
   input. `cli.js` is at 25% line coverage today.
2. **Long flat expression stack safety, parse → compile → engine.**
   A derived/handler sum at 1k/10k/25k/100k terms must either compile
   and evaluate or fail with a clean diagnostic — never `RangeError`.
   The parser already caps tokens (200k) and paren depth (200) and the
   checker walks iteratively, so this is the one unguarded recursion
   (`toRuntimeExpr`, and engine `evalExpr` on the compiled form). Pin
   behavior well under the token cap.
3. **Non-finite literal rejection in every numeric position.**
   320+-digit numbers/durations as budget, state initial, derived
   literal, slice chunk, and expect durations must be a lex/parse/checker
   diagnostic, and generated config + cost report must contain only
   finite numbers (assert no `null`/`Infinity` after a JSON round-trip
   of the generated config). Today `everyMs`/`cpuMs` silently become
   `null` (§4.1 F3).
4. **Budget-counter persistence across Engine discard (hibernation).**
   The probe in §5.2 accepts 20× a 5/day limit across 20 unflushed
   wakes. A test should pin the intended semantics — either counters
   survive wake discard up to the hard limit, or an explicit bound
   (accepted ≤ limit + 99×wakes) is documented and asserted. Existing
   budget tests are all single-wake; the 30-day soak never restarts an
   Engine. Same test should cover slice/checkpoint and phi-interval
   state across discard, not just counters.
5. **Durable-Object adapter unit harness (`src/runtime/do-base.ts` and
   variants).** 362 lines with 0% unit coverage: `syncAlarm` fast paths
   (unchanged / earlier-alarm / cold-wake blob hit), fractional and
   past `nextAlarmAt` values handed to `setAlarm`, alarm-retry rearm on
   engine throw, RPC vs fetch paths, workflow-slice delegation. A fake
   ctx/storage/alarm harness (the pattern `blobstore.test.ts` already
   uses for KV) would cover this without workerd; today only the e2e
   shell scripts exercise happy paths.

Worth pinning next, after the five: slice supersession semantics
(§5.2 — latest-wins + abandon notification, or resume-to-completion);
division-by-zero policy for derived/state values (reject at compile,
clamp, or document `NaN`/`Infinity` propagation);
`parseDueText` calendar validation (month/day rollover and the
0000–0099 → 1900s mapping, §4.2).

## 7. Limitations of this pass

- Engine-level only: `MemoryStore`, not `BlobKvStore` (covered by its
  unit tests), a single shared monotonic fake clock (no backwards-clock
  cases — the engine guards phi intervals with `now > lastAt`, untested
  under regression), no concurrent instances of one actor, no real
  bindings/AI (stubs returning fixed values).
- Source fuzz calls `compile()` with default options; generated TypeScript
  is not type-checked per case (that's `cli build` + `tsc`, covered for
  examples by unit/e2e paths). Feature-variant compiles are unit-tested,
  not fuzzed.
- Structured generation is deliberately corruption-heavy: only 148/5,075
  structured cases compile checker-clean (vs 1,859/6,925 corpus), so
  compile-stage coverage comes mostly from corpus mode and the targeted
  specials.
- `RangeError` thresholds depend on the host stack size (§4.1 F2);
  seeds reproduce case-for-case on the same Node/stack, counts may
  shift elsewhere.
- Workerd e2e scripts, latency/compare benches, and deploy dry-run were
  not re-run here; `docs/PROGRESS.md` is the record for those.
