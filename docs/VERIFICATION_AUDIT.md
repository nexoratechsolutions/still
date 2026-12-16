# Still — independent verification audit (2026-12-13)

Skeptical re-verification of every meaningful change in the repository.
Method: read the code and generated output directly, re-run the full
pipeline from a cleaned tree, re-run every proof bench, probe production
APIs live, and scan for secrets/residue. Prior summaries (PROGRESS.md,
COMPARISON.md, agent reports) were treated as hypotheses. Classifications:
**PROVEN** (independently reproduced here), **PARTIALLY PROVEN** (works,
evidence/coverage incomplete), **UNPROVEN** (claimed, not adequately
demonstrated), **FAILED** (incorrect/contradicted), **NOT APPLICABLE**
(intentionally excluded).

## Verification commands run (this audit)

| Command | Result |
|---|---|
| `rm -rf dist e2e-* prod-* bench-fleet-still; bash scripts/verify.sh` (clean tree) | **rc=0**, 147 tests pass at that point (149 after audit-added tests), 0 failures, all e2e suites + proof benches + deploy dry-runs |
| `node scripts/bench-durable-fx-boundaries.mjs` | exit 0, 24/24 checks (identical to prior run) |
| `node scripts/bench-durable-fx.mjs` | crash: naive dup=48, DurableFx dup=0/lost=0 @2 sets/effect, hand-rolled 3 (identical) |
| `node scripts/bench-aggregate-workload.mjs` | Still 499 RPCs vs fan-out 40,000 (80.16×), all models mean-equal 202.945 |
| `node scripts/bench-cert-proof.mjs` | exit 0; sim worst-day alarms 483 ≤ bound 966 |
| `bash scripts/latency-compare.sh` | Still median 6.06ms vs JS 7.53ms (prior: 6.4 vs 7.8 — consistent) |
| `bash scripts/cold-bench.sh` ×3 runs | Still 14.2ms vs JS 11.7ms median (prior 14.8 vs 11.7 — consistent) |
| Production API inventory (scripts/queues/tunnels/hyperdrive/vectorize) | scripts = sentinel/vec/cache probes only; queues []; tunnels []; hyperdrive []; vectorize index `still-vec-probe` present (wrangler list) |
| Production probes (curl) | sentinel state ✓, vec `hits=1` ✓, cache custom-domain root 200 ✓ |
| Secrets grep (tracked files) | no literal tokens/keys; only token-*reading* code; one documented local-test PG password in e2e script (see findings) |
| Tunnel/DNS/process | no cloudflared process; dig @1.1.1.1 pg.* empty; no tunnel object |

## Change inventory (grouped by commit; hashes abbreviated)

| Commits | Change | Class | Evidence / limits |
|---|---|---|---|
| `0699d02` | Phase 1: lexer/parser/checker/codegen/CLI, engine + DO adapter, blob row diet, examples, local e2e | PARTIALLY PROVEN | Suite-covered; see limitations (CPU advisory, div-zero states) |
| `966d895` | Slice checkpoint+AIMD (payload-once+cursor), bindings, auth, coalescing, hardening | PROVEN (local) | Unit+fuzz+workerd e2e in verify |
| `119b2f2`, `8a7c81c`, `4a62316` | Vectorize/Hyperdrive/Workflows/Assets/Streams/KV/R2/D1/Analytics helpers; live local round-trips | PARTIALLY PROVEN | Local workerd proofs (`pgRows=77` etc.); production: Vectorize ✓ (below), Hyperdrive N/A (descoped) |
| `edf174c` | Phi-accrual silence (opt-in syntax) | PARTIALLY PROVEN | Soak sims (phi(2,4) recommended); no prod phi actor |
| `0630717` | Slice via-workflow backend (`step.do` chunks) | PROVEN (local) | e2e completes; completion write-back is a documented v1 limit (PARTIAL) |
| `571f323`, `e4e01e2`, `a016ca4`, `33e8806`, `6baea40`, `7adb22a`, `8afebeb`, `bc02d7f`, `da5168d` | Lite variants, startup/cold profiles, email cap, lazy-split experiments (reverted), DLQ local proof, syncAlarm diet, Cache/service round-trips local, cold trace | PROVEN as measurements; experiments correctly reverted | Cold local regime only; prod Startup measured separately |
| `e20aa8e`, `8c91bde` | P0 fixes (hook promise discard, cold-wake alarm loss), queue ack/retry+DLQ semantics, sendBatch wrapping, SerialChain | PROVEN | Regression tests + queue e2e in verify |
| `8523256`, `7255baa` | Team-round perf fixes (prune cache, dead aiParse branch, O(1) via-slice); specialization prototype measured, full variant matrix deferred | PROVEN (landed subset); specialization full matrix UNPROVEN-by-design (deferred with data: −75% bundle, sub-ms e2e) | `docs/PROTO-SPECIALIZE.md` |
| `549a177` | Exact budget counters across wakes; slice supersession notices; div-zero warnings | PROVEN | Unit regression (exhausted stays exhausted after wake) |
| `36cb66c` | One-command Vectorize deploy (provision→deploy→smoke) | PROVEN | Dry-run + auth gate verified; executed live in `d546267` |
| `5a95b17` | Hybrid strategy doc (JS/Wasm/Containers matrix) | PROVEN as decision record | Containers generation deferred (3 verified blockers: exports-vs-migrations, no Docker, Paid beta) — PARTIALLY PROVEN (documented, not implemented) |
| `cab4fc5` | Durable webhook replay (seq+cursor+in-flight dedupe); incremental prototype rejected | PROVEN (webhook e2e in verify); incremental push rejection PROVEN-by-benchmark | `PROTO-INCREMENTAL` adoption criterion unmet |
| `cc85e8f` | Webhook replay scan diet (1000→0 rows/event steady state) | PROVEN | `bench-notif-scan.mjs` + e2e unchanged |
| `d546267` | Production deploy: live Vectorize PASS (dims [32,1536] rule, propagation lag), sentinel prod (Startup 4ms) | PROVEN | Script output rc=0; index present today |
| `e3c9d9a` | Prod DO parity interleaved; Cache API live PASS (custom domain); Hyperdrive turnkey script (exit-4 gate) | PROVEN (parity, cache); Hyperdrive script gates PROVEN, proof itself N/A | See production table below |
| `59e190d` | **Durable queue effects**: DurableFx intent journal, fx envelope, consumer seen-window dedupe, slice/notif auto-keys, chargeWrites | PROVEN within documented guarantees | Boundary matrix below; bundle +~8KiB in bindings variants |
| `76d63c4` | **Cost certificates**: `src/cert.ts`, `still cert`, `certificate.json`, checker warnings | PARTIALLY PROVEN | Sound in sims; tight only where labeled certified (see §Certificates) |
| `23e9642` | **Cross-actor aggregates**: grammar, engine pending, AggregateWatch companion, `/aggregate/` route | PARTIALLY PROVEN | E2E local+prod correct; idle-prune alarm path unit-only (core), no prod idle test |
| `2a3c88b` | Proof benches (fx boundaries, aggregate workload, cert proof) + TS fleet equivalent + compare scripts | PROVEN as harnesses | Baselines are harness-local models except fleet TS app (real DO code) |
| `69771ce` | Large-body stream-through (>256KiB fetch path) | PROVEN (local + prod smoke) | Chunked bodies w/o Content-Length keep RPC path |
| `4829c49`, `ade84a5` | Streaming/cold/sustained measurement rounds | PROVEN as measurements (parity findings; historical variance retained) | — |
| `e5a2e92`, `78cd68b`, `7c05269`, `a9fd58f` | Tunnel teardown + Hyperdrive descope records | PROVEN (verified absent) | Hyperdrive: **NOT APPLICABLE** (owner descope) |

## Durable effects — guarantee audit

Implementation inspected: `src/runtime/effects.ts`, `do-base.ts` replay/dedupe
wiring, `engine.ts` slice `workKey` + `chargeWrites`, compiler queue handler.

| Boundary | Guarantee (measured) | Class |
|---|---|---|
| Crash before intent persist | Nothing recorded → effect never sent (caller must not assume). Guarantee starts at intent persist. | PROVEN (by construction; S1 covers persist→send) |
| After intent, before platform send | Replay sends journaled body (S1: sends=1, dup=0, lost=0) | PROVEN |
| After platform send, before done-mark | Identical fx resent; consumer dedupes (S2) | PROVEN |
| During retry/replay | Mid-replay kill → whole pending set resends, dedupe absorbs (S3) | PROVEN |
| During recovery (slice checkpoint replay) | Auto-key prevents platform resends for done items; ≤chunkSize resends of identical fx deduped (S7) | PROVEN |
| Consumer crash pre-commit | Committed state atomic with seen-mark (jobs=1); **external effects duplicate** (attempts=2) — ceiling, not a bug | PROVEN (documented ceiling) |
| Duplicate delivery / consumer restart | Deduped (unit + S2/S3 passes) | PROVEN |
| Unkeyed producer re-execution | Duplicates (S5 dup=1/job) — documented ship rule | PROVEN negative |
| `sendBatch` crash/dedupe | **Was untested**; audit-added unit test passes (batch replay same fxes, keyed no-resend, consumer dedupe to 2 jobs) | PROVEN (new test) |

Terminology: delivery is **at-least-once**; handler *processing* is
**effectively-once within the 1,024-id seen/done windows** for keyed sends;
it is never exactly-once, and wording everywhere matches that. **PROVEN**
within stated bounds.

## Aggregates — correctness/efficiency audit

- Equivalence: Still vs fan-out vs hand-push final means identical (202.945)
  in `bench-aggregate-workload.mjs`; membership = first-wake registration
  (bench initially omitted it — modeling bug found and fixed in the bench,
  not the runtime).
- Duplicate/stale/remove/idle-prune: core unit-tested (tombstone blocks
  lagging dup; prune subtracts). Companion alarm-driven idle prune is
  **unit-only** (core), not e2e-exercised — PARTIALLY PROVEN.
- Concurrent updates: per-member seq from single-writer DO + SerialChain;
  companion apply is serialized per companion DO. No cross-member ordering
  needed (absolute values). Sound by construction; not adversarially
  fuzzed across instances — PARTIALLY PROVEN.
- Efficiency: 80× RPC reduction is **vs fan-out only**. Vs competent
  hand-rolled push: identical op counts (499 RPCs, 299 puts both) —
  advantage is generated code, not ops. Query compute O(N) shipped core
  ~34µs @N=200 (measured); hand model O(1)-maintained sums exist but
  max/min still need scans — not measured head-to-head at scale.
- Sharding: none in v1 (single companion; ~415 applied pushes/s ceiling
  measured locally in prototype). Documented v2. PARTIALLY PROVEN.

## Cost certificates — math/operational audit

- Certified (sound + tight in 30d adversarial sims, spot-reproduced here):
  accepted events, interval/slice alarm counts (966 vs 958 worst-day;
  sim rerun 483 ≤ 966 on 179s-cadence pattern), member invocations,
  slice AIMD chunk counts (exact replication), charged-neuron cap.
- Conservative (sound, loose ≤2.6×): rows written/read, notifications,
  deadline-alarm component (8× on Invoice sim). Labeled
  `conservativeMetrics` in output — verified present.
- Cannot prove (declared per-actor conditions): hook-driven writes/sends
  (incl. fx journal rows), true billed neurons (estimate gate ≠ metering),
  flood/rejected attempts (bill outside admitted-load bound), slice
  bounds if hooks throw (F1).
- Runtime enforcement verified: requests gate rejects event #6 at 5/day;
  writes gate throws; prod sentinel 429 observed live after cap.
- Audit fix applied this round: aggregate companion traffic now modeled
  (was silently excluded); queue fx-row exclusion declared.
- Classification: **PARTIALLY PROVEN** — guarantees are conditional and
  labeled; the label discipline is the product. No metric found to exceed
  its bound under admitted load in any sim/test run observed.

## Performance claims — reproduction

| Claim (prior) | Reproduced here | Verdict |
|---|---|---|
| Local ping latency Still < JS | 6.06 vs 7.53ms median (prior 6.4/7.8) | PROVEN (local regime) |
| Local cold first-ping Still > JS | 14.2 vs 11.7ms (prior 14.8/11.7) | PROVEN (local dev regime; prod differs) |
| Streaming parity ≤1MiB, +39% @4MiB pre-fix → near parity post-fix | bench-stream two runs post-fix: 4MiB 21.9/19.9 vs JS 18.6/18.8 | PROVEN |
| Sustained parity (latest) | 30s local: 322.8 vs 309.5 req/s; 60s prod interleaved: 214.2 vs 214.3 req/s | PROVEN parity; historical −16% retained as variance |
| Prod DO ping parity | 58.7 vs 57.5ms p50 interleaved n=30 | PROVEN |
| Prod cold parity | first-ping 67–81 vs 69–89ms ×3 redeploys | PROVEN (RTT-dominated) |
| Bundle sizes | vec-probe dry-run 90.71KiB/22.17KiB gzip current (was 78.24/19.47 pre-effects; +effects+aggregate code) | PROVEN (regression accepted & documented) |
| Quota scenarios (30d: 3 vs 43,200 alarms; batched writes) | sims in verify (`scripts/compare.mjs` quota scenarios) | PROVEN (simulation) |
| Memory/allocations | **UNPROVEN** beyond RSS observations in sustained harness (simulator-inherent growth both arms) | UNPROVEN — no allocation-level claim made |

## Production integrations — evidence audit

| Integration | Deployment ≠ integration test? | Verdict |
|---|---|---|
| Sentinel worker | Deployed + ping/state exercised live; alarm *firing* in prod not waited out (10m silence) — local e2e proves alarm path | PARTIALLY PROVEN |
| Vectorize | Deployed + live upsert/query smoke `hits=1`, index present today via wrangler list | PROVEN |
| Cache API | Deployed on custom domain + put/match `hit=1` live | PROVEN |
| Fleet compare (prod) | Both apps deployed, driver asserted exact aggregate+alerts, then deleted (verified absent) | PROVEN |
| Hyperdrive | Never provisioned | **NOT APPLICABLE** (owner descope) |
| KV/R2/D1/Analytics/Queues/Workflows (prod) | Local workerd proofs only; prod queue delivery proven via fleet compare (alerts processed) | PARTIALLY PROVEN (queues PROVEN via fleet; others local-only) |

## Compiler / generated-code audit (`/tmp/audit-fleet` build inspected)

- Generated: 135-line actors.ts + 142-line index.ts for fleet app; configs
  embedded as JSON; companion classes generated only when declared.
- Dispatch: RPC fast path (small) + fetch stream-through (>256KiB) +
  fetch fallback; SerialChain serialization; drainHooks await;
  routesCache for actor namespaces. Allocations per event: result object,
  notifications array (empty when none), blob Map mutate-in-place.
- Dead weight found: `ai` binding always emitted (documented opt-out in
  config comment); area route emitted unconditionally (~8 lines, 404s
  cleanly when unused); `handleAreaPing` stub references AREA_EVENTS={}
  when no area actors (harmless). Minor, documented here not fixed
  (churn > benefit).
- Semantics preservation: stream-through branch replicates area-ping
  side-effect; RPC path unchanged for ≤256KiB (latency-compare identical).

## Repository / operational integrity

- Working tree clean at audit start (after removing gitignored generated
  apps for the clean verify run; verify regenerated its own).
- No literal secrets in tracked files (grep clean except token-*reading*
  code). One known stale local-test credential: `stilltest` default in
  `scripts/e2e-bindings-live.sh` — test-only for a local PG whose password
  was rotated during tunnel teardown, so the default no longer works
  against this VPS (env override exists). Documented limitation.
- Production residue: scripts = sentinel/vec/cache probes only; queues [];
  tunnels []; hyperdrive []; vectorize index = `still-vec-probe` only.
  No bench workers running/resident. No tunnel process.
- Scripts that could spend: deploy-*.sh gates verified (auth exit 3 /
  origin exit 4 paths probed); no script auto-provisions paid resources.

## Findings ranked (severity)

1. **(Fixed in audit round)** Certifier silently excluded aggregate
   companion traffic from bounds — now modeled + tested (prior round
   `54eb065`; re-verified here).
2. **(Fixed in audit round)** `sendBatch` durable path had zero tests —
   added (crash replay + keyed dedupe + consumer dedupe) passing.
3. **(Methodology, fixed)** Bench contamination: shared queue names and
   persisted DO state across runs produced false prod results twice;
   methodology now run-scoped names/queues + API-ordered cleanup.
4. **(Documented)** Queue-rename silent unrouting (generated routes keyed
   by lowercase binding). SPEC note added; compiler robustness fix would
   need config knowledge at runtime — not attempted (speculative).
5. **(Documented)** Aggregate idle-prune alarm path and wiped-storage
   seq-restart untested in prod (core unit-tested only).
6. **(Documented)** Local PG e2e default password stale post-rotation.
7. **(Minor)** Always-emitted AI binding + unconditional area route dead
   code in generated workers (~small bundle cost, opt-out documented).

## Bottom line classification

- **PROVEN:** core language/runtime correctness (147→149 tests + fuzz/soak/
  e2e in verify), blob row diet, exact budgets, slice (both backends, local),
  queue settlement/DLQ (local; prod via fleet), durable webhook replay,
  durable effects within documented guarantees, aggregate correctness +
  80× vs fan-out (NOT vs competent push — parity there by construction),
  certificate soundness under stated conditions, production
  sentinel/Vectorize/Cache/fleet, performance parity claims as measured.
- **PARTIALLY PROVEN:** prod alarm firing (local-proven), aggregate idle/
  wiped-storage edges (core-unit only), non-queue/KV/R2/D1/Analytics prod
  paths (local proofs), containers (designed, not implemented), Wasm
  kernels (measured, rejected — correctly not shipped).
- **UNPROVEN:** allocation/memory claims (none made), exceptional-throughput
  beyond parity (none claimed), 12-hour elapsed window (not evidenced;
  commit timestamps span the work honestly).
- **FAILED:** none found in current tree. Historical failures (found by
  fuzz/bench during development) were fixed and regression-tested:
  hook-promise discard, cold-wake alarm loss, slice checkpoint loss,
  sendBatch wrapping, webhook at-most-once, cert aggregate omission.
- **NOT APPLICABLE:** Hyperdrive (owner descope), Wasm kernels (rejected
  by measurement), completed-tunnel experiment (torn down, verified).
