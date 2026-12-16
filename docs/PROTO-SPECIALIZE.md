# Whole-program specialization prototype: verdict

Snapshot: measurement run 2026-12-12T21:37Z (`/tmp/proto-final2.json` from the
run below), HEAD `5a95b17`, Node v22.24.0, esbuild 0.28.2. The working tree
had uncommitted concurrent edits to `src/runtime/engine.ts` (+3 lines) and
`src/runtime/do-base.ts` (+55 lines) during prototyping; the script ran
`npm run build` first, so all numbers are one consistent built snapshot
(do-base contributes 8,323 min B in the current bundles below). Re-run to
refresh — do not quote these numbers against a different tree without
re-measuring.

```bash
node scripts/proto-specialize.mjs                  # prints one JSON report; builds into /tmp/proto-specialize
node scripts/proto-specialize.mjs --out DIR --no-build
```

## TL;DR verdict

**Partial evaluation against the program config is real but mostly already
captured at module granularity; full per-actor specialization is not worth
its complexity as the next step.**

- A hand-specialized interval-only actor (the dominant Still shape) measures
  **−75% bundle bytes** (32,008 → 7,879 min B for e2e), **−0.46 ms module
  parse** (0.64 → 0.18 ms), **−96% local warm CPU** (1.11 → 0.045 µs/event in
  Node), and **−5.4 µs cold construct+init+first-event** (5.9 → 0.5 µs) —
  *when every actor in the program qualifies*. On the mixed sentinel program
  (interval Home + deadline/parse-due Invoice) the same trick saves almost
  nothing, because the general engine is retained for Invoice. The win is
  **all-or-nothing per Worker**, not per actor.
- The absolute cold-start saving that matters most for bragging rights is
  **0.46 ms against a 1 s startup budget** — and that is before V8 lazy
  preparsing and Cloudflare's code-cache/snapshot amortization, both of
  which already discount dead code at load. Parse time alone never justifies
  this work.
- The warm CPU saving (~1 µs/event) is three orders of magnitude below the
  ms-scale platform hop (worker → RPC → storage) it would sit inside, and
  the storage-op count is **identical** (1,000 puts / 1,000 pings both ways):
  `BlobKvStore` already achieves the 1-row-per-event diet that
  specialization would be credited with.
- What *is* worth doing, in order: (1) cache the blobstore prune cutoff
  (found via profiling, independent of specialization), (2) **module-gated
  engine variants** selected by whole-program predicates — measured dead
  code is **5,505 B (15.1%) in sentinel-full and 7,370 B (23.0%) in
  e2e-shaped bundles**, recoverable without any per-actor codegen, and
  (3) only if ultra-small bundles become a product goal, a *shared*
  interval-core class (one slim core per shape, constants per subclass),
  behind a flag, with a legacy-blob migration path. A full template matrix
  (deadline, derived, slice, parse-due+AI, run) is **not** recommended.

## Method (scripts/proto-specialize.mjs)

The script builds three current-generated apps with the real CLI and bundles
them like `scripts/bundle-audit.mjs` (esbuild `--bundle --format=esm
--platform=neutral --external:cloudflare:workers`, `--metafile`, minified +
unminified), then builds two hand-specialized bundles written in the script:

| Variant | Program | Parity scope (honest) |
|---|---|---|
| current:sentinel | `examples/sentinel.still` (Home interval+area; Invoice deadline+parse-due) | full program |
| current:e2e | `examples/e2e.still` (Home interval+area only) | full program |
| current:sentinelHome | synthesised sentinel-Home-only source (Home verbatim) | full program (1 actor) |
| specialized:e2e | hand-written interval-only Home + HomeAreaWatch + worker shell | **full-program parity for e2e.still** |
| specialized:sentinelHome | same template, sentinel-Home constants + finite budgets | **component parity for Home only**; Invoice omitted by design |
| specialized:sentinel-full | — | **not built** (mixed shapes; see §5) |

The specialized worker shell reuses the generated app's `runtime/security.js`
+ `runtime/stream.js` copies (510 + 294 min B in both arms) so the delta
isolates actor/engine/adapter specialization, not auth/streaming helpers.
The specialized actor folds constants (`AFTER_MS`, escalate targets,
precomputed area throttle), folds trigger dispatch to one comparison, keeps
state+meta+counters in one persisted object, retains the engine's
alarm-sync quantization, emits budget code only for finite budgets, and
drops `SerialChain` (valid only because this shape has no async hooks).

Measurements per variant: minified/unminified bytes + gzip-9, metafile
per-module `bytesInOutput`, `vm.SourceTextModule` parse/prepare ms (median
of 41 interleaved rounds), and a Node logic-path simulation with counting
stores — general = dist `Engine` over dist `BlobKvStore` over a counting KV
(the production DO composition minus RPC/alarm platform calls),
specialized = a hand mirror of the specialized bundle source in the script.
Parity checks (state, next alarm, alarm notifications, budget rejection for
the finite shape) run first and abort the script on divergence; all passed.

Dead-code quantification per current bundle: exact module bytes from the
metafile, plus subsystem segments measured as contiguous byte ranges in the
unminified dist files scaled by the module minify ratio (estimates,
±~20%, disjoint segments; discontinuous branches are marker-only), gated by
predicates computed from the parsed program configs (`toActorConfig`).

Two bench bugs were found and fixed during prototyping and are worth naming
because they change conclusions: (a) a 997 ms fake-clock step exhausted
sentinel-Home's 1,500/day request budget during warmup, so early rounds
measured the fast *rejection* path (finite-budget general path looked 12×
*faster* than unlimited); the script now steps the clock by each shape's
real `everyMs` and throws if a measured ping is rejected. (b) Cold timings
were initially recorded in ms mislabeled as µs.

## Measured results

### Bundle size and parse time

| Variant | Min B | Gzip-9 B | Unmin B | Parse ms (min bundle, median) | Parse ms (unmin, median) |
|---|---:|---:|---:|---:|---:|
| current:sentinel | 36,562 | 12,320 | 63,142 | 0.726 | 0.900 |
| current:e2e | 32,008 | 10,763 | 54,761 | 0.640 | 0.785 |
| **specialized:e2e** | **7,879** | **2,816** | **12,972** | **0.182** | **0.206** |
| Δ e2e | **−24,129 (−75.4%)** | −7,947 | −41,789 | **−0.458** | −0.578 |
| current:sentinelHome | 32,023 | 10,775 | 54,785 | 0.640 | 0.780 |
| **specialized:sentinelHome** | **8,329** | **2,976** | **13,638** | **0.184** | **0.211** |
| Δ sentinelHome | **−23,694 (−74.0%)** | −7,799 | −41,147 | **−0.456** | −0.569 |

Specialized bundles decompose as one `src/index.js` input (7,024 B e2e /
7,474 B sentinelHome — the +450 B is the finite-budget block) plus the
parity-kept security (510 B) and stream (294 B) modules. Current e2e
decomposes as engine 16,412 + do-base 8,323 + blobstore 2,172 + worker
2,008 + phi 1,533 + actors 456 + security 510 + stream 294 + area 248.
Bundle size is a real, large relative win; parse time is a large relative
win and a **negligible absolute** one (see §4).

### Warm / cold CPU and store ops (Node simulation, logic path only)

| Shape | General warm µs/event (median) | Specialized warm µs/event | General cold µs (construct+init+1st ping, median) | Specialized cold µs | Store ops per 1,000 pings (both paths) |
|---|---:|---:|---:|---:|---|
| e2e Home (unlimited budgets) | 1.107 | 0.045 | 5.9 | 0.5 | 1,000 puts, 0 gets/lists/deletes |
| sentinelHome (finite budgets) | 1.282 | 0.049 | 7.7 | 0.7 | identical |

Warm = fresh instance, 15,000-event discarded JIT warmup, then 7 rounds ×
3,000 events alternating order. Cold = snapshot-restored warmed store,
101 iterations. Three caveats keep this honest:

1. **Ops parity is the headline negative result.** Both paths do exactly
   one put per ping and zero steady-state reads. Specialization buys no
   row-diet improvement over `BlobKvStore` — the general path already
   coalesces state+meta into one `blob:main` row per event.
2. **The warm ratio (~25×) is a Node steady-state artifact.** After 15k
   events V8 has tiered the tiny specialized function to TurboFan; a DO
   wake in workerd executes 1–few events per wake in Ignition/Sparkplug
   before hibernation, so the in-production ratio will be far smaller.
   The *absolute* saving (~1 µs) is what transfers, and it is noise next
   to the ms-scale RPC/storage hop (the repo's own local workerd ping
   median is ~6.2 ms, `docs/DESIGN.md`).
3. Part of the general path's 1.1 µs is not engine dispatch at all: an
   ad-hoc `--cpu-prof` of the sim showed `BlobKvStore.pruneOldBudgetKeys`
   as the top self-time function — it allocates `new Date(...).toISOString()`
   on **every flush** (`src/runtime/blobstore.ts:66`), including for
   programs whose blob contains no budget keys at all. That is a general
   engine buglet worth fixing without any specialization (W3 below); the
   script's JSON does not quantify it separately.

### Dead / unreachable code retained in current bundles

Totals are floors: disjoint segment *estimates* (±~20%) plus exact module
bytes; the coalescing branches and other discontinuous sites are
marker-only and excluded.

**sentinel-full — 5,505 B dead of 36,562 (15.1%)** (deadline + parse-due
reachable via Invoice; phi/slice/derived not):

| Subsystem | Bytes (min) | Basis |
|---|---:|---|
| `runtime/phi.js` module | 1,537 exact | no expectation declares `phi` |
| engine slice cluster | ~1,932 est | no `slice` action anywhere |
| engine derived evaluator | ~943 est | no `derived`, no `setExpr` |
| do-base workflow-slice delegation | ~704 est | no `slice … via workflow`; also a per-event handler `find` (`src/runtime/do-base.ts:222`) |
| engine `aiParse`/`aicache:` branch | ~278 est | **dead in every generated app**: adapter never passes `aiParse` to `Engine` (`src/runtime/do-base.ts:49` passes only `onNotify`/`customAction`); `aicache:` ×2 in bundle |
| engine `hashPayload` | ~111 est | all callers dead (slice/coalesce/aiParse) |
| coalescing branches | marker-only | dead in every generated app (adapter never passes `coalesceWindowMs`); `coalesceCache` ×6 in min bundle |

**e2e and sentinelHome shapes — 7,370 B dead of ~32,000 (23.0%)** (interval
only; additionally): parse-due text ~741 est + apply-parse-due cluster ~781
est (no parse-due action), deadline branches in `alarm()`/
`recomputeNextAlarm()` ~625 est (no deadline expectations). Markers in the
minified e2e bundle confirm retention: `slice ` ×2, `complete (` ×2,
`aicache:` ×1, phi constant `02425` ×1, `deadline reminder` ×1,
`suspect silence` ×1.

**Already eliminated (negative results — the current codegen is not naive):**
AI module absent in e2e/sentinelHome and bindings absent in all three
default bundles (feature inference, `src/compiler.ts:281-284` — sentinel
*pays* AI correctly because Invoice has parse-due); worker `email()`/
`queue()`/workflow routes correctly gated for these shapes;
`WriteBatcher`/`Slicer`/`MemoryStore`/`linesFromStream` absent from
unminified bundles (tree-shaken library-only exports); `blobstore` (2,172 B)
is **used, not dead** — it is replaced by specialization, not recovered by
gating.

Note the asymmetry: module-gating (W1) recovers only the dead-code rows
above (~5.5–7.4 KB). The remaining ~24 KB delta to the specialized bundle
is the *live* general machinery — engine dispatch/indexes/caches, do-base
adapter (`SerialChain`, trace, webhook dispatch, `fetch` endpoints),
blobstore merge logic — that a specialized template deletes because it
hard-codes this shape's semantics. Gating ≠ specializing; they are
different risk classes (§6).

## Research synthesis

**Partial evaluation / GraalVM-Truffle.** Truffle partially evaluates the
interpreter with respect to a stable guest program (first Futamura
projection): stable AST structure becomes compile-time constants, dispatch
branches fold, and the residual program is what the JIT compiles
([graalvm.org](https://www.graalvm.org/latest/graalvm-as-a-platform/language-implementation-framework/PartialEvaluation/),
[Seaton et al., PLDI'17](https://chrisseaton.com/truffleruby/pldi17-truffle/pldi17-truffle.pdf)).
Still's analogue is exact: the engine is the interpreter, the generated
`ActorConfig` is the static guest program, and a specialized actor class is
the residual program. Two lessons transfer. First, PE only pays when the
interpreter is written to expose stable structure (Truffle needs
`@TruffleBoundary` discipline); Still's config-driven `switch` over action
types and `Map` dispatch are precisely the indirections PE would fold —
which is why the hand-specialized version is so much smaller. Second, PE
is compile-time expensive and an active research problem (2026 work on
precompiled PE templates reports up to 36% lower PE time and 17% lower
warmup in GraalWasm,
[computer.org](https://www.computer.org/csdl/proceedings-article/cgo/2026/11395215/2elbWnkYp8I);
the `weval` whole-program PE transform likewise targets AOT specialization
of interpreters,
[dl.acm.org](https://dl.acm.org/doi/10.1145/3729259),
[bernsteinbear.com](https://bernsteinbear.com/blog/weval)). Still's
advantage over Truffle/Julia: specialization would happen once at
`still build` time on a developer machine, never on the cold path.

**Julia specialization.** Julia compiles a specialized method per concrete
argument-type tuple, and this is "crucial to performance" — but each
specialization costs inference/codegen time, overspecialization actively
hurts, and the project ships tooling (`@nospecialize`, profile-guided
despecialization) to *undo* specializations whose compile cost exceeds
their runtime win ([docs.julialang.org](https://docs.julialang.org/en/v1/manual/methods/index.html),
[SnoopCompile guide](https://juliadebug.github.io/SnoopCompile.jl/stable/tutorials/pgdsgui)).
Transfer: Still's specialization axes are program *features*, so the
template count is the feature-matrix size, and the Julia lesson applies
verbatim — specialize the few hot shapes, keep a general fallback, and
measure per-template. Our measurements say the interval shape is the one
hot specialization; everything else is a `@nospecialize` candidate.

**MLton whole-program compilation.** MLton compiles the whole program at
once — defunctorization, monomorphization, defunctionalization,
representation selection — and gets aggressive dead-code elimination and
small executables as a direct consequence
([mlton.org](http://mlton.org/WholeProgramOptimization),
[mlton.org/Features](http://mlton.org/Features)). Still is naturally
MLton-shaped: a closed action vocabulary, no `eval`, named hooks — a
closed world the compiler fully knows. MLton also demonstrates the cost
side: module placement becomes irrelevant because code is duplicated per
use site. That duplication-vs-sharing tradeoff is Still's crossover
question (§5): one shared engine + N configs vs N copies of a template.

**Hermes AOT.** Hermes moves parse/compile to build time, ships bytecode,
and enables whole-program optimizations (function deduplication, string
packing); startup becomes memory-mapping plus interpretation
([engineering.fb.com](https://engineering.fb.com/2019/07/12/android/hermes),
[github.com/facebook/Hermes](https://github.com/facebook/Hermes)).
Transfer with a twist: workerd only accepts JS source, so Still cannot
ship bytecode — source-level specialization is the available analogue of
Hermes's AOT, and its measured startup effect here is the parse delta
(0.46 ms), not Hermes-scale (its win exists because mobile bundles are
MB-scale and devices slow). At Still's current 32 KB scale the Hermes
argument does not bind.

**V8 lazy compilation.** V8 preparses inner function bodies (syntax check
+ variable allocation, no AST/bytecode) and fully parses on first call;
top-level code is compiled eagerly/backgrounded
([v8.dev/blog/preparser](https://v8.dev/blog/preparser),
[v8.dev/blog/background-compilation](https://v8.dev/blog/background-compilation),
[v8.dev/blog/explicit-compile-hints](https://v8.dev/blog/explicit-compile-hints)).
Consequences for this decision: (1) retained-but-dead engine subsystems at
Still's scale cost a preparser scan proportional to bytes, not a full
compile — consistent with the measured sub-ms parse delta; (2) hot-path
optimizing tiers (Maglev/TurboFan) need sustained call counts that DO
wakes rarely provide, so Node steady-state warm ratios overstate workerd
effects; (3) V8's hidden-class/inline-cache machinery already makes the
general engine's monomorphic config paths cheaper than a naive reading
suggests — which is part of why general warm is "only" 1.1 µs.

**Cloudflare workerd startup.** Official limits: a Worker must parse and
execute its global scope within **1 s** (error 10021); uncompressed bundle
limit is 64 MiB; "larger bundles can impact startup time"
([developers.cloudflare.com/workers/platform/limits](https://developers.cloudflare.com/workers/platform/limits)).
Isolates start ~100× faster than a Node process
([developers.cloudflare.com/workers/reference/how-workers-works](https://developers.cloudflare.com/workers/reference/how-workers-works/)).
`wrangler check startup` profiles startup *locally* and explicitly warns
the numbers do not predict production
([developers.cloudflare.com/changelog](https://developers.cloudflare.com/changelog/post/2026-07-31-wrangler-startup-profile-summary),
[wrangler command docs](https://developers.cloudflare.com/workers/wrangler/commands/workers/)).
Public workerd source additionally shows two amortization mechanisms that
shrink any parse-time win further: a V8 code-cache store where consuming a
cache replaces compilation with deserialization (the embedder experiment
in the PR reports a Hono bundle's first response at 8.5 ms cached after
top-level vs 11.1 ms uncached; blob/source ≈ 0.39)
([github.com/cloudflare/workerd#7664](https://github.com/cloudflare/workerd/pull/7664)),
and gated startup snapshots that evaluate top-level code once in a zygote
isolate and skip evaluation entirely
([cloudflare/workerd startup-snapshot.md](https://github.com/cloudflare/workerd/blob/main/docs/startup-snapshot.md)).
Neither is something Still controls or should design around, but both
mean "parse 0.46 ms faster in Node" is an upper bound on cold-start user
benefit, not an estimate. At 32 KB → 8 KB, Still is at 0.05% → 0.012% of
the size limit either way.

## Generated-code shape a specialized backend would emit

Excerpt from the measured specialized e2e source (`src/index.js` in the
script's output dir; sentinelHome differs only in constants plus the
finite-budget block, +450 min B). Note what is *absent*: no config object,
no handler/expectation loops, no action `switch`, no index maps, no
`BlobKvStore`, no `SerialChain`, no budget code (unlimited e2e), alarm
quantization retained inline:

```js
const EVENT = "ping";
const AFTER_MS = 2000;
const TIMEOUT_MS = 2000;
const QUORUM = 3;
const ESCALATE = ["owner"];
const CPU_MS = 8;
const THROTTLE_MS = 500; // compiler-folded: min(60000, max(250, timeoutMs/4))

export class Home extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.kv = ctx.storage.kv;
    this.env = env;
    let m = this.kv.get("main");
    if (!m || typeof m !== "object") {
      m = { v: 1, lastSeen: 0, createdAt: Date.now(), lastAt: 0, alerted: false,
            alertCount: 0, lastFiredAt: 0, suspectFired: false, notifSeq: 0,
            notifications: [], alarmNext: 0 };
      this.kv.put("main", m);
    }
    if (!m.lastAt) m.lastAt = m.createdAt;
    this.main = m;
    this._dirty = false;
    this._synced = typeof m.alarmNext === "number" && m.alarmNext ? m.alarmNext : undefined;
    void this._syncAlarm();
  }
  _nextAlarm() {
    const m = this.main;
    return m.alerted
      ? (m.lastFiredAt ? m.lastFiredAt + AFTER_MS : null)
      : (m.lastAt ?? m.createdAt) + AFTER_MS;
  }
  async _syncAlarm() {
    const next = this._nextAlarm();
    if (this._synced === next) return;
    if (next !== null && typeof this._synced === "number" && this._synced <= next) return; // quantization
    try {
      if (next === null) await this.ctx.storage.deleteAlarm(); else await this.ctx.storage.setAlarm(next);
      this._synced = next;
      this.main.alarmNext = next;
    } catch { this._synced = undefined; }
  }
  _persist() { if (this._dirty) { this.kv.put("main", this.main); this._dirty = false; } }
  // … _notify (journal array in the same object + webhook), alarm() …
  async handleStillEvent(trigger, payloadText) {
    const t0 = Date.now();
    const now = t0;
    const m = this.main;
    const before = m.notifications.length;
    // (finite-budget shape only: _dayRoll(now) with cached day index,
    //  req/writes checks — omitted entirely when budgets are unlimited)
    if (trigger === EVENT) {
      m.lastSeen = now; m.lastAt = now; m.alerted = false; m.alertCount = 0; m.suspectFired = false; this._dirty = true;
    }
    if (now - t0 > CPU_MS) this._notify({ ts: now, kind: "log", message: "cpu budget approx exceeded: ~" + (now - t0) + "ms > " + CPU_MS + "ms budget" });
    this._persist();
    void this._syncAlarm();
    return { ok: true, notifications: m.notifications.slice(before) };
  }
  // alarm(): single-expectation firing inline (alert + escalate copies,
  // repeat-alert after AFTER_MS), then _persist + _syncAlarm.
}
```

The worker shell (in the same file) keeps the generated worker's fast
pathname scan, auth gate, `/area/home/*` route, RPC event path and
throttled area ping — with the routes-cache `WeakMap` and generic area
tables folded to the single actor.

## Why the win is all-or-nothing (mixed programs and scaling)

A Still bundle pays the shared infrastructure **once per Worker**, not per
actor: engine (16,412 B) + do-base (8,323 B) + blobstore (2,172 B) ≈ 26.9 KB
of sentinel's 36.6 KB is shared fixed cost. Specializing Home in
sentinel-full while Invoice still needs the general engine (deadline
expectations, parse-due, AI fallback at 3,059 B, email route) removes
essentially nothing — the fixed cost stays, and the program gains a second
implementation of notification/alarm semantics to keep in parity. This is
the single strongest structural argument against incremental per-actor
specialization in the current compiler: **the value only materializes when
every actor in the program qualifies for a template** (or every shape has
one). e2e qualifies trivially (one actor); sentinel does not.

Scaling in the other direction: as actor count grows, per-actor config
cost grows ~456 B min (e2e `actors.ts` incl. class shell) while a
per-actor duplicated template would cost its class body per actor. The
escape from that tradeoff is a *shared slim core per shape* (one
interval-core class, per-actor constants as subclass statics) — which is
honestly a smaller general engine, not per-program codegen. At that point
the design question becomes "how slim can the open core be", which is the
module-gating path (W1) taken further, with far better test economics than
N emitted specializations. (Exact crossover arithmetic needs a multi-actor
interval-only program measurement; not built here — flagged as future
measurement, not assumed.)

## Verdict per specialization

| # | Specialization | Expected metric (evidence) | Risk | Verdict |
|---|---|---|---|---|
| W1 | **Module-gated engine variants**: compiler selects engine subsets by whole-program predicates (phi/slice/derived/parse-due/deadline), keeping one `Engine` API and persistence format (mirror the existing `do-*` variant pattern) | **−5.5 KB sentinel (−15%), −7.4 KB e2e-shaped (−23%) min** (measured dead-code table); warm ~unchanged except W2 items | LOW–MED: variant matrix must stay exact; keep full `Engine` for library/tests | **WORTH IT — do first** |
| W2 | **Delete dead generated-app plumbing**: `aiParse`/`aicache` branch, coalescing branches, do-base via-workflow delegation when predicates are false | ~278 + 704 B est in sentinel (+ coalescing unmeasured); removes per-event handler `find` (`do-base.ts:222`) and coalesce check (`engine.ts:683`) | LOW: adapter-construction facts, predicates already computed in compiler | **WORTH IT — fold into W1** |
| W3 | **Cache blobstore prune cutoff** by day index (or skip prune when no `budget:` keys) — not specialization, found via this prototype's profiling | Part of the 1.1 µs general warm/event (ad-hoc profile: prune was top self-time fn; not quantified in script JSON) | LOW: one-function change in `blobstore.ts:66`, same semantics | **WORTH IT — independent quick win** |
| W4 | **Interval-only template** for programs where *all* actors qualify (shared slim core per shape preferred over per-actor copies) | Measured: −24.1 KB (−75%) bundle, −0.46 ms parse, ~1 µs/event local CPU, −5.4 µs cold construct (Node sims; workerd effect smaller) | HIGH: storage migration (`blob:main` → single object; dual-read needed), journal representation change, budget-persistence semantics change (buffered-every-100 → every-event), `SerialChain` removal valid only with zero async hooks, parity surface (unknown triggers, `/state`, webhook) | **ONLY if ultra-small bundles become a goal; flag-gated, after W1** |
| N1 | Deadline / parse-due+AI / slice / run templates (full matrix) | Deadline branch is ~625 B est and alarm-path-only; parse-due logic is correctness-critical (Invoice proof) | HIGH: each template replicates journal/webhook/budget/drain semantics; matrix × shapes test burden | **NOT WORTH IT** (W1 captures the bytes more cheaply) |
| N2 | Specialization motivated by cold-start parse time | Measured saving 0.46 ms absolute; 0.05% of the 1 s startup budget; V8 lazy prep + CF code-cache/snapshot discount it further | — | **NOT WORTH IT as a motivation** |
| N3 | Specialization motivated by warm CPU / row diet | ~1 µs/event vs ms platform hop; ops **identical** (1 put/ping) — no row-diet win over `BlobKvStore` | — | **NOT WORTH IT as a motivation** |
| N4 | Compile derived expressions to inline JS (calc shape) | Derived reads occur on `/state`/`setExpr`, not the ping hot path; segment (943 B) already recovered by W1 when absent | MED: cycle detection + invalidation closure replication | **NOT WORTH IT now** |
| N5 | Per-actor template duplication for many-actor programs | Sharing favors general engine as N grows (MLton/Julia duplication lesson) | MED–HIGH | **NOT WORTH IT** (shared core per shape instead, per W4) |

## Recommended path (incremental, re-measure at each step)

1. **W3 prune cutoff caching** — one function, re-run the warm sim to
   quantify (expect general warm to drop measurably; this script's warm
   bench is the oracle).
2. **W1+W2 engine/adapter gating** — target the measured 5.5 KB (sentinel)
   / 7.4 KB (e2e-shape) dead-code recovery. Keep the full `Engine` for
   direct-library users and tests; gate only the generated-app variant.
   Re-run `scripts/bundle-audit.mjs` + this script.
3. **Interval-core (W4) only behind a flag**, as a shared slim class with
   per-actor constants, *after* W1: dual-read migration from `blob:main`,
   parity tests extending this script's `parityCheck` to unknown triggers,
   `/state`/`/notifications` shapes, webhook capture, and hibernation
   reload. Gate adoption on a **workerd** measurement
   (`wrangler check startup` / `scripts/cold-stages.sh`), not the Node sim.
4. Deadline template only if a deadline-only program shape becomes
   dominant in real usage — measure its bundle share first (here it is
   ~625 B est + parse-due machinery that W1 already gates).

## Caveats and negative results (summary)

- The −75% bundle figure applies to programs where **every** actor is a
  simple interval watch. Sentinel-full — the reference program — does not
  qualify; quoting −75% for it would be a category error.
- Parse saving is proportionally large, absolutely trivial (0.46 ms), and
  an upper bound (Node ≠ workerd; lazy prep; CF amortization mechanisms).
- Warm CPU ratios (~25×) are steady-state TurboFan Node numbers; DO wakes
  are short-lived. Absolute saving ~1 µs/event cannot move request latency.
- Store-op parity: specialization does **not** improve the 1-row/event
  diet; `BlobKvStore` already achieves it. (Verified by counting stores.)
- Dead-code segment bytes are estimates (±~20%, uniform minify-ratio
  assumption); coalescing/phi-call-site/sliceList discontinuous code is
  excluded from totals, making totals floors modulo estimate error.
- Parity was verified for ping handling, next-alarm computation, alarm
  notifications, and finite-budget rejection — not for webhook delivery,
  `/state` derived fields, area-oracle edge cases, or hibernation reload
  of the specialized format (no migration path was prototyped).
- One real general-path inefficiency surfaced incidentally: per-flush
  `Date`/`toISOString()` in `pruneOldBudgetKeys` (W3).

## References

Partial evaluation / specialization:
- GraalVM Truffle partial evaluation — https://www.graalvm.org/latest/graalvm-as-a-platform/language-implementation-framework/PartialEvaluation/
- Seaton, Mitchell, Würthinger, "Practical Partial Evaluation for High-Performance Dynamic Language Runtimes", PLDI'17 — https://chrisseaton.com/truffleruby/pldi17-truffle/pldi17-truffle.pdf
- "Partial Evaluation, Whole-Program Compilation" (weval), PACMPL 2025 — https://dl.acm.org/doi/10.1145/3729259
- Bernstein, "Compilers for free with weval" — https://bernsteinbear.com/blog/weval
- Partial-evaluation templates (CGO 2026) — https://www.computer.org/csdl/proceedings-article/cgo/2026/11395215/2elbWnkYp8I
- Julia manual, method specializations — https://docs.julialang.org/en/v1/manual/methods/index.html
- SnoopCompile, profile-guided despecialization — https://juliadebug.github.io/SnoopCompile.jl/stable/tutorials/pgdsgui
- MLton, Whole-Program Optimization — http://mlton.org/WholeProgramOptimization
- MLton, Features (small executables via WPO dead-code elimination) — http://mlton.org/Features
- Hermes engine announcement (AOT bytecode, whole-program opts) — https://engineering.fb.com/2019/07/12/android/hermes
- Hermes repository (AOT-first design) — https://github.com/facebook/Hermes

V8:
- "Blazingly fast parsing: lazy parsing" — https://v8.dev/blog/preparser
- "Background compilation" — https://v8.dev/blog/background-compilation
- "Explicit compile hints" — https://v8.dev/blog/explicit-compile-hints

Cloudflare workerd / Workers:
- Workers limits (1 s startup, 64 MiB size) — https://developers.cloudflare.com/workers/platform/limits
- How Workers works (isolates) — https://developers.cloudflare.com/workers/reference/how-workers-works/
- Inspect Worker startup performance with Wrangler — https://developers.cloudflare.com/changelog/post/2026-07-31-wrangler-startup-profile-summary
- Wrangler `check startup` command reference — https://developers.cloudflare.com/workers/wrangler/commands/workers/
- workerd code-cache PR (#7664) — https://github.com/cloudflare/workerd/pull/7664
- workerd startup snapshots — https://github.com/cloudflare/workerd/blob/main/docs/startup-snapshot.md
