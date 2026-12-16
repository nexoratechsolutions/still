# Prototype: incremental computation for Still `derived` — push, pull, or hybrid?

Date: 2026-12-12 · Prototype: [`scripts/proto-incremental.mjs`](../scripts/proto-incremental.mjs)
(`npm run build && node scripts/proto-incremental.mjs`, prints JSON only, exits non-zero on any
correctness failure) · Status: **measured verdict below; no `src/` changes made or proposed as
already-decided** — this document recommends two pull-side upgrades and rejects the persisted
push graph at current Still scale, with an explicit measurable criterion for revisiting.

## TL;DR verdict

**Automatic push propagation with a dependency graph persisted in actor storage is not a
genuinely differentiating capability for Still today.** At the scale and shape of Still's
`derived` (≤100 cheap arithmetic nodes, static dependencies, read mostly via `GET /state`,
written constantly by events nobody reads derived from), a hand-written optimized JS
memoization — precompiled evaluation + O(1) revision-stamp invalidation + lazy pull with
early-cutoff checks — captures essentially all of the measured advantage. Push proper
*loses* on recompute counts whenever the read set is a proper subset of the graph
(+53% recomputes in two of six workloads), and persisting values across hibernation saves
~0.6µs per 100 nodes over recompiling them with closures — noise against a multi-ms
Durable Object wake/RPC.

What *is* worth building (both are pull-side, neither needs push or persistence):

1. **Replace per-write transitive cache deletion with revision stamps**
   (`setState` currently deletes every transitive dependent on every write,
   `src/runtime/engine.ts:642-645`). A per-field `changedAt` + per-node
   `verifiedAt/changedAt` pair (the Salsa/signals scheme) makes writes O(1) and enables
   early-cutoff checks. Measured here: write-only cost 0.609µs → 0.016µs (37×, includes a
   `MemoryStore.set` in the baseline figure; see fairness caveats).
2. **Compile derived expressions to closures/flat arrays instead of interpreting the AST**
   (`evalExpr` allocates a `Map` per node evaluation, engine.ts:555-590). Measured here:
   ~0.33µs/node (AST) vs ~0.04µs/node (closure) per recompute, ~8×. This compilation gap —
   not propagation policy — accounts for most of push/hybrid's headline speedup over the
   shipping engine, and optimized hand-written JS gets it for free.

**Measurable adoption criterion for the persisted push graph** (all four, on representative
Still programs measured in workerd, not just Node): (i) compiled-lazy pull profile shows
derived recomputation ≥25% of median event+read CPU or ≥500µs per event–read cycle at
N=100 nodes; (ii) push+persisted reduces total write-event + read CPU ≥2× vs *compiled-lazy*
(not vs the current AST baseline) across burst/interleaved/read-mostly patterns, without
higher recompute counts on read-subset patterns; (iii) persistence adds ≤1 storage row per
event (piggybacked on the existing blob row) and cold-wake saving ≥100µs per 100 nodes
(i.e. ≥1µs/node compiled — expensive hooks/loops, not arithmetic); (iv) a real consumer
needs push semantics (derived-driven expectations/effects firing without a read) or a
read-latency SLO requires precomputed values. Until then: build (1) and (2), skip push
and persistence. Revisit triggers are listed in §6.

---

## 1. Question and method

Current Still derived semantics (SPEC §State and derived; `docs/RESEARCH.md` §7):
memoized per wake, transitively invalidated on any depended-field write, recomputed on
read by recursive AST evaluation. The question: would *automatic incremental computation* —
push, pull, or hybrid propagation over a dependency graph, possibly persisted in Durable
Object storage so values survive hibernation — differentiate Still from optimized
hand-written JS memoization enough to justify building it into the compiler/runtime?

### Prototype design (`scripts/proto-incremental.mjs`)

One shared graph, three implementations, all correctness-checked against an independent
reference evaluator and against each other (23 checks, all passing):

- **Graph:** 100 derived nodes `d0..d99`, fields `a`, `b`, 172 dependency edges, in four
  segments: SegA `d0..d24` (a), SegS `d25..d49` (shield branch, see below), SegB
  `d50..d74` (b head, a at `d51`), SegTop `d75..d99` (SegB). Sinks: `d24`, `d49`, `d74`,
  `d99`. Read sets: readAll = 100 nodes, readTop (`d99`) demands SegB+SegTop = 50 nodes,
  readShield (`d49`) demands SegA+SegS = 26 nodes.
- **(a) baseline:** the shipping `Engine` from `dist/` unmodified — lazy pull,
  `getDerived`/`evalExpr` AST interpretation, per-write transitive `derivedCache.delete`
  in `setState`. Writes via `setField`, reads via `getDerived`/`getState`.
- **(b) push:** eager propagation. Writes accumulate into a batch; `flush()` once per
  batch scans precomputed topological order and recomputes a node iff a *direct*
  dependency changed value (early cutoff: unchanged recomputation does not propagate).
  Evaluation is precompiled closures over a flat values array.
- **(c) hybrid:** Salsa-style revision control + lazy pull + hot-node promotion.
  Write = O(1) (bump global revision, stamp field `changedAt`; no traversal, no
  deletion). Read = `ensure()`: fast-path if `verifiedAt == rev`; else recursively
  ensure sources, recompute only if some source's `changedAt > verifiedAt`, and stop
  propagating if the recomputed value is unchanged (early cutoff). A node explicitly
  read ≥8 times is promoted (with its derived ancestors) to "hot" and flushed eagerly
  at batch end; non-hot nodes stay pull-only. Promotion is monotonic in the prototype
  (no demotion — a stated limitation, §5).

Fairness caveats, stated once and applied throughout:

- **Compilation is conflated with policy in (a)→(b)/(c).** Push/hybrid use closures;
  baseline interprets ASTs. The decomposition reference is hybrid's *first-cycle,
  pre-promotion pull* counts/timings over the same compiled graph, plus the cold-wake
  section (§4.3) which prices AST-vs-closure recomputation directly. Any claim of the
  form "push beats baseline by Nx" must be read as "compiled evaluation + policy beats
  AST baseline by Nx".
- **Persistence is not in the workload timings.** Push/hybrid are in-memory per wake,
  like the current derived cache. Persisted values are priced separately (§4.3–4.4).
- Timings are local Node v22.24.0 (linux/x64), `MemoryStore`, fake store writes are
  `Map.set`s — not SQLite rows. Ratios and counts are the point; absolute µs/op will
  differ on workerd. Median of 5 runs, instance order rotated across runs, 10 warmup
  cycles (which promote hybrid) before timing, fresh instance per timed run.
  Three full script runs agreed within ~5%.
- readAll asymmetry mirrors real APIs: baseline `getState()` builds a 100-key object;
  push returns an array slice; hybrid builds an array via per-node reads.
- The shield segment `d25 = (a-a)*d24 + 5` (always 5) is a **synthetic upper bound** for
  early cutoff. Still's expression language has only `+ - * /` — no trunc/clamp/min/max/
  conditional — so a natural value-preserving shield (Salsa's whitespace-invisible AST)
  is barely expressible today. Shield savings below are labelled synthetic wherever used.

### Workloads

| Workload | Pattern per cycle | Writes | Reads |
|---|---|---:|---:|
| `burstReadAll` | 20× write `a`, one batch, read all 100 | 20 | 100 |
| `burstReadShield` | 20× write `a`, one batch, read `d49` | 20 | 1 |
| `burstReadTop` | 20× write `a`, one batch, read `d99` | 20 | 1 |
| `interleavedReadAll` | 20× (write `a`, batch, read all 100) | 20 | 2000 |
| `interleavedReadTop` | 20× (write `a`, batch, read `d99`) | 20 | 20 |
| `readMostlyTop` | 1× write `a`, batch, 200× read `d99` | 1 | 200 |

These map to real Still shapes: pings write state fields constantly (burst/interleaved
writes), `GET /state` reads everything, hooks may read one derived value, and most derived
values are never read between writes at all.

---

## 2. Research synthesis: what each system does that plain memoization cannot

"Plain memoization" here means: cache keyed by function+arguments or a hand-maintained
dirty flag per value, with the programmer responsible for knowing what to invalidate.
Every system below automates some subset of *dependency discovery, invalidation,
change propagation, delta semantics, or cross-run reuse*. The costs are always graph
state somewhere. Still's differentiator question is whether any of that automation buys
something at Still's scale (tiny static scalar DAGs, per-tenant actors, quota-metered
storage) that hand-written JS doesn't already get more cheaply.

| System | Propagation | Beyond plain memoization | Principal cost |
|---|---|---|---|
| Salsa (rust-analyzer) | Pull, revision-validated | Automatic dynamic dependency recording for arbitrary pure queries `(fn,args)`; early cutoff; durability levels skip unchanged subgraphs | Per-query graph (value+deps+stamps), revalidation traversal per read, LRU eviction needed |
| Adapton | Pull (demand-driven patching) | Demanded computation graph + first-class names: reuse across contexts/runs, only demanded thunks recompute | DCG per thunk, naming discipline, research implementations |
| Differential Dataflow / Materialize | Push (delta streams) | `(data,time,diff)` deltas: work ∝ change, not dataset; joins/aggregations/recursion maintained continuously; self-correcting persisted views | Operator/arrangement state ∝ dataset, consolidation, hydration recompute + correction-buffer memory spike |
| Feldera / DBSP | Push (algebraic deltas) | *Any* SQL (incl. recursive/window/correlated) auto-compiles to an incremental circuit with a correctness proof | Always-on materialized state per operator; a streaming engine, not a library call |
| Datomic / Datalog | Pull (query per snapshot) | Declarative joins/recursion over immutable datom DB; IVM research: counting (per-fact derivation counts) / DRed (over-delete + rederive) for deletions | Indexes ∝ data; counting storage per fact; DRed backward evaluation can dominate small updates |
| Vue / TC39 signals | Pull computeds + push only to effects/watchers | Automatic fine-grained subscription, dynamic deps per branch, glitch-free checked/dirty revalidation, equality cutoff | Sources/sinks bookkeeping per node, tracking on every get/set, disposal discipline |

### 2.1 Salsa — revision stamps and early cutoff (the adoptable core)

Salsa is "a generic framework for on-demand, incrementalized computation", inspired by
Adapton/Glimmer/rustc's query system: inputs vs pure query functions whose results are
memoized, with dependencies recorded during execution
([github.com/salsa-rs/salsa](https://github.com/salsa-rs/salsa);
[book](https://salsa-rs.github.io/salsa)). The rust-analyzer durability post states the
algorithm plainly: an input change is O(1) (change input, bump global version);
validation happens lazily on query, walking the graph forward to inputs and propagating
backwards only where a result actually changed — *early cutoff* — so e.g. a whitespace-only
edit that leaves the AST unchanged shields everything above it. Durability levels
(version vectors) further skip whole subgraphs that *cannot* depend on the changed input
class: the post reports that without them, any edit forced revalidating all stdlib queries
at ~300ms; with them, volatile edits skip durable subgraphs entirely
([rust-analyzer.github.io/blog/2023/07/24/durable-incrementality](https://rust-analyzer.github.io/blog/2023/07/24/durable-incrementality.html)).

Beyond memoization: dependency *discovery* for arbitrary functions (including
argument-sensitive identity, `f("foo") ≠ f("bar")`), cross-query reuse, and change
*semantics* (a recomputed-but-equal result stops propagation). Costs: a query graph entry
per distinct (fn,args) — value, dependency list, verified/changed stamps — plus a
revalidation traversal on reads after any revision bump, plus LRU machinery when the
graph is unbounded. **Still translation:** Salsa's stamps are exactly hybrid (c)'s
`changedAt/verifiedAt` and its single biggest exportable idea; its graph *discovery* is
unnecessary in Still because dependencies are static and cycle-checked at compile time
(`checker.ts`, engine `buildIndexes`), and its durability levels map to per-field
`changedAt` (fields that change rarely — config — vs constantly — timestamps).

### 2.2 Adapton — demand graphs and names (already borrowed, correctly scaled down)

Adapton's demanded computation graph (DCG) records which thunks were forced and which
cells read; on input change nothing propagates immediately — only thunks *demanded again*
patch, and names (OOPSLA'15) give computations identity across runs so reuse survives
reordering/context changes
([plum-umd.github.io/adapton](https://plum-umd.github.io/adapton/);
[PLDI'14](http://www.cs.umd.edu/~hammer/adapton/);
[arXiv:1503.07792](https://arxiv.org/abs/1503.07792);
[docs.rs/adapton](https://docs.rs/adapton)). Beyond memoization: composable reuse of
arbitrary thunk computations outside their original context, with recomputation strictly
demand-driven. Costs: a graph node per demanded thunk, a naming discipline on the
programmer, and (in the OCaml/Rust research implementations) an evaluation model Still
does not have. **Still translation:** RESEARCH.md §7 already records the borrowing —
declared, static, per-wake memoized derived values — and the rejection of general named
thunks. The prototype confirms the scaling judgment: with static deps, a *persisted
dynamic* graph buys nothing over rebuilding the static graph from config each wake
(§4.4 prices this at <1µs of adjacency for 100 nodes).

### 2.3 Differential Dataflow / Materialize — deltas over relations (disproportionate here)

Differential dataflow (McSherry et al., CACM) generalizes incremental view maintenance:
dataflows over timely dataflow where each datum carries a logical timestamp and a diff
(`+1`/`-1`), so an operator revisits only records sharing keys with arriving changes,
and iterative computations converge without re-communicating unchanged labels
([cacm.acm.org/research/incremental-iterative-data-processing-with-timely-dataflow](https://cacm.acm.org/research/incremental-iterative-data-processing-with-timely-dataflow/)).
Materialize builds SQL materialized views on it — work proportional to the *change*, views
continuously fresh — and its engineering post on self-correction is the honest cost
ledger: persisted outputs indifferent to recomputation drift require a correction buffer
diffing desired vs persisted streams, whose hydration-time memory spike is "the size of
both input snapshots combined", mitigated by limiting hydration concurrency and spilling
to disk ([materialize.com/blog/self-correcting-materialized-views](https://materialize.com/blog/self-correcting-materialized-views/)).

Beyond memoization: set/delta semantics with deletions, incremental joins and
aggregations over large relations, fixpoint iteration with frontiers, and *correct*
persistence of maintained outputs across restarts/upgrades. Costs: arrangement state per
operator proportional to the data, consolidation/sorting of update streams, and a full
re-hydration recompute on restart (persisted output ≠ persisted operator state).
**Still translation:** Still derived values are 100 scalars with no relations, joins,
deletions of tuples, or iteration. "Work ∝ change" is already achieved by pull
invalidation on a scalar DAG. The one transferable lesson is negative: persistence is
where incremental systems pay — Materialize needs a correction buffer to make persisted
deltas safe; a Still persisted derived blob would need config-hash/version validation
for the same reason (stale values across deploys), at a scale where recomputation is
cheaper than the validation.

### 2.4 Feldera / DBSP — automatic incrementalization of arbitrary queries (solves a problem Still doesn't have)

DBSP (VLDB'23 best paper) models streams over abelian groups and compiles any SQL query
into a circuit with an explicit delay operator `z⁻¹`; differentiating the circuit yields
an incremental version that maps `ΔDB → ΔV` directly — eagerly, always well-defined,
including for recursive views, windows, and correlated subqueries
([docs.feldera.com/vldb23.pdf](https://docs.feldera.com/vldb23.pdf);
[feldera.com](https://www.feldera.com/)). Vendor-reported production figures (10–1000×
fresher, 10–100× less compute than warehouse batch) are at warehouse/SQL scale and are
not independently evidenced here. Beyond memoization: *automatic*, provably-correct
incrementalization of an expressive query language — the general solution to
"incrementalize my existing SQL". Costs: materialized state for every operator (indexes,
aggregate state), eager maintenance whether or not anyone reads the view, and a streaming
engine's operational surface. **Still translation:** Still derived expressions are already
a DAG of four operators; there is no query language to differentiate. DBSP's existence
proves the *compiler* could in principle auto-derive delta circuits — but for `+ - * /`
over scalars the derived circuit is the graph in §1, obtainable by hand in an afternoon,
which is precisely the "optimized hand-written JS" baseline the differentiation question
asks about.

### 2.5 Datomic / Datalog — pull queries and the IVM deletion problem (pull vindicated at small scale)

Datomic's core is *not* incremental maintenance: `q` runs a Datalog query against an
immutable db value on demand, cost driven by indexes (e.g. AVET range predicates)
([docs.datomic.com/on-prem/query/query.html](https://docs.datomic.com/on-prem/query/query.html)).
The IVM literature for Datalog shows why maintained views are hard: the **counting**
algorithm stores a derivation count per derived fact (optimal for non-recursive views,
deletions free when the counter hits zero) while **DRed** over-deletes everything that
might depend on a deleted fact then re-derives — general (recursion/negation/aggregates)
but with backward rule evaluation that can dominate very small updates
([cs.umd.edu/projects/hermes/publications/abstracts/mvi.html](https://www.cs.umd.edu/projects/hermes/publications/abstracts/mvi.html);
[arXiv:1711.03987](https://arxiv.org/abs/1711.03987)). Beyond memoization: declarative
joins/recursion over graph data, cheap time-travel snapshots, and derivation-count
semantics for deletions — none of which a keyed cache expresses. Costs: indexes
proportional to data, per-fact counters, or DRed re-derivation. **Still translation:**
Still bans derived cycles and has no relations or deletions of derived facts (values are
replaced, not retracted), so neither counting nor DRed is needed; Datomic's lesson is
that *pull against an indexed snapshot is the right default when reads are selective* —
which is the readShield/readTop pattern where push measurably wastes work (§4.1).

### 2.6 Vue / React / signals — the industry converged on hybrid, with push only for effects

Vue `computed` properties are cached on reactive dependencies — "will only re-evaluate
when some of its reactive dependencies have changed" — with tracking via ref/proxy
get/set and triggering of subscribed effects
([vuejs.org/guide/essentials/computed](https://vuejs.org/guide/essentials/computed.html);
[vuejs.org/guide/essentials/reactivity-fundamentals](https://vuejs.org/guide/essentials/reactivity-fundamentals.html)).
React is the coarse counterpoint: `memo`/`useMemo` are manual, shallow, props-based
optimizations the docs themselves call "a performance optimization, not a guarantee",
now largely automated by React Compiler
([react.dev/reference/react/memo](https://react.dev/reference/react/memo)).
The TC39 signals proposal (Stage 1) codifies the consensus: `Computed` signals are
*lazy pull* with clean/checked/dirty graph coloring, equality cutoff, and glitch-free
topological revalidation on read; push exists only as `Watcher` notification that
*schedules effects* — and the proposal explicitly expects native implementations to win
only a constant factor, "no algorithmic changes" over a polyfill
([github.com/tc39/proposal-signals](https://github.com/tc39/proposal-signals)).

Beyond memoization: automatic fine-grained subscription (effects re-run only if values
actually read during their last run changed — dynamic, branch-sensitive deps),
glitch-free diamonds, and a disposal/GC story (with the caveat that undisposed watchers
leak). Costs: sources/sinks sets per node and tracking interception on every access.
**Still translation:** signals are the strongest external evidence for the verdict —
the ecosystem's convergent design is *lazy computed + checked/dirty stamps + push only
where a live effect exists*. Still derived values currently have no effects (expectations
consume state fields, not derived), so the signals-endorsed default for Still is pure
pull; hybrid's hot-promotion is the watcher analogue, justified only when a node gains a
real consumer (e.g. a future derived-triggered expectation).

---

## 3. Current baseline anatomy (what the prototype attacks)

For reference, the shipping semantics in `src/runtime/engine.ts`:

- `buildIndexes` (305–333) precomputes, per state field, the *transitive closure* set of
  dependent derived names (`dependentsByField`) — shared per config via `INDEX_CACHE`.
- `setState` (631–646) on **every** write — including same-value writes, verified in the
  prototype — does `store.set` plus a `derivedCache.delete` per transitive dependent:
  O(affected) per write whether or not anyone ever reads.
- `getDerived`/`evalDerived` (529–553) is lazy pull with a per-wake `Map` cache;
  `evalExpr` (555–590) interprets the AST iteratively, allocating a fresh `Map<RuntimeExpr,number>`
  and stack arrays **per node evaluation**, recursing into `evalDerived` for derived refs.
- `getState` (520–526) evaluates *all* derived values into a fresh object.

Nothing here is wrong at watchdog scale — the test suite pins the semantics
(memoized, transitive-only invalidation, cycle-checked). The prototype prices its three
scaling warts: per-write O(affected) deletes, per-node AST `Map` allocation, and
transitive-closure `Set` storage.

---

## 4. Measured results

### 4.1 Recompute counts (deterministic; the policy question in its purest form)

Recomputations per cycle (fresh instance per workload, counters snapshotted after priming;
hybrid first-cycle = pre-promotion pull over the compiled graph):

| Workload | baseline | push | hybrid | hybrid 1st cycle (pull) | Reading |
|---|---:|---:|---:|---:|---|
| burstReadAll | 99 | **75** | **75** | 75 | readAll demands everything; −24 is the *synthetic* shield |
| burstReadShield | 50 | 75 | **26** | 26 | push recomputes 49 nodes nobody reads; hybrid prunes shield branch |
| burstReadTop | 49 | 75 | **49** | 49 | push wastes SegA+shield (26) whose sink is never read |
| interleavedReadAll | 1980 | 1500 | 1500 | 1500 | 20 pairs × 99 / 75 / 75 |
| interleavedReadTop | 980 | 1500 | **980** | 980 | push +53% vs pull (75 vs 49 per write) |
| readMostlyTop | 49 | 75 | **49** | 49 | one write/cycle; push still maintains the whole a-subgraph |

Facts the counts establish, independent of any timing noise:

1. **Pull is already count-optimal except for early cutoff.** Baseline pull recomputes
   exactly the demanded-and-invalidated set (49 for top, 50 for shield). Push can only
   tie that when the read set is everything (readAll) — and then only wins counts via
   the synthetic shield (24/99 = 24%). Remove the shield segment (the realistic
   arithmetic-only graph) and push/hybrid/baseline counts are *identical* on readAll and
   push is strictly worse everywhere else.
2. **Push's loss is structural, not tuning.** Eager maintenance pays for SegA/SegB/SegTop
   on every `a`-batch (75) even when the sole read is `d99` (49 demanded-capable) or
   `d49`. No batching policy fixes this; only demand knowledge (pull) or hot-set
   restriction (hybrid) does.
3. **Early cutoff is real but capped by the language.** Hybrid pull gets shield savings
   (26 vs baseline 50 on burstReadShield) for free from stamps. In pure `+ - * /`
   arithmetic a node whose inputs change almost always changes value, so in realistic
   graphs the saving collapses toward zero — the 24-node shield saving is an upper
   bound, reachable today only via degenerate `(* 0 …)` expressions.

### 4.2 Timings (local Node; medians of 5 runs)

µs per cycle is the primary column (µs/op divides by writes+reads and is sensitive to
how a 100-node readAll is counted; both shown). Speedups vs baseline in parentheses.

| Workload | µs/cycle baseline | µs/cycle push | µs/cycle hybrid | µs/op base → push → hybrid |
|---|---:|---:|---:|---|
| burstReadAll | 46.08 | 3.97 (11.6×) | 3.71 (12.4×) | 0.384 → 0.033 → 0.031 |
| burstReadShield | 24.60 | 3.41 (7.2×) | 1.33 (18.6×) | 1.171 → 0.162 → 0.063 |
| burstReadTop | 24.16 | 3.38 (7.2×) | 1.76 (13.7×) | 1.150 → 0.161 → 0.084 |
| interleavedReadAll | 648.51 | 71.38 (9.1×) | 70.40 (9.2×) | 0.321 → 0.035 → 0.035 |
| interleavedReadTop | 250.22 | 62.26 (4.0×) | 31.66 (7.9×) | 6.255 → 1.556 → 0.792 |
| readMostlyTop | 19.44 | 4.76 (4.1×) | 3.79 (5.1×) | 0.097 → 0.024 → 0.019 |

Micro-sections (same run):

| Micro | baseline | push | hybrid |
|---|---:|---:|---:|
| write-only, no flush (µs/write) | 0.6091 | 0.0201 | **0.0163** |
| read-only `d99` cache hit (µs/read) | 0.0359 | 0.0173 | 0.0170 |
| cold first readAll / compute-all, 100 nodes (µs) | 32.87 (AST) | 4.25 (closures) | 5.82 (closures+stamps) |
| persisted restore: JSON parse + assign, 100 values (µs) | — | 3.56 | 3.56 |

Decomposition — how much of the 4–19× is policy vs compilation:

- **Per-recompute cost:** cold compute-all prices AST evaluation at 32.87µs/99 ≈
  **0.33µs/node** vs closures at 4.25µs/100 ≈ **0.04µs/node** — an ~8× gap *before any
  policy change*. Against total speedups of 4–19×, compilation is the majority term
  everywhere; policy (O(1) writes, early cutoff, demand restriction) accounts for the
  rest, and is the *only* term that distinguishes push from hybrid from compiled-lazy.
- **Write cost:** baseline write-only 0.61µs/write includes 99 transitive
  `Map.delete`s plus a `MemoryStore.set` (a real DO would persist the field too — but
  per event/blob, not per write; see caveat in §5). Hybrid revision writes are 0.016µs.
  In burstReadAll the baseline cycle (46.1µs) minus one cold recompute pass (~33µs)
  leaves ≲13µs for 20 writes + `getState` object construction — i.e. write-side
  invalidation is roughly a quarter of the cycle at this tiny scale and grows linearly
  in writes × affected, while hybrid's stays flat.
- **Read-hit cost:** push/hybrid read ≈17ns vs baseline `Map` hit ≈36ns. Push's
  "reads are free" advantage is ~19ns per read — real but immaterial next to the
  ~6ms RPC floor Still already measures (README). Nobody's latency SLO is decided here.
- **Push vs hybrid head-to-head** isolates policy cleanly (same compiled graph):
  hybrid wins or ties every workload — 2.6× faster on burstReadShield, 2.0× on
  interleavedReadTop, 1.25× on readMostlyTop, tie on readAll patterns. Push never wins
  a timing in which its extra recomputes are not demanded.

### 4.3 Cold wake and persistence (the DO-storage question)

A hibernated actor loses the in-memory derived cache; the first `getState()` after wake
recomputes everything demanded. Measured per 100 nodes:

- baseline AST cold readAll: **32.9µs**
- compiled compute-all (push/hybrid init): **4.3–5.8µs**
- persisted restore (JSON parse of 100 values + assign): **3.6µs**, 611 JSON bytes/100 values

So persistence beats *compiled recomputation* by ~0.6–2µs per cold wake — while costing a
serialize on every write flush of the same order, larger event blobs, and a
version/config-validation problem on every deploy (the Materialize self-correction
lesson at toy scale). Against the current AST baseline persistence *looks* 9× better,
but that is the compilation win again, available without any storage writes. At Still's
real scale the entire cold-recompute question is tens of µs against ms-scale wake+RPC.
Persisting the *dependency graph* is worse still: it is static (derivable from config in
O(N+E) per wake; serialized adjacency is 713 bytes/100 nodes) and persisting it adds
quota-metered rows — free tier allows 100,000 rows written/day, deletes count as rows
written ([developers.cloudflare.com/durable-objects/platform/pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)) —
plus invalidation on every config change. The one defensible form is piggybacking
derived *values* into the existing coalesced blob row (zero extra rows); even then the
measured saving does not clear the serialize cost for arithmetic derived values.

### 4.4 Memory (exact serialized sizes + declared models)

| Quantity | Bytes | Basis |
|---|---:|---|
| Baseline ASTs, JSON, per 100 nodes (shared per isolate, not per actor) | 9,739 | exact, `JSON.stringify` of expr trees |
| Baseline transitive dependents (`a`:99, `b`:50 names), JSON | 897 | exact |
| Push dependency adjacency, JSON | 713 | exact |
| Hybrid deps lists, JSON | 698 | exact |
| Persisted values, JSON, per 100 | 611 | exact (values ~1e12 in fib segments) |
| Dense typed-array graph (Float64 values + 2×Int32 stamps + flags + flat Int32 edges) | 3,110 /100 nodes = 31.1 B/node | computed from graph (172 edges) |
| Per-node in-memory *models*: baseline ~168 B, push-as-prototyped ~112 B, hybrid-as-prototyped ~144 B | — | rough V8 Map/Set/closure models, ±2×; ratios only |

At N=100 every variant is single-digit KB per actor — memory does not decide this
question. It becomes a real term only at Salsa scale or via the baseline's
transitive-closure storage, which is O(fields × affected) name references (149 entries
here; ~250k entries ≈ MBs for a hypothetical 10k-node/50-field program) versus O(edges)
for an adjacency representation. That scaling wart is another argument for storing edges,
not closures — independent of push vs pull.

---

## 5. Where each approach wins and loses

**Baseline (shipping lazy AST pull).** Wins: zero extra state, simplest semantics,
count-optimal demand behavior (never recomputes an unread segment — its 49/50 counts
match hybrid's on readTop/readShield). Loses: 0.33µs/node AST interpretation, O(affected)
deletes on *every* write including same-value and never-read writes (0.61µs/write here),
no early cutoff (shield branch: 50 vs 26 recomputes), transitive-closure storage.
Absolute costs at N=100 (tens of µs/cycle) are irrelevant against the 10ms CPU wall and
~6ms RPC today; they only bite if derived graphs grow ~100× or become expensive.

**Push (eager topological, batched).** Wins: O(1) reads (17ns — immaterial), readAll
counts with early cutoff (75 vs 99, synthetic-shield-assisted), the natural substrate
*if* derived values must drive effects without being read. Loses: +53% recomputes on
every read-subset pattern (75 vs 49), per-event maintenance cost on write-heavy actors
whose derived values are read rarely or never — the common Still ping shape — and no
timing win over hybrid anywhere. As a *default* it is strictly dominated here.

**Hybrid (revision pull + hot promotion).** Wins: tied-optimal counts in all six
workloads (26/49/75/49…), best-or-tied µs/cycle everywhere, O(1) writes, early cutoff
without eager waste, and a principled promotion story (hot = has a live consumer,
mirroring signals' watchers). Loses: complexity — stamp bookkeeping, and a promotion
policy (≥8 reads, monotonic, no demotion in the prototype) that can misclassify
phase-changing workloads (a node hot in one phase is flushed eagerly forever after;
production needs decay/demotion like watcher disposal). Its advantage over *compiled
lazy pull without promotion* is read-latency placement only; its advantage over the
*shipping baseline* is mostly compilation + O(1) writes, both available to hand-written JS.

**Persisted graph/values.** Wins: ~0.6µs/cold-wake/100-nodes vs compiled recompute;
9× vs AST recompute (but compiled recompute captures that without storage). Loses:
serialize-per-flush cost of the same order as the saving, quota rows if not piggybacked,
deploy/version invalidation, and (for the graph itself) zero benefit over rebuilding
static edges from config. Negative result, honestly stated: **on current Still derived
values, persistence is a net loss.**

Prototype limitations: Node/`MemoryStore` only (workerd + SQLite rows unmeasured);
baseline write-only includes a `MemoryStore.set` that push/hybrid don't pay (their real
counterpart persists fields per event via the blob store — the *delete* loop, not the
persist, is the removable cost); fib-shaped segments inflate values but not node costs;
single graph shape; hybrid promotion untuned (HOT_READS=8 chosen a priori); no
concurrent/alarms interplay (DO events are serialized, so none is needed for counts).

---

## 6. Verdict and recommendation

**Is automatic incremental computation (push, pull, or hybrid, graph persisted in actor
storage) a genuinely differentiating capability vs optimized hand-written JS memoization?**

- **Push with persisted graph: no.** It recomputes more than pull whenever reads are
  selective, its persistence saving is sub-µs at realistic scale, and everything it
  achieves is achievable — measured here — by compiled evaluation plus demand-driven
  invalidation in plain JS. The systems that make push/persistence pay (Salsa's
  argument-sensitive queries, Materialize/Feldera's relational deltas, DBSP's automatic
  circuit derivation) operate on problems Still's derived language does not have:
  dynamic dependencies, relations/joins/deletions, recursion, expensive primitive ops.
- **Hybrid pull (revision stamps + early cutoff + compiled evaluation): yes as an
  upgrade to the current engine, no as a differentiator.** It is strictly better than
  the shipping baseline in every workload here, and it is also exactly what optimized
  hand-written JS memoization looks like (Salsa stamps, signals computeds — the
  ecosystem's convergent design). Adopting it makes Still *less slow*, not *different*.
  The honest Still differentiators remain expectations/budgets compilation, where this
  prototype found no reason to complicate the story.

Recommended sequence (not implemented here; scope was prototype-only):

1. **Engine:** replace `dependentsByField` deletion in `setState` with per-field
   `changedAt` + per-derived `verifiedAt/changedAt`; `getDerived` checks stamps
   (early cutoff falls out). Keep transitive closure only if profiling at larger N
   prefers it — edges + stamps need O(deps) per read instead.
2. **Compiler/runtime:** emit derived values as compiled functions over a flat state
   array (topo-ordered closures or one generated function per actor), sized by the
   existing cost report. This is the ~8× per-recompute term.
3. **Later, only if the language grows consumers:** derived-triggered expectations
   (`expect` over a derived value) would create genuine effects/watchers — then adopt
   hybrid promotion for exactly those subgraphs, signals-style. Likewise, shield-capable
   operators (`trunc`, `clamp`, `min/max`) or expensive derived roots (aggregates over
   slice data, `run`-backed derivations) would make early cutoff and possibly
   piggybacked persisted values measurable wins — re-run this prototype's graph with
   those node types and apply the §TL;DR criterion (≥25% of CPU, ≥2× vs compiled-lazy,
   ≥100µs/100-nodes cold saving, ≤1 extra row/event) before building persistence.

## 7. Reproduction

```bash
cd /home/ubuntu/still
npm run build
node scripts/proto-incremental.mjs   # JSON only; 23 correctness checks gate exit code
```

Key script outputs cited above: `workloads.*.results.*.recomputesPerCycle`,
`workloads.*.timing.results.*.usPerCycle/usPerOp`, `micro.writeOnly_noFlush_usPerWrite`,
`micro.readOnlyTopCacheHit_usPerRead`, `coldWake.*`, `memory.*`.

## Sources

Primary sources fetched for this document (see §2 for per-system claims):

- Salsa: <https://github.com/salsa-rs/salsa> · <https://salsa-rs.github.io/salsa> ·
  <https://rust-analyzer.github.io/blog/2023/07/24/durable-incrementality.html>
- Adapton: <https://plum-umd.github.io/adapton/> ·
  <http://www.cs.umd.edu/~hammer/adapton/> · <https://arxiv.org/abs/1503.07792> ·
  <https://docs.rs/adapton>
- Differential/Timely Dataflow: <https://cacm.acm.org/research/incremental-iterative-data-processing-with-timely-dataflow/>
- Materialize: <https://materialize.com/blog/self-correcting-materialized-views/>
- Feldera/DBSP: <https://www.feldera.com/> · <https://docs.feldera.com/vldb23.pdf> ·
  <https://docs.feldera.com/literature/papers>
- Datomic/Datalog IVM: <https://docs.datomic.com/on-prem/query/query.html> ·
  <https://www.cs.umd.edu/projects/hermes/publications/abstracts/mvi.html> ·
  <https://arxiv.org/abs/1711.03987>
- Signals/reactivity: <https://vuejs.org/guide/essentials/computed.html> ·
  <https://vuejs.org/guide/essentials/reactivity-fundamentals.html> ·
  <https://react.dev/reference/react/memo> · <https://github.com/tc39/proposal-signals>
- Cloudflare DO storage pricing (row quotas): <https://developers.cloudflare.com/durable-objects/platform/pricing/>
- Still-internal: `SPEC.md` (derived), `docs/DESIGN.md`, `docs/RESEARCH.md` §7,
  `src/runtime/engine.ts` (`buildIndexes`, `getDerived/evalDerived/evalExpr`, `setState`)
