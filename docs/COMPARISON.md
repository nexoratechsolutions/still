# Still — honest head-to-head comparison

Date: 2026-12-12. Contenders: **Still**, **default hand-rolled TS/JS on
Cloudflare** (two sub-variants where they differ: naive cron+KV polling vs
a competent Durable Object with deadline alarms — represented locally by
`bench-default/index.js`), **Penelope**, **Temporal / Cloudflare
Workflows**, **Rust Workers** (hand-rolled on DOs; qualitative where not
measured).

Evidence tags as in [RESEARCH.md](RESEARCH.md): `[ML]` measured locally
(this machine) · `[DOC]` primary documentation · `[3P]` third-party
reported · `[PROJ]` projected arithmetic under stated assumptions ·
`[ANEC]` anecdote. Untagged cells are qualitative judgements *from*
tagged evidence in RESEARCH.md — read claims there before quoting cells.

## Method and scenarios

Local numbers are from `comparison-results.json` (regenerate:
`npm run bench`), `scripts/latency-compare.sh` (workerd loopback, 20
curls per arm, median), and the main agent's same-rig measurements.
Engine microbenchmarks run under Node with an in-memory store and fake
clock — absolute µs will differ on the edge; counts and ratios are the
claim. Three quota scenarios (exact counting over 30 days / per day):

- **S1 Deadline reminders:** one invoice, reminders at due−3d, due, due+7d.
- **S2 Silence watch:** ping every 1 min for 30 days (43,200 pings), alert
  after 10 min silence.
- **S3 Hot counter:** 10,000 sets/day to a single coalescible counter key.

| Scenario | Hand-rolled (cron polling / naïve KV) | Still | Penelope | Temporal / CF Workflows |
|---|---|---|---|---|
| S1 invocations / 30d | 43,200 one-minute polls `[PROJ]` | **3 alarms** `[PROJ/ML semantics]` | 1 pause + 1 external resume per wait; cost of the external scheduler uncounted `[DOC model]` | 1 sleep-to-deadline per reminder `[DOC]` — comparable on this axis |
| S2 checker invocations / 30d | 43,200 sweeps + 43,200 pings = 86,400 `[PROJ]` | **0 sweeps**; 43,200 pings only `[PROJ]` | If modelled as `wait_for`+resume per ping: 43,200 × ~35 ms Node boot ≈ **1,512 s boot overhead** `[PROJ]` | Signal/activity per ping + replay per resume `[DOC model]`; count depends on modelling |
| S3 writes / day | 10,000 KV writes — **10× the 1,000/day free limit** `[DOC quota]` | **24** sink writes with hourly-flush batcher config in the harness `[ML sim; see caveat]` | n/a (local files; hosted writes are operator's problem) `[PROJ]` | n/a (state in platform store; step billing instead — see below) |

Caveat on S3: the `24` comes from `scripts/compare.mjs` simulating one
key with `maxBatch=10,000`, 1 h flush interval. The shipped
`WriteBatcher` defaults (`maxBatch=100`, 60 s) would flush more often;
crash-before-flush loses buffered entries by design
(`src/runtime/engine.ts:600-605`) `[ML]`. The claim is *"coalescing is
available and counted"*, not *"24 unconditionally"*.

CF Workflows quota note: sleeps/event-waits count as billable steps
(500k steps/month included on Paid, then $0.80/100k; Free 3,000 steps/day)
`[DOC changelog]`. Per-ping signalling into a Workflow is therefore a
metered design in a way a DO ping is not `[PROJ from DOC]`.

## Measured-locally table (the only hard numbers here)

| Metric | Still | Hand-written JS DO | Penelope |
|---|---|---|---|
| Ping event engine cost | **0.29 µs/event** after optimization rounds (20k×5, perf-audit harness); first version measured 0.89 µs `[ML]` | — (same storage ops; see latency row) | — |
| Alarm no-op | **0.14 µs/call** `[ML]` | — | — |
| Derived memoisation | 1 computation / 3 reads; 21 → 41 after tick `[ML]` | hand-rolled equivalent is on the author | bytecode VM `fib(20)` ≈ 16–19 ms `[ML main-agent rig]` |
| CLI check (median, RSS) | **29.7 ms, 47.6 MB** (47,648 KB, 3 runs) `[ML]` | n/a | **41.1 ms, 57.3 MB** (57,356 KB, 3 runs) `[ML]` |
| workerd ping latency, loopback median of 20 curls | **6.226 ms / 6.549 ms** (two post-RPC runs) `[ML]`; fetch-based path measured 8.807 ms earlier `[ML]` | **9.319 ms / 10.853 ms** same runs; 8.776 ms earlier `[ML]` — Still's generated DO-RPC path + background alarm sync won ~30–40% in the later runs; loopback floor still dominates absolute values | n/a (Node process per run: boot ~35–47 ms `[ML]`) |
| HTTP bench 200 sequential curls (`scripts/http-bench.sh`) | cold first ping 13.7–18.4 ms across runs; warm **p50 5.85–6.17 ms, p95 7.6–8.3 ms, p99 10.6–12.5 ms**; parallel 242–249 req/s `[ML]` | cold 8.5–9.0 ms; warm p50 7.8–8.2 ms, p95 8.8–9.9 ms, p99 11.4–14.0 ms; parallel 236–246 req/s `[ML]` — Still warm latency/throughput wins; Still *cold* loses locally (bigger bundle parse + DO init vs 1.5KB hand-written; edge V8 snapshots narrow this in prod, unmeasured here) | — |
| Cold boots, log-ready protocol, median of 5 (`scripts/cold-bench.sh`) | root-first 6.8 ms, first ping 14.5 ms (DO wake is the big stage); lite variant cold median 16.8 ms vs full 17.7 ms, gzip 17.69 vs 20.72 KiB `[ML]` | root 7.7 ms, first ping 8.7 ms `[ML]` | — |
| Sustained 60s @25 concurrent, same DO instance (`scripts/sustained-load.sh`) | **258 req/s, 0 errors, windows 243→267 req/s (stable/rising), p50 89ms p95 140ms** `[ML local]` | **308 req/s, 0 errors, windows 315→296, p50 79ms p95 96ms** `[ML local]` — Still trails ~16% on single-DO concurrent throughput locally; workerd RSS growth simulator-inherent (both ~140→560MB) | — |
| Production edge via temporary preview account (`wrangler deploy --temporary`, sentinel) | **Worker Startup Time 6ms** (wrangler-reported); from this VPS: root cold 181ms, first ping 155ms, warm20 p50 64ms/p95 161ms — RTT-dominated, NOT directly comparable to loopback rows above `[ML preview-account]` | not measured on preview account | Rust cold p50 20.9ms in third-party workerd bench `[3P]` |
| Production edge, **real account** (2026-12-12; sentinel + vec-probe via `scripts/deploy-sentinel.sh` / `deploy-vectorize.sh`) | **Worker Startup Time 4ms** (sentinel) / **5ms** (vec-probe), wrangler-reported. From this VPS, sequential n=30: DO ping (POST event) **p50 64.8ms / p95 80.4ms**; DO state GET **p50 43.8ms / p95 62.5ms**; cold first ping 46.8ms — all RTT-dominated (~25–40ms network floor from this host) `[ML production]` | Plain-JS fetch endpoint, same rig/host/minutes: **p50 38.3–38.4ms**, p95 72–152ms (n=30×2), bundle 0.16KiB. Still's DO stub + RPC + engine + storage-flush path adds ~25ms p50 over a bare fetch handler at this distance; p95 overlaps within noise `[ML production]` | — |
| Production sustained 60s interleaved (`scripts/bench-prod-sustained.py`, 20 threads alternating arms, single DO instance each, 2026-12-13) | Budget-free bench build: **214.2 req/s, p50 36.6ms / p95 49.5ms / p99 68.1ms, 0 errors** `[ML production]` | JS DO baseline: **214.3 req/s, p50 51.0ms / p95 70.0ms / p99 84.5ms, 0 errors** — identical throughput, Still latency lower this run (single-machine network variance applies; treat as parity-throughput, latency edge indicative not proven) `[ML production]`. Note: the sentinel's own 1500/day budget capped its arm at 1,474 ok + 429s in an earlier run — budget enforcement observed live in production `[ML production]` | — |
| Production cold first-ping after redeploy ×3 (2026-12-13) | first ping 67–81ms; wrangler **Startup Time 4–8ms** `[ML production]` | first ping 69–89ms; wrangler reports no Startup line for the 0.66KiB worker `[ML production]` — parity within RTT noise | — |
| Production DO-vs-DO ping, interleaved round-robin n=30 same rig (2026-12-12) | Still DO ping **p50 58.7ms / p95 77.4ms**; state GET p50 42.5ms `[ML production]` | Hand-written JS DO (`bench-default`: put+setAlarm per ping, same instance) ping **p50 57.5ms / p95 80.4ms**; state GET p50 44.9ms — **parity within noise** (Δ≈1ms). The earlier 64.8-vs-38ms gap compared Still-DO vs a bare fetch handler (no DO hop); the DO hop itself costs ~20ms at this distance for both `[ML production]` | — |
| Live Cache API (production) | Probe worker on custom domain `still-cache.irlify.de5.net`: put+match round-trip **hit=1** (`scripts/deploy-cache.sh`, rc=0); fresh-record DNS lagged in the local resolver (1.1.1.1 answered immediately — script falls back to `--resolve`) `[ML production]` | n/a | — |
| Streaming body ingest, local loopback warm median (`scripts/bench-stream.sh`) | 64KiB ~8.6ms, 1MiB **11.5/10.9ms**, 4MiB **21.9/19.9ms** (two runs, after large-body stream-through) `[ML]` | Competent JS DO (`bench-stream-js`: `request.text()` + put + setAlarm): 64KiB 9.2ms, 1MiB **10.7/10.2ms**, 4MiB **18.6/18.8ms** — parity ≤1MiB; at 4MiB Still was +39% before the fix (RPC string transfer), now +6–17% (generated worker streams bodies >256KiB straight into the DO via fetch, no collect+serialize copy). No zero-copy advantage claimed: both materialize text (semantics require it; collector is chunk-array + single decode with hard cap). Small-payload latency unchanged (RPC path retained; latency-compare Still 6.4ms vs JS 7.8ms median). Prod: Startup 4ms post-change, 1MiB ping median 86ms RTT-dominated `[ML]` | — |
| Cold first-ping, local dev simulator (median of 5 fresh boots, current runtime) | **14.8ms** `[ML]` | **11.7ms** JS DO `[ML]` — local gap is bundle re-evaluation in dev isolates; production Startup (snapshot restore) measured 4ms Still vs not-reported for the 0.66KiB JS baseline (wrangler prints no line at that size) `[ML production]` | — |
| Sustained throughput refresh, local 30s @25-concurrent same-instance | **322.8 req/s, 0 errors**, p50 75.3ms `[ML]` | **309.5 req/s, 0 errors**, p50 77.6ms `[ML]` — parity/slight Still edge this run; historical 60s run showed 258 vs 308 (−16%) — regime variance across runs documented, neither run hidden | — |
| Live Vectorize (production) | Index `still-vec-probe` (32d, cosine) provisioned by script; upsert+query smoke **PASS** (`hits=1`; instrumented build confirmed `getByIds=1, matches=1`). Fresh-index propagation lag measured at ~minutes: first queries return 0 matches while upserts succeed — deploy script retries ~90s and documents this `[ML production]` | n/a | — |
| Binding round-trips on local workerd (`e2e-bindings-live.sh`, state proof) | KV `kvVal=42`, R2 `r2Ok=1`, D1 `d1Rows=1`, Analytics accepted, Hyperdrive `pgOk=1` + real SQL via `pg` driver against local Postgres (`pgRows=77`), service-binding self-fetch `svcOk=1`, Cache API put+match `cacheHit=1`; Vectorize `hits=-2` (no local simulation — documented limitation) `[ML]` | n/a | — |
| Bundle, minified JS | **9,903 B** generated+runtime `[ML main-agent]` | **1,061 B** minimal `[ML main-agent]` — **default wins ≈9×** | dist JS total 203,927 B `[ML]` |
| Trivial snapshot/state size | actor state = a few DO storage keys `[ML design]` | same shape | **329 B** `.penz` `[ML]` |
| Slicer (CPU-budget chunking) | Library: 200k items, 40 chunks, max chunk 0.189 ms `[ML]`; declaration `slice N run hook`: alarm-driven chunks with 16-item checkpoints + AIMD growth `[ML tests]`; `via workflow` backend: `step.do` per chunk, e2e completes 250 items in steps [100,125,25] `[ML workerd]`; A/B 10k items: DO 29 invocations vs WF 29 steps `[ML local]` | hand-rolled equivalent | — |

Production caveats (real-account rows above): measurements are from a
single VPS over the public internet — network RTT swamps engine CPU
(0.29µs) and most platform deltas, so treat p50 gaps <~30ms as
unresolved at this distance. Worker Startup Time is the platform's own
reported figure and is the comparable cold-start number: 4–5ms for
Still's full generated bundles (78–85KiB) on production isolates with
startup snapshots, vs 6ms on the earlier temporary-account deploy.
Still production-unproven: Hyperdrive→origin-DB wire path (needs a
Cloudflare-reachable origin; turnkey `scripts/deploy-hyperdrive.sh`
ready — real mode exits 4 until an origin is supplied, verified).
Cache API is now production-proven via custom domain (above); it
remains unavailable on `workers.dev` by platform design.

## Composed fleet head-to-head (2026-12-13)

`examples/fleet-watchdog.still` (Still) vs `bench-fleet-ts/` (hand-written
JS equivalent: per-instance DOs, manual push journal + aggregate,
manual intent journal + consumer seen-set). Identical driver scenario
(`scripts/fleet-driver.py`): 20 sensors × (2 readings + ping alert),
1 duplicate alert, poll aggregate + alerter state. Both asserted exact
aggregate (sum 4040, count 20, mean/max/min 202) and exactly 20 alerts.

| Rig | Still wall | TS wall | Driver requests | Correct |
|---|---|---|---|---|
| Local workerd (`bench-fleet-compare.sh local`) | ~1.09s | ~1.28s (ratio 1.17) | 63 = 63 | both ✓ |
| Production workers.dev (fresh names+queues per run, deleted after) | ~12.2s | 17.2s (ratio 1.41) | 63-ish both | both ✓ |

Wall time is dominated by HTTP/queue latency from this VPS (identical
scenario shape); the TS equivalent is competently written and matches
semantics — Still's edge here is **generated correctness + code volume**
(~20-line declaration vs ~180-line hand-wired app), not raw speed.
Against the *other* common TS pattern (fan-out reads per query), the
aggregate workload bench (`scripts/bench-aggregate-workload.mjs`,
N=200, 2,000 events at 5% change rate, 200 queries) measures **80× fewer
RPC invocations** (499 vs 40,000) with identical final mean; a hand-rolled
push implementation matches Still's op counts by construction (same
semantics) at similar CPU (query compute ~34µs at N=200 shipped core).

Crash-boundary matrix (`scripts/bench-durable-fx-boundaries.mjs`, 24
checks, shipped DurableFx/Engine): crash before send, after send,
mid-replay, slice-checkpoint replay — dup-processed=0/lost=0 in all
keyed paths; consumer pre-commit crash duplicates *external* effects
(attempts=2, committed=1: documented ceiling); unkeyed re-execution
duplicates (documented ship rule). Certificate proof
(`scripts/bench-cert-proof.mjs`): fits/over/unbounded verdicts correct;
adversarial sim worst-day alarms 483 ≤ bound 966; runtime budget gate
rejects event #6 at requests=5/day (guarantee enforced, not estimated).

Wasm-kernel experiment (rejected): AssemblyScript kernels for derived
expressions measured ~10× faster eval locally (64-input: 0.56µs vs
4.02µs interpreter) and correct end-to-end on workerd, but GET-after-ping
latency was identical (4.24ms kernel vs 4.20ms interpreter, 30-run
medians) — eval is ~1µs of a 4ms request at realistic graph sizes.
Generation was reverted; revisit only for profiled ≳1000-node graphs.

DO-wake stage split (in-workerd trace, 5 cold boots): worker isolate
(root) 7.0ms → first ping 12.5ms; inside the DO, ctor→init ~1ms,
init→sync ~0ms, first event ~0–1ms — the remaining ~4ms is simulator
isolate spawn before the constructor, not engine work `[ML]`.

Cold-wake syncAlarm diet: removed the redundant `getAlarm()` read
(blob-seeded alarm time + idempotent set/delete). Local cold medians
unchanged within noise (lite 15.8→~15.3ms, full 15.2→14.5ms, 7–9 boots);
kept as a structural one-op saving per sync, not a measured latency win.

Lazy DO-shell experiment (rejected): thin shell classes + dynamic-import
impl measured root 6.7ms / ping 12.7ms staged vs eager 7.1/11.5ms —
no repeatable win locally (single-file bundle, no chunk parse deferral).

Cold-start experiment (rejected): lazy-splitting bindings+AI via dynamic
`import()` measured cold median 17.4ms vs 17.7ms baseline and gzip
22.56KiB vs 20.70KiB — no local win (workerd dev parses all chunks at
startup), so the static bundle + sync `this.bindings` getter were kept.

Latency honesty: the workerd row measures loopback + platform floor, not
engine CPU (0.89 µs). The fetch-based Still path measured parity with the
hand-written baseline (8.807 vs 8.776 ms), confirming the runtime tax is
below the measurement floor. The generated Worker was then switched to the
Durable Object **RPC** fast path (no subrequest serialization) with
background alarm-sync and skipped unlimited-budget counter writes; two
reruns measured Still 6.226/6.549 ms vs baseline 9.319/10.853 ms `[ML]`.
Caveat: the baseline awaits a `setAlarm` + storage puts on every ping, so a
maximally hand-optimized baseline could reclaim part of the gap — Still's
claim is that the optimized pattern is what the compiler *generates by
default*, not that JS cannot match it with effort. Absolute edge latency
will differ; the composition (RPC + fewer platform ops) is the mechanism.

## The matrix

| Dimension | Still | Default hand-rolled TS/JS | Penelope | Temporal / CF Workflows | Rust Workers |
|---|---|---|---|---|---|
| **Expressiveness / ease** | Best-in-class for its niche: silence + deadline+proof expectations and budgets are 2-line declarations with compile-time cross-checks `[ML examples/sentinel.still]`. Poor outside it: no general control flow beyond handlers/derived; escape hatch is sync subclass hooks `[ML]` | **Wins on generality**: arbitrary TS, any library, direct platform APIs `[DOC]` | **Wins on stackful generality**: pause *anywhere* mid-expression, fork futures, live-edit resume `[DOC]` | **Wins on orchestration generality**: activities, signals, children, sagas/rollback `[DOC]` | Arbitrary Rust; beware Wasm-crate ecosystem gaps (no tokio/threads) `[3P]` |
| **Per-event CPU** | 0.29 µs ping engine-local `[ML]`; 2 storage writes/event steady-state (state+meta; budget counters buffered), zero reads `[ML]` | Comparable for the competent DO baseline (same storage-shaped work); naive KV polling burns a full invocation per sweep `[PROJ]` | VM/JIT per process; boot 35–47 ms dominates any wait-per-event modelling `[ML/PROJ]` | Replay re-executes workflow code to the wait point per resume `[DOC]` — CPU grows with history length `[PROJ]` | **Projected win for sustained numeric kernels** (near-native Wasm loops); unmeasured here `[PROJ]` — see Rust note |
| **Invocations / quota usage** | S1: 3 vs 43,200 `[PROJ]`; S2: zero sweeps `[PROJ]`; per-actor daily budgets declared + writes/requests enforced, neurons hard-gated for AI parse/hooks `[ML]` | Cron/naïve variants blow free quotas exactly as tabled (43,200 polls; 10,000 KV writes vs 1,000 limit) `[PROJ/DOC]`; competent DO-alarm variant matches Still's counts — by hand | External scheduler timed resumes not metered by the language; process spawns are the operator's quota [DOC model] | Durable sleeps avoid polling `[DOC]`; but steps are billed units (Free 3,000/day) `[DOC]` | Same DO/cron quota arithmetic as TS if hand-rolled the same way `[PROJ]`; no budget vocabulary included `[DOC]` |
| **Writes** | Hot-path state writes go straight to DO storage `[ML]`; coalescing batcher available for counters (24/day in harness config) `[ML caveat above]` | Naïve: 1 write/event (S3 blow-up) `[PROJ]`; competent: author chooses batching — nothing prompts it | Snapshot write per pause (329 B trivial) `[ML]`; log-structured effects | Event History appends per step/signal `[DOC]` | Same choices as JS, by hand `[PROJ]` |
| **Boot / latency** | workerd ping median 6.226–6.549 ms post-RPC vs 8.807 ms fetch-path (loopback floor) `[ML]`; CLI check 29.7 ms `[ML]` | 8.776–10.853 ms across runs `[ML]`; smallest bundle ⇒ least parse/startup `[PROJ from DOC startup model]` | Node boot 35–47 ms *per run/resume* `[ML]`; JIT removes interpreter tax, not process tax `[DOC]` | Resume = replay; cold workflow start costs step machinery `[DOC model]` | Wasm "typically larger than equivalent JS; longer to start" `[DOC]`; third-party workerd bench: Rust cold 1st-request p50 20.9 ms vs TS 13.5 ms, bundle 151 KB gz vs 1.0 KB gz `[3P SharpFlare]` — single bench, treat as illustrative |
| **Memory** | 128 MB/isolate platform cap shared by all `[DOC]`; Still caches state/metas per wake, reloads after hibernation `[ML]`; CLI RSS 47.6 MB `[ML]` | Same platform cap; hand caches are author's responsibility `[DOC]` | Snapshot holds full VM state by design `[DOC]`; CLI RSS 57.3 MB `[ML]`; dist 204 KB JS `[ML]` | History/state caps: 1 MiB/step result, 100 MB–1 GB/instance `[DOC]` | Wasm allocations count inside same 128 MB `[DOC]`; no GC, but linear-memory growth is manual `[DOC/3P]` |
| **Safety: types / memory / bounds** | Checker: duplicate/unknown fields, type-mismatched initials, derived cycles, unfed expectations, Bool/Time condition discipline, CPU>10 ms warning `[ML checker.ts]`. Runtime: writes/requests budgets enforced; neurons hard-gated for the `aiParse` fallback and `spendNeurons()` hook calls (deterministic parser spends 0); **CPU advisory only** (wall-clock approx + compile-time estimate) `[ML]` | TS types are compile-time only; runtime trusts the author for cycle-free derived graphs, fed expectations, quota math `[DOC/PROJ]` | Static type checker (example diag in docs) `[DOC]`; snapshot integrity via sha256 pin `[DOC]` | Determinism enforced by replay mismatch errors `[DOC]`; types per SDK `[DOC]` | **Wins compile-time memory safety**: ownership/borrowck, no GC, bounds-checked by construction `[DOC general Rust/Wasm]`; still must hand-roll quota/alarm logic `[PROJ]` |
| **Resilience: missed timers** | Alarm-at-deadline in-object; at-least-once, ≤6 exp-backoff retries (2 s→) `[DOC]`; fired-state persisted so redelivery doesn't renotify `[ML]`; sync self-heals on next wake `[ML]`; adapter catches alarm throws, rearms at +1s and returns (idempotent marking makes the retry safe) `[ML do.ts]` | Naïve cron version: *can fail silently* — DEV case study, 414 s silence past 300 s grace, zero scheduled invocations, fixed by self-rearming DO alarm `[ANEC]`; competent DO version matches Still if the author does the rearm math right `[PROJ]` | Pause survives process death by construction `[DOC]`; but resume depends on the *external* trigger firing — same structural hazard as cron, one level up `[PROJ from DOC model]` | Strongest general answer: timers/activities are platform records, survive crashes, replay-resume `[DOC]` | Same as competent JS DO if hand-built with alarms `[DOC model]` |
| **Multi-tenancy** | One DO instance per actor-instance name (`getByName`) `[ML compiler.ts routing]`; per-actor budget counters live in that DO `[ML]`; account quotas still shared — per-actor budgets are local enforcement, not a hard account cap `[DOC quota model]` | Author builds tenancy isolation + accounting per tenant, or shares one object's alarm across tenants and hand-rolls the schedule table `[PROJ]` | Snapshot per program/process; isolation, storage, scheduling are operator-built (distributed runtime documented, self-operated) `[DOC]` | Instances are first-class platform entities with per-instance state/step caps and account concurrency limits `[DOC]` — **strongest built-in tenancy story** | Same DO tenancy as JS; isolates shared per platform rules `[DOC]` |
| **Ecosystem maturity** | **Weakest**: v0.1, single-repo compiler+runtime, no debugger/LSP, examples are watch-shaped `[ML]` | **Strongest overall**: full TS/npm/Workers ecosystem, wrangler, miniflare, docs `[DOC]` | Young but complete-ish: 613 tests, self-hosting, DAP debugger, LSP docs in repo, VS Code extension `[DOC/ML clone]`; WASM pause admittedly unsolved `[DOC]` | Temporal: mature, multi-language SDKs `[DOC]`. CF Workflows: GA platform feature with step billing since Aug 2026 `[DOC]` | Mature Rust ecosystem; workers-rs/worker-build official path, `wasm-opt` tuning required for size `[DOC]` |

## Rust Workers — measured locally (partial) + documented

A minimal workers-rs handler was built and measured on local workerd
(`bench-rust/RESULTS.md`, this machine) `[ML]`: POST `/event/ping` →
`{"ok":true}` median **3.956 ms** (20 curls; second run 4.171 ms), boot-ready
2.5–2.7 s including warm-cache `worker-build` rerun. **Caveat:** that handler
has no Durable Object, storage, or alarm component — it is not
feature-equivalent to the Still/JS DO baselines. The feature-equivalent
Rust DO variant (storage put + `set_alarm` per ping, alarm-verified)
measured **8.419–8.567 ms** median `[ML]` — between Still's RPC path
(6.226–6.549 ms) and the fetch-based JS baseline (9.319–10.853 ms) on the
same rig: the DO hop + awaited storage ops are the cost, and Still's
generated path (RPC + background alarm sync + quantized alarm) is the
cheapest of the three measured. Bundle: pure handler 346,670 B wasm /
**129.51 KiB gzip** upload; DO variant 407,706 B wasm / **148.79 KiB gzip**,
vs Still generated bundle **15,196 B minified / 5,323 B gzip** `[ML]` —
Still is ~24–28× smaller packed. On kernels: Rust `fib(28)`
inside the handler cost ≈0.84 ms over the ping floor (HTTP-inclusive
subtraction, scaling verified fib30/32/35) vs JS `fib(28)` 3.12 ms under
Node `[ML both local, different rigs]` — Rust/Wasm wins sustained numeric
recursion by ~3–4×, and pays ~130 KB gzip + wasm init (~251 ms first-request
log line in `wrangler dev`) for the privilege `[ML]`. Cloudflare documents
the general tradeoff (Wasm typically larger/longer to start; `wasm-opt`,
LTO + `codegen-units=1` guidance; unchanged 64 MiB / 1 s startup / 128 MB /
10 ms CPU walls) `[DOC]`. Bottom line: for ~µs storage-shaped event work,
Rust's taxes buy negative value; for sustained numeric kernels inside an
invocation, Rust is the CPU winner and the only compile-time memory-safety
contender. Still's roadmap answer is a Wasm kernel only where a profiler
proves it pays (large derived graphs), never for the event shell.

## Where each rival plainly wins (no hedging)

- **Penelope wins** general-purpose waiting: pause mid-expression with
  the stack intact, fork a paused future, edit-and-resume, time-travel
  debugging, self-hosting. Still cannot pause inside an expression, has
  no debugger/LSP, and its "continuation" is only what you declared as
  state `[DOC/ML]`.
- **Default TS/JS wins** on day one for anything off-script: arbitrary
  escape (Still's `run` hook is sync, subclass-level, v1 `[ML]`), ≈9×
  smaller bundle (1,061 B vs 9,903 B `[ML]`), the whole npm/platform
  ecosystem, and a competent author can match Still's alarm counts by
  hand — the generated RPC path measured faster than this fetch-based
  baseline, but an RPC-using hand-written DO could match it `[ML]`.
  Still's edge is only that competent-and-checked-on-every-path is the
  *default* rather than the *achievement*.
- **Temporal / CF Workflows wins** long multi-step orchestrations with
  retries, signals, child workflows and saga rollback, plus platform-run
  tenancy (`[DOC]`). If your program is a workflow, write a workflow.
- **Rust wins** sustained CPU-bound kernels (measured fib(28) ≈0.84 ms
  kernel vs JS 3.12 ms local `[ML]`) and compile-time memory safety
  `[DOC]`, and loses on bundle/startup for watch-shaped work (129.5 KiB
  gzip vs Still 5.3 KiB gzip `[ML]`; pure-handler latency lead does not
  survive feature-equivalence — see Rust section).
- **Spore-style cost types** (RESEARCH §2) win formal bounds where they
  verify `[DOC]`; Still's CPU budget is advisory (its neurons/writes/
  requests budgets are hard runtime gates) `[ML]` — do not cite Still as
  "proven to fit" on CPU.

## Bottom line

Pick Still when the program is *mostly waiting with obligations* —
silence watches, deadline+proof reminders, escalations — and the binding
constraint is invocations/writes/day on Cloudflare's free tiers: there,
3 alarms beat 43,200 polls `[PROJ]`, 24 coalesced writes beat 10,000
against a 1,000 limit `[ML sim/DOC]`, and the checker catches unfed
expectations before deploy `[ML]`. Pick the rivals above for everything
their wins describe. Evidence for every clause: RESEARCH.md.
