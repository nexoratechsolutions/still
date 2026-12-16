# Performance evidence and limitations

This document states what has been measured about Still, how it was
measured, and what remains unproven. It preserves negative results on
purpose. If a number here is quoted elsewhere without its rig label, it is
being quoted incorrectly.

## Methodology

Every measurement in the project carries a rig label, and rigs are never
pooled:

- `[DET]` deterministic build outputs (bundle bytes). Reproducible exactly.
- `[LOCAL-NODE]` in-process Node measurements of the engine or generated
  handlers. Useful for CPU attribution; not a platform latency.
- `[LOCAL-WORKERD]` local workerd through wrangler/miniflare, loopback.
  Closest local proxy for platform behavior, still not production.
- `[PROD]` measurements on the project Cloudflare account. Historical
  unless a report says otherwise; no production performance claim has been
  refreshed since Phase 3, and Phase 5 production work was blocked by
  account quota (see the Stage 8 report).

Comparative benchmarks follow the Phase 4 E0 protocol
(`scripts/paired-bench.mjs`): a differential correctness gate runs first
(the Still program and its semantics-equivalent JavaScript twin must produce
identical state and notifications over randomized traces), then paired ABBA
interleaved trials with distributions, bootstrap confidence intervals, and
sign counts. All samples are retained; no outliers are deleted. The twins
in `bench-equivalent-home/` and `bench-equivalent-short/` implement the same
semantics in hand-written JavaScript, so comparisons measure equivalent
work, not a full implementation against a stub.

Reproduce the deterministic gate any time with
`node scripts/perf-gate.mjs`. It checks bundle sizes for the sentinel
program, a minimal full-runtime program, a specialized minimal program, a
per-shape minimal program, and the equivalent twin, plus in-process ping
cost and durable-fx send cost, against fixed baselines with tolerances.

## Bundle sizes (measured this session, `[DET]`)

From `scripts/perf-gate.mjs` (wrangler dry-run totals):

| Program | Upload | Gzip |
|---|---|---|
| Sentinel reference program (full backend, AI on) | 48.79 KiB | 14.95 KiB |
| Minimal program (`actor P`, one counter, full backend) | 40.23 KiB | 12.18 KiB |
| Minimal program with `--specialize` | 6.46 KiB | 2.63 KiB |
| Minimal program with `--specialize --specialize-shape` | 4.17 KiB | 1.90 KiB |
| Home-shape program with `--specialize --specialize-shape` | 6.25 KiB | 2.57 KiB |
| Equivalent hand-written JavaScript twin (Home shape) | 6.13 KiB | 2.56 KiB |

**Bundle floor attribution (Phase 6, esbuild contributed bytes).** For
the minimal lite program (29,772 B minified esbuild output), the
contributing modules are: engine 14,585 B, do-base 9,076 B, blobstore
2,321 B, derived 1,090 B (used to evaluate the set expression),
security 510 B, generated index 1,495 B, stream 294 B, actors 371 B.
Capability modules for unused features contribute zero: `aggregate.js`
and `area.js` are absent from the lite output despite appearing in the
module graph, and `derived.js`/`parseDue.js` drop out when no set
expression, derived value, or parse-due handler exists (sentinel output
has no derived contribution). Forcing both optional features on for the
minimal program raises output to 43,111 B, which the compiler's feature
inference already avoids by default. The remaining floor is the generic
engine and adapter core (about 24 KB of the lite bundle), which is why
the specialized backends exist. Phase 4 E6 measured that further
capability extraction regresses capability-using programs (delegate
plumbing costs more than it saves there), and a webhook extraction
prototype was reverted at +850 B. The recorded next experiment remains
the composition prototype in STATUS_AND_ROADMAP, gated on measured net
reduction with differential tests green; no speculative extraction is
shipped from this attribution alone.

**2026-12-16 feature refresh.** The full backend gained `emit` dispatch,
comparison expressions (`evalBool`), the batch `/events` route,
`GET /stats`, and notification `kind` filtering. That took sentinel from
39.25 to 44.19 KiB upload (12.58 to 13.74 KiB gzip) and minimal from
30.14 to 35.34 KiB (9.74 to 10.93 KiB gzip). A second refresh the same day
added boolean operators (`&&`, `||`, `!`), String/Bool equality, plain-object
blob storage, and hot-path trims: sentinel 45.07 KiB upload / 13.96 KiB
gzip, minimal 36.79 / 11.25, specialized minimal 6.53 / 2.66 (about 50 B
smaller), per-shape minimal 4.17 / 1.90, per-shape Home 6.21 / 2.56, JS twin
control 6.13 / 2.56. A third refresh replaced the stored blob with JSON text
plus a fragment serializer, collapsed budget counters into one row, and added
a synchronous event fast path: sentinel 48.79 / 14.95, minimal 40.23 / 12.18,
specialized minimal 6.46 / 2.63, per-shape minimal 4.17 / 1.90, per-shape Home
6.25 / 2.57, twin control 6.13 / 2.56. The generic full backend carries the
serializer and fast-path code (about +3.4 KiB upload / +0.9 KiB gzip over the
prior refresh); specialized minimal shrank, per-shape is within 2% of the
twin, and the full backend now runs faster per event than the twin. Perf-gate
baselines were refreshed to the measured values.

History matters for reading this table. The sentinel upload was 51.64 KiB
before Phase 4; removing Node polyfill injection from builds whose import
graph has no `node:*` imports brought AI and lite builds down by roughly a
quarter (proven wins over Still's own baseline). Capability extraction
(Phase 4 E6) recovered only 0.3 to 0.7 KiB where capabilities are absent
and regressed by 0.4 to 1.6 KiB where they are present; a webhook
extraction prototype added 850 B of default overhead and was reverted. The
full engine has a class floor of roughly 14.6 KiB minified plus adapter
code, which is why specialized backends exist for the qualifying subset.

Against the equivalent twin, the per-shape Home bundle is at parity rather
than smaller in the current tree. The latest deterministic comparison
measured 6.25 KiB upload versus the twin's 6.13 KiB (+2.0%) and 2.57
versus 2.56 KiB gzip (esbuild-alone 6,152 B versus 6,035 B). The delta is mostly
the roughly 150 B legacy journal migration that the frozen twin does not
carry; the Phase 4 result (6.8 percent smaller, 5,639 B versus 6,054 B)
predates the Phase 5 Stage 2 journal extraction and its migration code.
The full-runtime bundle is far larger than a minimal hand-written Durable
Object (44.19 KiB sentinel against the twin's 6.13 KiB class, different
feature sets). Anyone quoting Still as "smaller than JavaScript" without
naming the backend and the program is quoting incorrectly.

## CPU and latency (local rigs)

**Ping latency, `[LOCAL-WORKERD]`.** Paired ABBA sessions against the
equivalent twin show parity within noise. The latest fair-rig session
(pinned local wrangler, fresh app copies, separate inspector ports) pooled
p50 8.817 ms Still versus 8.945 ms twin; paired median difference -0.075 ms,
95% CI [-1.504, +0.479] ms, signs 4/4. Both sides do one put per event and
write 226.4 serialized bytes per event in the counting rig.

**In-process CPU, `[LOCAL-NODE]`.** The Home ping workload measured Still
about 9 percent slower than the twin before Phase 5 (paired delta about
+0.28 microseconds per operation, confidence interval excluding zero). The
large component was identified: the per-shape backend kept the notification
journal inside the hot state row, so every ping cloned a growing journal.
Phase 5 Stage 2 moved the journal to separate rows (with idempotent
migration), taking the alarm workload from 1,058.6 to 6.603 microseconds
per operation, at parity with the twin's 6.623. The latest fair session
measured 2.753 versus 2.757 microseconds per operation p50; paired median
-0.028 microseconds, 95% CI [-0.049, +0.102], signs 4/3. Earlier sessions
saw a small residual of +0.050 to +0.077 microseconds per operation; it is
unattributed and not stable across sessions. At workerd latency scale a
0.1 microsecond difference is about 0.001 percent of a request. Quote CPU
as parity within noise in this in-process rig, not as a user-visible
latency difference.

**Cold start, `[LOCAL-WORKERD]`.** Earlier paired boots measured Still
about 20 ms slower on first ping (Phase 4 E0, confounds recorded). The
Phase 6 stage-separated attribution
([PHASE6_COLD_ATTRIBUTION_REPORT.md](PHASE6_COLD_ATTRIBUTION_REPORT.md),
`scripts/bench-cold-attribution.mjs`, alternating fresh-process trials
with a TypeScript-entry control arm) does not reproduce that gap:
wrangler boot to ready (about 1.19 s) and worker root are identical
across arms, the TS-entry effect is under 1 ms, and the only remaining
difference is full-backend DO first-wake initialization at +1.9 ms
median first ping (reused state) or +3.1 ms (fresh state) versus the
twin and the per-shape backend, with warm-ping parity. A fresh paired-bench
cold run (7 alternating boots per arm, pinned wrangler, fresh copies)
measured per-shape p50 13.36 ms versus the twin's 14.64 ms; paired median
-1.94 ms, 95% CI [-8.53, +0.99], signs 4/3, also parity within noise. The
historical +20 ms claim is superseded for local workerd by that attribution.
Production snapshot startup from Phase 3 showed parity (Still 1 to
11 ms across specialized and full deploys, with first-ping parity), but
that is historical `[PROD]` evidence and has not been refreshed.

**Durable fx send, `[LOCAL-NODE]`.** Phase 4 E2 replaced whole-row JSON
deep clones in the fx journal with structural snapshots and owned body
clones. Send cost at the 1,024-entry cap went from about 1,140 to about
35 microseconds per operation, with storage operation counts and ordering
unchanged. The packed fxSeen v2 encoding (E3) cut serialized seen-window
bytes from 61,449 B to 9,283 B at the cap and workerd put-plus-get cost
from about 85 to 15 microseconds per iteration. A nested-pair encoding
variant measured worse (225 microseconds) and was rejected. A combined
end-to-end workerd fx-send-at-cap measurement does not exist; only the
components are proven.

**Multi-actor marginal cost, `[DET]`.** Phase 4 E5 shared helpers across
actors in specialized templates. Marginal cost per additional actor fell
38 to 58 percent while single-actor bundles stayed byte-identical;
multi-actor gzip rose slightly (+0.08 to 0.15 KiB). Reported as measured,
including the small regression.

**Full backend vs JS twin, `[LOCAL-NODE]` (2026-12-16).**
`scripts/bench-full-vs-twin.mjs` runs the same sentinel-Home program through
the generic full backend (Engine + BlobKvStore + do-base) and the
hand-written twin over identical counting KV storage and clock schedule
(with a differential state/journal gate before timing). After the storage
and hot-path work below, the full backend measures **4.21–4.29 vs 4.62–4.66
microseconds per ping** across three 7-rep runs (paired median delta -0.33
to -0.42 microseconds, 7/7 reps full backend faster in each run; 285.4 vs
226.4 serialized bytes per put), about 8% faster than the twin. The
per-shape specialized backend remains at parity within noise (paired runs
fluctuate around zero with confidence intervals including zero).

The wins that closed the gap: (1) the blob row is stored as JSON text, not
an object or Map — DO storage structured-clones values on put, and cloning
a short string is much cheaper than cloning an object graph (Node rig:
~0.6 vs ~2.5–3.3 microseconds for the same logical content); legacy
object/Map blobs are still read and rewritten on the next flush. (2) A
per-key fragment cache plus fixed-field meta serializer means a flush only
serializes changed entries and concatenates cached fragments, instead of
`JSON.stringify`-ing the whole blob each event. (3) Budget counters live in
one `budget:counters` row `[dayIndex, requests, writes, neurons]` with
in-memory fields and UTC-day rollover, replacing per-day request/write keys
and the prune scan. (4) The adapter detects actors with no async work
(no run/slice actions, no AI parse-due, no aggregates, no durable effects,
no webhook) and runs events synchronously without the SerialChain promise
bookkeeping; alarm sync inlines the keep-early fast paths so steady-state
events allocate no promise there either. (5) Engine hot paths precompute
single-interval alarm recomputation and skip phi/meta lookups on the plain
fixed-timeout path. Earlier in the same session, plain-object blob storage,
a lighter SerialChain, sync `maybeAiParse`/aggregate guards and event-day
caching had already taken the full backend from ~12.2 to ~9.7 microseconds
per op before the JSON-text/fragment work took it to ~4.2. The full backend
still writes 285 bytes per put versus the twin's 226 because it carries
generic prefixed keys (state/exp/meta/alarm/budget), but it is now faster
per event than the hand-written twin in this rig.

**Frontend and derived evaluation, `[LOCAL-NODE]` (2026-12-16).**
`scripts/bench-frontend.mjs` measures a synthetic 120-actor, 51,139-char
program and a 15-node derived chain in-process (median of 7 runs, three
sessions, typical values). Lexer `tokenize` 1.43 to 0.68 ms/op (~2.1x),
`parse` 2.12 to 0.99 ms/op (~2.1x), `parse+analyze` 2.48 to 1.42 ms/op
(~1.75x); `analyze` alone is unchanged at 0.28 to 0.29 ms/op because
emit-graph checks are skipped when no handler emits. The lexer is now an
index-based scanner with one slice per token instead of a per-character
closure that concatenated strings. The derived evaluator runs as a direct
recursive walk with a depth guard (1,000) instead of allocating a Map
memo and `[node, visited]` tuple stack per evaluation: `perf2 --quick`
ping + getState over a 15-node chain measured 15.62 to about 6.2
microseconds per operation (same-session baseline versus after; quick
mode is noisy, the dedicated bench reports 6.1 to 6.4 over three
sessions), cache-hit getState 0.65 to about 0.59. `BlobKvStore` now
dispatches prefix classification on the first character before
`startsWith`, and direct keyspaces (`notif:`, `slice:`) return the
`kv.list` page without loading the blob or re-sorting. The budget-key
prune scan stays per-flush on purpose: the specialized backends prune
the same way and the differential tests pin byte-identical blobs.

## Structural savings (versus naive patterns, not versus the twin)

These counts come from the scenario model in `scripts/compare.mjs` and are
advantages of the semantics against common hand-rolled patterns. Against a
competent equivalent implementation they collapse to parity, and they
should be presented that way.

- A 30-day deadline watch modeled with per-minute cron polling costs 43,200
  polling invocations; the same watch as one Still expectation costs 3
  alarm invocations (one per reminder schedule), because expectations
  compile to an alarm at the next deadline.
- A hot counter doing 10,000 naive KV writes per day exceeds the 1,000 per
  day free KV limit; the batched sink model writes 24 rows per day. Still's
  own one-row-per-event storage is a different mechanism (SQLite rows in
  the Durable Object), and the certificate models its row cost.
- Crash-injection benchmarking of durable queue effects (kill at the send
  boundary, 48 jobs): naive sends duplicate-processed 48 jobs; Still
  processed 0 duplicates and 0 lost, at the cost of the intent journal. A
  hand-written equivalent needs the same journal and dedupe built by hand.
- Cross-actor aggregates at 50 members: maintaining the value incrementally
  took orders of magnitude fewer RPCs than per-query fan-out (the Phase 2
  workload model reports 499 versus 40,000 RPCs for its query pattern), and
  wins on latency once reads reach roughly one third of writes in local
  workerd. It loses on write-heavy workloads. The equivalent hand-written
  push design measures at parity with Still's generated companion.

## Production evidence (historical)

Phase 3 production measurements (closed under owner Decision A, preserved in
[PHASE3_PERFORMANCE_REPORT.md](PHASE3_PERFORMANCE_REPORT.md)) showed
sustained-throughput parity with a hand-written TypeScript fleet (214.2
versus 214.3 requests per second over 60 seconds) and production cold-start
parity, while local dev-regime cold start trailed. The formal Phase 3
criteria for "consistently outperform optimized TypeScript", bundle
match-or-beat, and memory match-or-beat were recorded NOT MET or PARTIAL,
not met. Phase 4 took no production measurements. Phase 5 completed one
canonical production ABBA comparison at parity (paired median difference
-7.11 ms, interval including zero, zero errors) before a benchmark-design
flaw aborted the short-cadence arm; the Stage 6 ledger repair prevents
recurrence, and the Stage 8 diagnostic then proved the account's Durable
Objects quota refusing requests outright. There is currently no refreshed
production performance evidence in either direction. The original goal
statement, "fastest or most resource-efficient Workers language", is
recorded FAILED on current evidence in both the Phase 3 close-out and the
Phase 4 cumulative audit. This documentation does not revive it.

## What improved, in one list

Each item is a win over Still's own earlier baseline on its labeled rig;
details and raw data are in the cited phase reports.

- E1: Node polyfill injection removed from AI and lite builds (upload down
  about 25 to 28 percent on sentinel and minimal programs) `[DET]`.
- E2: Durable fx send CPU at cap about 1,140 to 35 microseconds per
  operation `[LOCAL-NODE]`, gated in `scripts/perf-gate.mjs` (limit 200).
- E3: fxSeen serialized size at cap 61,449 B to 9,283 B `[DET]`; workerd
  put-plus-get about 85 to 15 microseconds per iteration `[LOCAL-WORKERD]`.
- E5: multi-actor specialized marginal cost down 38 to 58 percent `[DET]`.
- Phase 5 Stage 2: per-shape journal moved out of the hot row; alarm
  workload 1,058.6 to 6.603 microseconds per operation `[LOCAL-NODE]`,
  paired ping gap closed from +0.318 to +0.056 microseconds per operation.
- 2026-12-16: lexer/parser about 2x faster on the synthetic 120-actor
  bench; 15-node derived recompute about 2.5x faster per event
  `[LOCAL-NODE]` (full-backend bundle grew for the new features; see the
  feature refresh note above).
- 2026-12-16: full backend per-ping CPU ~12.2 to ~9.8 microseconds
  `[LOCAL-NODE]` via plain-object blob storage, once-per-day budget prune,
  sync AI/aggregate fast paths, a lighter `SerialChain`, and an event-day
  clock cache; per-shape backend unchanged at parity with the twin.
- 2026-12-16 (later): JSON-text blob + fragment serializer + single-key
  budget counters + sync event fast path took the full backend from ~9.7 to
  ~4.2 microseconds per ping, now ~8% faster than the JS twin (7/7 reps,
  three runs) `[LOCAL-NODE]`; bundle grew about 3.4 KiB upload for the
  serializer/fast-path code.

## Negative and rejected results (preserved)

- Webhook extraction (E6): prototype added about 850 B to default builds
  with savings only under opt-out. Reverted.
- Nested-pair fxSeen encoding: measured 225 microseconds per iteration in
  workerd versus 15 for the shipped packed encoding. Rejected.
- E6 capability extraction regressed capability-using programs (+403 B
  minimal, +1,629 B aggregate). Accepted and closed as documented; the
  wins are limited to programs that exclude capabilities.
- Constant-string `Response` fast path: slower than stringify in local
  measurement (3.87 versus 0.12 microseconds). Not shipped.
- Three Phase 3-era benchmark harnesses were found broken during Phase 4
  E0 repair; their numbers remain historical and were not retroactively
  upgraded.

## Memory: measured retained and GC, allocation rate still unproven

The Phase 6 rig (`scripts/bench-memory.mjs`, `[LOCAL-NODE]`, full report
in [PHASE6_MEMORY_REPORT.md](PHASE6_MEMORY_REPORT.md)) measures retained
heap after forced GC, sampled peak heap, GC events, and V8 allocation
sampling over 120,000 admitted ping operations per arm (3 runs each):

- Retained heap is flat in both arms (no growth signature); the Still
  engine arm retains about 167 KiB more than the JS model (+3.4%),
  consistent with per-instance engine indexes.
- Minor scavenges over the workload: Still 16, JS model 65, stable
  across repeats (forced major GCs equal by construction).
- Allocation sampling totals overlap between arms and contradict the GC
  evidence: V8 sampling at available intervals undercounts short-lived
  young-generation allocations. Allocation rate per operation therefore
  remains unproven with available instrumentation, and Still makes no
  allocation-rate or memory-efficiency claim over JavaScript. Earlier
  retained-heap proxies (+0.4 B/op versus +0.5 B/op) are superseded by
  the retained measurements above and were never allocation rates.

## Limitations

| Limitation | Severity | Notes |
|---|---|---|
| Framework declaration surface: no functions, loops, conditionals, modules, or exception syntax | Design boundary | General logic goes in TypeScript hooks (`run` actions) in the generated app |
| Hooks edited into generated files are overwritten on rebuild | Workflow | Build with `--hooks`: user-owned `src/hooks.ts` is never overwritten (full backend only) |
| Full-runtime bundle much larger than minimal hand-written JS | Measured | Sentinel 44.19 KiB upload versus 6.13 KiB twin class; specialized backends narrow this for qualifying programs; per-shape Home is at parity (+1.3% upload, equal gzip) |
| In-process CPU | Full backend faster than twin; per-shape parity within noise | Full backend 4.21–4.29 vs 4.62–4.66 µs/op (7/7 reps faster, three runs) `[LOCAL-NODE]`; per-shape paired runs fluctuate around zero (CI includes zero) |
| Local dev cold start | Attributed (Phase 6) | Boot and root identical across arms; full-backend first ping +1.9 ms reused / +3.1 ms fresh vs twin, per-shape at parity (latest paired boots -1.94 ms, CI includes zero) `[LOCAL-WORKERD]`; historical +20 ms superseded; production snapshot parity is historical |
| `cpu` budget is advisory only | Platform constraint | Workers clocks freeze during synchronous execution; CPU is estimated and approximated, never hard-gated |
| Durable queue effects are effectively-once only within bounded windows | Semantics | Producer done-logical-key and consumer seen-window both 1,024; unkeyed producer re-execution can duplicate; delivery stays at-least-once |
| Aggregates lose on write-heavy workloads; O(members) query compute; wiped-storage sequence restart | Design and v1 limits | Opt-in for read-heavy fleets; watermarks expose lag; boot-epoch mitigation is future work |
| Backend switching on existing storage unsupported | Data format | Per-shape storage format intentionally differs; legacy journal migration is idempotent within the per-shape backend only |
| Webhook delivery in per-shape backend is at-most-once | Backend tradeoff | No durable replay cursor in that backend; full backend is durable at-least-once |
| Certificate bounds assume admitted load | Model boundary | Flood attempts bill platform invocations outside the bound; rows and notifications bounds are conservative (observed up to about 2.6x loose); AI bound caps the estimate, not true billed neurons |
| KV, D1, Hyperdrive ids are placeholders until provisioned | Setup | Local dev works with placeholders; deploy preflight fails until replaced |
| Vectorize has no local simulation | Platform | Needs a real index and `remote: true` for local queries |
| Slice bounds conditional on chunk completion | Model boundary | A throwing slice hook can pin progress; checker warns (certificate condition) |
| No per-user authorization in generated Worker | Scope | Optional shared-secret token gate only; unset means open local development |
| Production performance unrefreshed; account DO quota currently refusing requests | Operations | Phase 3 prod parity is historical; Phase 5 Stage 8 captured the quota refusal by tail; rerun needs dashboard-confirmed headroom and fresh approval |
| Hyperdrive integration excluded | Owner decision | Binding and helper exist; end-to-end live proof is not on the roadmap |
| No allocation-rate measurement | Evidence gap | No memory claim is made in either direction |

## How to measure honestly

If you benchmark Still against your own code, follow the protocol the
project uses: write a semantics-equivalent twin (same routes, same storage
operations, same notifications), run the differential gate first, then
paired ABBA trials with distributions and intervals, retain every sample,
and label the rig. Pin the same wrangler binary for all arms (a local
versus global version mismatch produced a spurious ~10 ms difference in an
earlier session), boot each arm from a fresh app copy and state directory,
and give each concurrent `wrangler dev` its own inspector port (9229
collides). Claims that survive that protocol are the only ones in this
document marked proven. The scripts in `scripts/paired-bench.mjs`,
`scripts/perf-gate.mjs`, and `scripts/bench-counting/` (via the e2e and
benchmark scripts) are the reusable pieces.
