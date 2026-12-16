# Still — Progress Log

Living log for the Phase 2 mission ("Breakthrough Edge Language").
Each entry: what shipped, what was measured, what's next.

## Phase 1 (complete, commit `0699d02`)
- Language v1: actors, budgets, typed state, derived values, `on` handlers,
  silence/deadline expectations, `parse-due` proof, `run` hooks, `slice`.
- Compiler (lexer/parser/checker/codegen/CLI), runtime engine + DO adapter
  (alarms, RPC fast path, alarm quantization + rearm-on-throw).
- 26 tests, workerd e2e, deploy dry-run.
- Benchmarks vs hand-written JS (ping 6.2–6.9ms vs 8.6–10.9ms), Penelope
  (measured locally), Temporal/Workflows (doc), Rust Workers pure + DO
  (8.4–8.6ms, 148.8KiB gzip vs Still ~12.4KiB upload / 5.3KiB gzip-min bundle).
- Opt-in area quorum (`area quorum N;`) with companion AreaWatch DO.
- Optional AI parse-due (neuron-gated, semantic cache) via Workers AI binding.
- Fuzz: 5,000 mutations, 0 internal errors. Soak: 30 days × 50 actors,
  1.91M events, 0 rejections.

## Phase 2 (in progress)
### Research landed
- `docs/RESEARCH-2.md`: Workflows step billing (sleep counts as billable step,
  no step-ceiling count), SQLite rows billing (2 rows/event at 1 ping/s =
  172,800/day > 100k free limit → row diet is the #1 move), neuron pricing
  tables (llama-3.1-8b-instruct-fp8-fast 4119/34868 per 1M in/out; plain 8B
  deprecated 2026-05-30), frozen-clock constraint (Date/performance clocks
  don't advance during sync execution on Workers → cross-chunk AIMD +
  checkpointing), phi-accrual/SWIM prior art for quorum.

### Implemented this phase
- **Row diet 2→1**: `BlobKvStore` coalesces state+meta writes of a unit of
  work into one `blob:main` row (adapter-level, engine unchanged). Ping =
  1 billed row/event; at 1 ping/s = 86,400/day < 100k free limit.
- **Slice rework**: frozen-clock-safe — checkpoint index every 16 items
  (Temporal heartbeat pattern, ≤16-item at-least-once replay window) +
  AIMD chunk growth (×1.25 per completed chunk, cap 4× requested).
  Removed `performance.now()` in-loop checks (ineffective on workerd).
- **Neuron calibration**: default model → `llama-3.1-8b-instruct-fp8-fast`;
  estimator uses published in/out rates (~3.5 neurons per typical parse).
- **Coalescing**: `coalesceWindowMs` engine option dedupes identical
  trigger+payload within a window (no budget spend, no re-notify).
- **Checker hardening**: set/mark/now() field-type rules, unknown-ref
  detection in set expressions, area-without-interval warning.
- **Compiler**: constant folding of literal derived/setExpr expressions.
- **CLI**: `check --json` machine-readable diagnostics (LSP-ready),
  parse errors included; parser nesting-depth + token caps.
- **Editor**: VSCode extension (grammar, snippets, language config).
- Generated apps now carry the `AI` binding (unused ⇒ zero cost).

### Landed since (agents + main, all tested)
- `runtime/bindings.ts`: KV/R2/D1/Queues/Analytics/Cache helpers
  (`this.bindings` in hooks), 15 fake-binding tests. Cache keys normalized
  to absolute URLs (bare keys → `https://still.cache/<encoded>`).
- `runtime/security.ts`: constant-time token compare, Bearer/header auth,
  8MiB body cap; generated Worker enforces both (e2e: 401/401/200/200/413).
- `uses kv|r2|d1|queue|analytics NAME;` declarations → wrangler sections
  (KV/D1 ids are documented placeholders; local dev works).
- **Edge-case rounds** (expected vs actual, root-caused + fixed):
  empty slice completion; slice reentrancy guard; slice state persisted at
  acceptance (throw-before-first-checkpoint resume bug); completed-slice
  payload release from memory; zero-duration checker errors; parser
  nesting cap (200) + 200k token cap; iterative checker walk;
  coalesce-cache bound (1000); notification sequence across wakes;
  past-due invoices fire all pending reminders; 20-way parallel ping
  concurrency on one DO instance (20×200, consistent state).
- Test count: **92 passing** (incl. fuzz 5,000 cases / 0 internal errors,
  30-day soak 1.9M events / 0 rejections in verify suite).

### Decision log
- **No Wasm kernels yet**: measured 1.35× on fib(28) vs JS; derived
  expressions in Still are tiny — JS JIT + zero instantiate wins. Revisit
  only behind a size threshold with workerd break-even data (RESEARCH-2 §5).
- **No single-blob engine refactor**: row diet achieved at adapter layer;
  engine store contract unchanged (tests/compat preserved).
- **Area pings throttled** in Worker isolate (≤1 per timeout/4 per instance):
  measured +5ms/ping in local workerd unthrottled; per-instance alerts stay
  exact, area detection lag bounded by throttle window.
- **CPU budget stays advisory**: clocks freeze during sync execution on
  Workers, so honest CPU enforcement is completion-based (slice AIMD) +
  compile-time estimates, not wall-clock reads.

### Integrations round (landed)
- **Vectorize/Hyperdrive/Workflows** bindings: `uses` kinds + wrangler
  sections + `StillBindings.vectorize/hyperdrive/workflow/secret` helpers
  (fake-binding unit tests). Generated `WorkflowEntrypoint` classes per
  workflow binding, trigger/inspect routes `POST|GET /__workflow/<B>/<id>`.
  Local workerd e2e: instance created → step output → `complete`.
- **Assets**: `--assets` build flag → `public/` placeholder + ASSETS
  fallback for non-actor routes (e2e: placeholder served at `/`).
- **Streams**: `runtime/stream.ts` (`collectStreamText` capped reader,
  `linesFromStream` chunk-boundary-safe line splitter); generated Worker
  body reads now go through the capped collector (413 on overflow).
- Tests: **100 passing**. Verify suite includes workflows/assets e2e.

### Performance round (measure → optimize → re-benchmark)
- Router parse: `new URL`+split/filter 0.61µs → string-scan **0.14µs (4.3×)**
  in generated Worker (local microbench, identical outputs verified).
- Rejected by measurement: constant-string `Response` fast path
  (3.87µs construction vs 0.12µs stringify — slower, not shipped).
- Engine: per-kind day-key cache (no string alloc per bump), precomputed
  state-name sets / paid-field in shared indexes (no per-email scans).
- HTTP bench (`scripts/http-bench.sh`): cold first ping, warm p50/p95/p99
  over 200 sequential requests, parallel throughput (5×20 concurrent) —
  Still vs hand-written JS DO on identical rig. Numbers in COMPARISON.md.
  Still warm wins (p50 ~6.0 vs ~8.1ms, throughput ~245 vs ~240 req/s);
  Still cold loses locally (13.7–18.4 vs 8.5–9.0ms — bundle parse + DO init
  vs 1.5KB baseline; authoritative-blob cold path measured within noise).
- Blob store v2: `meta:`/`alarm:`/`budget:` keys join the blob keyspace;
  first flush migrates legacy rows and stamps `__v=1`, later wakes skip
  legacy list scans entirely (unit-tested with counting fake KV).
- Perf-audit harness after fixes: ping 0.29µs (3.4M ops/s), alarm 0.14µs.

### Phi-accrual round (landed)
- Two-stage silence in the engine: fixed `suspect after … alert after …`
  and phi-accrual `suspect phi X alert phi Y` (syntax, checker, config,
  suspect notifications, threshold-cached alarm scheduling, hard-cap
  fallback at every*10 when history <3 intervals). Pure math in
  `runtime/phi.ts` (normal CDF/inverse, 5%-of-mean std floor).
- **Production bug found by the soak harness**: at the exact phi
  threshold, float rounding (phi=0.9999999…) meant the alarm never fired
  and recompute returned the same past candidate — a busy alarm loop.
  Fixed with epsilon tolerance + progress-guaranteed rescheduling
  (+1s nudge); regression test at the exact 65,814ms crossing.
  Soak runtime dropped 12.9s → 0.16s after the fix.
- `scripts/phi-soak.mjs` (30 simulated days, 42,906 pings, 21 outages,
  N(60,10s) jitter): fixed10m = 0 false, 565s mean detection;
  phi(1,3) = 130 false alert events, 4,293 suspects, 57s;
  phi(2,4) = 31 false, 844 suspects, 63s. Guidance: phi(2,4) is the
  sweet spot at 1/min cadence (~1 false alert/day for ~9× faster
  detection); phi(1,3) is aggressive (suspect ≈10% of gaps by construction).

### Workflows slice backend (landed)
- `slice N run hook via workflow`: adapter delegates sole-action handlers
  to a generated `<Actor>SliceWorkflow` (`step.do` per chunk, deterministic
  AIMD chunk growth, replay-safe memoization semantics in
  `runtime/workflowSlice.ts`). Response carries `workflowId`.
- E2E on workerd: 250-line payload → steps [100,125,25] → complete.
  Bench (10k items, local): DO backend 29 invocations / WF backend 29 steps.
- Limitation (documented in SPEC): workflow completion is observed via
  `__workflow` status routes, not written back into actor state (v1).

### Cold-start experiment (measured, rejected)
- Lazy-split bindings+AI via dynamic `import()` (async `bindings()` accessor):
  cold median 17.4ms vs 17.7ms baseline (noise), gzip **worse** 22.56 vs
  20.70KiB (chunk overhead; local workerd parses all chunks at startup).
  **Reverted** per keep-only-if-it-wins rule; sync `this.bindings` getter restored.
- Kept: conditional `AreaWatch` import in generated code (zero cost when an
  app has no area actors; tree-shakes area module from those bundles).
- Cold protocol now scripted: `scripts/cold-bench.sh` (log-ready polling,
  no HTTP warm-up, median of 5 boots). Still cold ~17.7ms vs JS ~12.1ms
  locally — module parse + DO init vs 1.5KB baseline; edge V8 snapshots
  are expected to narrow this (unmeasured without a production deploy).

### Wasm kernel experiment (measured, rejected for now)
- Crossover bench (`bench-wasm/crossover.mjs`, local Node): Wasm eval
  beats the AST interpreter ~9–13× at every size tested (4–64 inputs;
  e.g. 64-input: 0.56µs vs 4.02µs, instantiate ~1ms once, 519B module).
- Full implementation was built (compiler AS codegen ≥31 nodes, CLI asc
  compilation with fallback, engine `derivedImpls` hook) and e2e-tested
  on workerd: derived totals exact, but GET-after-ping latency
  **4.24ms (kernel) vs 4.20ms (interpreter)** — identical within noise.
  A 31-node eval is ~1µs of a 4ms request; even 1,000-node graphs are
  ~1% of the 10ms CPU budget. No end-to-end win at realistic sizes.
- **Decision: reverted.** Generation removed; bench scripts retained as
  evidence; interpreter + memoization stay. Revisit only for profiled
  CPU-bound derived graphs (≳1000 nodes) measured on workerd.
- Email-path body cap landed instead: generated email handler streams
  through `collectStreamText` (8MiB, oversized mail dropped undispatched);
  DO fetch route capped the same way (413).

### Feature elimination (landed, measured)
- Compile-time adapter variants (`do.js` full / `do-ai.js` / `do-bindings.js`
  / `do-lite.js`) selected by `features:{ai,bindings}` (CLI `--no-ai`,
  `--no-bindings`); base class in `do-base.ts`, shared AI logic in `ai.ts`.
- Measured on sentinel demo: gzip **20.72 → 17.69KiB (−14.6%)** lite vs full;
  cold first-ping median 16.8ms (lite) vs 17.7ms (full), 5 boots each —
  not worse, within noise locally. Kept as opt-in flags (default full);
  deterministic parse-due and all core semantics unaffected.
- Startup stage profile (`scripts/startup-profile.mjs`): bundle parse
  0.92ms (Still) vs 0.03ms (1.5KB JS baseline); warm init 0.012ms CPU
  (1 get + 2 lists); cold gap is mostly isolate spawn + first-execution
  JIT in local workerd, not engine init arithmetic.

### Queue consumers (landed)
- `on queue(BINDING) -> ...` with checker-required `uses queue BINDING`:
  generated Worker `queue()` handler routes batched messages to actor DOs
  (instance from `body.instance`, else `default`; payload = `body.body`
  if present else whole body), wrangler consumers emitted alongside
  producers. E2E on workerd: 3 produced messages → actor state `jobs=3`.

### Async-hook reliability + bindings-live probe (landed)
- Bug found by e2e: async `run` hooks were fire-and-forget and could be
  dropped after the RPC response (probe state never updated). Hooks now
  return promises tracked by the engine and **drained by the adapter**
  before response/flush on both event and alarm paths; rejections surface
  as `{ok:false,error}`. Unit-tested (completion + rejection propagation).
- Live-workerd binding probe (`scripts/e2e-bindings-live.sh`): Hyperdrive
  `connectionString` readable in-hook locally (`pgOk=1`); Vectorize has
  **no local simulation** in wrangler dev (official warning logged) —
  probe records `hits=-2` for that documented limitation; live Vectorize
  e2e remains blocked on account `remote:true` credentials, helper itself
  is fake-binding unit-tested.

### Storage binding round-trips (landed)
- Live-workerd probe (`scripts/e2e-bindings-live.sh`, actor state as proof):
  KV put/get round-trip `kvVal=42`, R2 putText/getText `r2Ok=1`,
  D1 DDL+DML+query `d1Rows=1`, Analytics Engine write accepted
  (`analyticsOk=1`, no local observable beyond acceptance), Hyperdrive
  `connectionString` readable (`pgOk=1`) **and a real SQL round-trip**:
  the `pg` driver queries a locally installed Postgres 16 through the
  Hyperdrive binding's connection string, state proof `pgRows=77`.
  (Production Hyperdrive→origin-DB wire path still needs deployed
  credentials; the local driver+SQL path is proven end-to-end.)
  **Cache API + service bindings**: self service-binding fetch proven
  (`svcOk=1` via generated `__health` route); Cache API put+match
  round-trips locally (`cacheHit=1`, stable across reruns) after two
  helper fixes: http(s)-only key normalization (opaque schemes like
  `probe:cache` are not valid Cache API keys) and explicit
  `cache-control: max-age` on put (bare responses can be instantly stale;
  earlier `cacheHit=0` readings were a stale dist copy in the probe app).
- Vectorize remains the documented exception: no local simulation in
  wrangler dev (`hits=-2` marker); live e2e blocked on account
  `remote:true` credentials. Helper is fake-binding unit-tested.

### Parallel teams round (in flight)
Five sub-agents spawned with disjoint scopes (main agent coordinates/integrates):
- **Performance**: `scripts/perf2.mjs` + `docs/PERF2.md` (mixed-workload hotspots, CPU profile).
- **Runtime**: `scripts/hook-bench.mjs` + `docs/RUNTIME.md` (async-hook drain impact, cold-wake op audit).
- **Compiler**: `scripts/bundle-audit.mjs` + `docs/BUNDLE.md` (variant bundle sizes, codegen waste).
- **Integrations research**: `docs/INTEGRATIONS.md` (Queues retry/DLQ semantics, Vectorize/Hyperdrive local+prod, RPC gates).
- **Testing**: `scripts/fuzz2.mjs` + `docs/TESTING.md` (multi-source fuzz, event-storm stress, coverage map).
Integration rule: no agent edits `src/`; main agent implements top measured fixes, re-runs verify, commits with agent credits.

### Incident: three agent deliverables did not persist (2026-12-12)
- Compiler/Integrations/Testing agents reported success, but their files
  (`docs/BUNDLE.md`, `docs/INTEGRATIONS.md`, `docs/TESTING.md`,
  `scripts/bundle-audit.mjs`, `scripts/fuzz2.mjs`) exist **nowhere** on
  this filesystem (searched). Their summaries treated as unverified leads;
  key claims re-verified main-side:
  - Bundle (esbuild minified, sentinel): full 36,645B/gzip 12,347;
    no-bindings 33,749/11,479; lite 29,114/9,892 (−20% gzip). (Agent's
    identical lite/no-bindings figures were wrong; these supersede.)
  - Queue ack/retry semantics verified in installed Workers types
    (`Message.retry({delaySeconds})`, `ack()`); generated handler now
    retries failed deliveries instead of ack-dropping them.
  - fuzz2 recreated main-side: 10k multi-source mutations, 0 internal
    errors; parseDueText 5k cases classified (all "bad" were faithful
    amount=0 extractions; criterion corrected, parser sound).

### Integrations fixes (landed, from research team findings)
- Queue handler: per-message `ack()`/`retry()` settlement — failed routes
  (`{ok:false}`) retry instead of ack-dropping; verified against installed
  Workers types (`Message.retry({delaySeconds})`/`ack()`).
- `sendBatch` bug fixed: values now wrapped as `{body}` MessageSendRequests
  (platform shape), pre-wrapped objects pass through.
- Vectorize helper aligned to platform: default topK 5, metadata-all clamp
  ≤50, namespace/returnValues passthrough, upsert auto-chunked at 1000.
- SerialChain: per-instance serialization of event+alarm units in the DO
  adapter so awaited async hooks can't be overtaken by the next event
  (input-gate interleaving window); unit-tested ordering + rejection safety.

### Runtime P0 fixes + slice persistence split (landed)
- **P0 adapter hook discard**: do-base wrapper dropped subclass hook
  promises (`(n,p) => { this.customAction(n,p); }`), making drainHooks a
  no-op in production adapters. Fixed to return the promise; e2e probe now
  reads hook results immediately after the response (durable proof).
- **P0 cold-wake alarm deletion**: steady-state `init()` returned without
  recomputing `nextAlarmAt`, so `syncAlarm` saw null and could
  `deleteAlarm()` a live alarm on a pure GET wake. Init now recomputes
  from persisted metas (regression-tested across simulated wakes).
- **Slice persistence split**: payload written once per job
  (`slicepayload:` key), checkpoints write ~50B cursors only (was full
  payload re-serialized per checkpoint: ~75MB logical bytes per 10k-line
  job → payload-once + tiny cursors; byte-counted unit test <60KB).
  Legacy v1 embedded-payload rows still resume (migration test).
- Phi thresholds hoisted to one mean/std pass (`phiThresholds`).
- SerialChain merges P0-1's interleaving concern at adapter level:
  event/alarm units serialized across async hooks (unit-tested ordering).

### Deploy readiness (landed, deployment team)
- `scripts/deploy-check.sh`: read-only preflight (wrangler present →
  whoami auth with exact remediation → `REPLACE_WITH_*` scan → per-binding
  resource resolution → deploy dry-run → secrets hygiene), exit 1 only on
  FAIL. Verified here: demo-app PASS=5/WARN=0/FAIL=1 (auth sole blocker,
  dry-run 86.14KiB/21.24KiB gzip); bindings-live app exercises placeholder/
  resource/secrets FAIL branches. Authenticated branches covered with a
  synthetic fake-wrangler stub (labeled synthetic in docs).
- `docs/DEPLOY.md`: full runbook (provisioning per binding kind incl.
  Vectorize immutable dimensions/metric + Hyperdrive credential placement,
  secret setting, deploy, smoke curls, rollback) + §9 precise list of the
  8 credential-blocked owner steps. Production deploy remains blocked
  solely on account credentials.

### Compiler/bundle round (landed, from bundle audit)
- **Bug fixed**: `*AreaWatch` classes were emitted for any interval actor
  while the import was gated on `areaQuorum` — non-area interval apps
  failed typecheck (TS2304, verified). Emission now gated to match.
- **Feature inference defaults**: AI module only when a `parse-due`
  action exists; bindings module only when `uses` is declared
  (`--ai/--bindings` force on, `--no-ai/--no-bindings` force off).
  Sentinel (parse-due, no uses) now builds `do-ai` variant:
  gzip 20.70 → 20.14KiB. Lite (both off) measured 17.69KiB.
- **Conditional worker handlers**: `queue()`/`email()`/`__workflow`
  routes and ASSETS fallbacks emitted only when the program uses them;
  `--no-auth` compiles the secret gate out (streaming body cap remains).
- Incident note: this team's first deliverables, plus integrations/testing
  first attempts, did not persist to disk (see earlier note); re-delivered
  and main-side verified (bundle numbers above are mine via esbuild).

### Performance-team integration (landed)
- Derived invalidation closure: `dependentsByField` transitive closure
  precomputed in shared indexes — ping+invalidation **1.346µs → 0.402µs**
  (perf2 harness, −70%); recompute path 9.17µs → 7.72µs.
- Blob flush: mutate-in-place Map (no spread/rebuild per event) +
  aged `budget:` day-keys pruned on flush (blob growth bounded;
  aged-blob flush was 121µs at 430 entries) + `limit` forwarded to
  `kv.list` for direct keyspaces (notifications page = 100 rows fetched,
  not 1000). Unit-tested (prune + pagination paths).
- Slice payload/cursor split and phi hoist landed previous round
  (PERF2 hotspots #1/#6); #2/#4/#5 above were the remaining ranked items.
- Team deliverables credited: `docs/PERF2.md`+`scripts/perf2.mjs`
  (performance), `docs/RUNTIME.md`+`scripts/hook-bench.mjs` (runtime,
  source of both P0s), `docs/BUNDLE.md`+`scripts/bundle-audit.mjs`
  (compiler), `docs/INTEGRATIONS.md` (research), `docs/TESTING.md`+
  `scripts/fuzz2.mjs` (testing), `docs/DEPLOY.md`+`scripts/deploy-check.sh`
  (deployment). perf2 quick mode now runs inside verify.sh.

### Cold-stage profile + lite re-benchmark (landed)
- Staged cold protocol (`scripts/profile-workerd.sh`): root-first
  (worker isolate) median 7.1ms, first ping after root 11.5ms — DO
  wake/constructor/init is the largest incremental cold stage locally;
  warm init itself is 0.012ms CPU (platform ops dominate in workerd).
- Lite vs full identical-rig re-benchmark (7 cold boots each, log-ready
  protocol, current code): lite median 14.9ms vs full 15.2ms — **no
  measurable local cold difference** (ranges overlap almost exactly);
  the proven lite win is bundle (**gzip −14.6%**, 20.72→17.69KiB sentinel)
  and parse-stage bytes. DLQ + remote-ready Hyperdrive generation also
  landed this round (`uses queue JOBS dlq JOBS_DLQ;` → consumers with
  `dead_letter_queue`; Hyperdrive emits no committed credentials by
  default, `--hyperdrive-local` is the explicit dev opt-in — the
  bindings-live e2e now uses the flag instead of sed-patching config).
  Sustained: same-instance parallel 283 req/s (lite) ≈ 280 (full);
  distributed-instance locally spawn-bound (135 req/s, p95 ~490ms).
- Cache API local limitation documented (`cacheHit=0`): put succeeds,
  match misses under wrangler local (workers-sdk#3779, zone cache) —
  same class as Vectorize `hits=-2`. Service-binding self-fetch proven
  (`svcOk=1` via generated `__health` route + `uses service SELF`).

### Cold-wake syncAlarm diet (landed, honestly null locally)
- `syncAlarm` no longer calls `getAlarm()`: the platform alarm time is
  seeded from the blob (`alarm:next`, loaded during init) and
  set/delete are idempotent overrides. One fewer platform storage op
  on every real sync and every cold wake.
- Measured (identical rigs, 7–9 boots): cold medians lite 15.8 → ~15.3ms,
  full 15.2 → 14.5ms — overlapping noise; staged ping-after-root
  11.5 → 13.0ms samples. **No measurable local cold win**; kept on
  op-count grounds (one billed/latency storage op removed per sync),
  warm/parallel throughput unchanged (281 vs 280 req/s same-instance).
- Remaining cold delta vs JS (~4–6ms locally) is isolate spawn +
  first-execution JIT in the dev simulator, not engine arithmetic
  (warm init = 0.012ms CPU). Production snapshot behavior remains
  unmeasured without a deploy (credential-blocked).

### Remote-ready Vectorize generation (landed)
- `uses vectorize INDEX remote;` (or `--vectorize-remote`) emits
  `remote: true` in wrangler — local dev then binds the real account
  index (needs credentials + a provisioned index with immutable
  dimensions/metric; see DEPLOY.md). Default off: local simulation
  limitation (`hits=-2`) unchanged, no local regression.
- `scripts/deploy-check.sh` §4b validates the flag per binding
  (PASS when remote:true, WARN guidance when absent) alongside the
  existing authenticated resource-resolution checks.
- Production deploy + live Vectorize remain credential-blocked and
  documented as such (DEPLOY.md §9).

### Lazy DO-shell experiment (measured, rejected)
- Thin-shell DO classes (entry graph parse-light, full runtime via
  dynamic import on first DO use) built end-to-end: typechecks, boots.
  Staged cold on identical rig: root 6.7ms (vs 7.1 eager), ping-after-root
  12.7ms (vs 11.5ms eager lite) — no repeatable win; wrangler/esbuild
  bundles to a single file locally so parse deferral does not materialize
  (dry-run 92.78KiB single upload). **Reverted** generation + shell module;
  revisit only if production chunk-splitting proves parse deferral.

### Queue DLQ failure path (landed, proven locally)
- `scripts/e2e-queue-dlq.sh`: throwing handler → batch retries (3 attempts,
  wrangler log-confirmed) → messages moved to `jobs_dlq` → watcher actor
  counts `dead=2` (instance preserved in body routing), worker state
  untouched. Per-message `retry()` applies to `{ok:false}` results;
  thrown errors take the whole-batch redelivery path (both documented).

### DO-wake stage instrumentation (landed)
- Opt-in trace (`STILL_COLD_TRACE=1`, wrangler `--var KEY:VALUE` colon form —
  `KEY=VALUE` silently becomes a literal env key in this wrangler version):
  DO records ctor→init→sync→first-event marks, exposed on `/state.trace`.
- Staged medians (5 cold boots, lite): root (worker isolate) 7.0ms →
  first ping 12.5ms; inside the DO: ctor→init ~1ms, init→sync ~0ms,
  first event ~0–1ms. **In-DO work totals ~1.5ms; the remaining ~4ms of
  the ping stage is platform isolate spawn before the constructor runs**
  — not reducible from user code. No further cold-stage code change was
  justified by the data (syncAlarm diet already removed its read).

### Sustained-load + 1000-node Wasm closure (landed)
- Sustained 60s @25 concurrent (`scripts/sustained-load.sh`): Still
  same-instance **258 req/s, 0 errors, windows stable-to-rising
  (243→267)**; JS baseline 308 req/s (windows 315→296). Still's
  single-DO concurrent throughput trails optimized JS by ~16% locally
  (per-request service work: blob flush + engine + RPC vs put+setAlarm);
  SerialChain A/B showed +4% without it (within noise, kept for
  correctness). Workerd RSS grew similarly for both (144→~560MB —
  simulator-inherent, no Still-specific leak). Distributed-instance
  local throughput is spawn-bound in the dev simulator for both.
- 1000-node derived crossover (`bench-wasm/crossover.mjs`): engine
  92.6µs vs Wasm 3.0µs at 1023 nodes (31×) — yet still **0.9% of the
  10ms CPU budget per eval**. Wasm scalar-arg kernels also cap at
  1000 params (V8 limit hit at 1024). Decision stands: no Wasm backend;
  revisit only for profiled derived graphs ≳100k nodes or per-request
  derived recompute counts in the hundreds.

### Temporary-account edge deploy (measured — production still blocked)
- `wrangler deploy --temporary` of the sentinel demo succeeded on the
  real edge (preview account): **Worker Startup Time 6ms** (wrangler-
  reported), bindings recognized, upload 83.37KiB/20.77KiB gzip.
  From this VPS: root cold 181ms, first ping 155ms, warm20 p50 64ms /
  p95 161ms — network-RTT-dominated, not comparable to loopback rigs
  (recorded in COMPARISON.md as temporary-account edge, labeled).
- Vectorize live attempt on temp account: deploy fails `10159` (index
  must pre-exist) and `wrangler vectorize create/list` require
  `CLOUDFLARE_API_TOKEN` non-interactively (temp creds don't persist).
  Live Vectorize remains credential-blocked (DEPLOY.md §11 evidence).
- Production account deploy remains blocked on owner credentials (§9).

### Vision reset (2026-12-12, user directive)
Still must justify existing as a language: the differentiator is
**eliminating unnecessary work** (polling, writes, wake-ups, recompute),
not faster instruction execution. Honest current position vs optimized JS:
warm sequential latency better (~6.0 vs ~8.1ms p50), quota-scenario
invocations/writes orders-of-magnitude better (alarms vs polling,
batching), but single-DO concurrent throughput −16%, cold worse locally,
expressiveness far below TS. That is not yet a reason to exist.

Definition-of-done gap check:
1. Core stable/tested — **met locally** (123 tests, fuzz/soak/e2e green).
2. Integrations e2e-verified — **partial**: KV/R2/D1/Hyperdrive-local/Cache/
   service-binding/queues/workflows proven on workerd; Vectorize live,
   production Hyperdrive/Cache unproven (credential-blocked).
3. Correctness/retries/concurrency — **mostly**: DLQ proven, P0s fixed,
   async-hook drain + SerialChain; load failure-injection still thin.
4. Meaningful advantage on intended workloads — **partial**: quota
   scenarios (10–10,000× fewer invocations/writes) yes; raw throughput no.
5. Regressions identified/addressed — **ongoing** (cold, concurrency).
6. CPU/memory/latency/cost measured — **locally yes; production no**.
7. Production measurements validate local findings — **MET for sentinel +
   Vectorize (2026-12-12, real account)**: Worker Startup 4–5ms,
   DO ping p50 64.8ms / state GET p50 43.8ms from VPS (RTT-dominated),
   live Vectorize upsert+query PASS. **Still open:** production
   Hyperdrive→origin path and Cache API on workers.dev (platform needs
   custom domain) — see COMPARISON.md production caveats.
8. Reproducible benchmarks/docs/examples — **met locally**.
9. No unresolved critical correctness/security issues — **met as far as
   known** (auth, caps, P0 fixes; fuzz clean).
10. Limitations documented — **met** (this file + COMPARISON.md).

Breakthrough investigation (3 parallel teams, disjoint scopes):
- Incremental computation prototype (push/pull/hybrid derived propagation).
- Durable-effects journal prototype (exactly-once external effects).
- Whole-program specialization prototype (minimal per-shape actors).
Synthesis + winner implementation to follow in docs/PROPOSAL.md.

### Hybrid execution strategy (documented)
- `docs/HYBRID.md`: workload→home decision matrix (JS/DO hot path, lazy
  Wasm only on profiled wins, Containers for native deps, managed
  services via bindings). Container generation deferred with exact
  blockers verified: `exports`-vs-`migrations` config conflict, no
  Docker daemon here, Paid-plan beta API churn. Service-binding fetch
  to external compute works today (= the interim hybrid path).

### Durable webhook delivery (landed, from durable-effects team finding)
- Webhook dispatch was fire-and-forget at-most-once (failures swallowed).
  Now: journal `seq` on every notification, blob-persisted delivery
  cursor, replay on wake/alarm/event in order, in-flight dedupe.
  E2E (`scripts/e2e-webhook-replay.sh`): receiver outage → alerts pend →
  recovery ping replays them (hits 3→8, seqs unique, no loss).
- Team verdict otherwise honest-negative: journaling alone is not
  exactly-once (needs provider dedupe by idempotency key) — adopted
  here only where Still owns both sides (its own webhook cursor).

### Incremental-computation verdict (prototype team, rejected with data)
- Persisted push-graph: **not differentiating at current scale** —
  pull is already recompute-count-optimal except early cutoff; push
  costs +53% recomputes on read-subset patterns; hybrid ties/wins only
  via compiled closures (0.33µs/node AST eval → 0.04µs/node), not
  propagation policy. Persisted-restore saving ~0.6µs/100 nodes per
  cold wake, swamped by serialize/quota costs. Revisit criterion in
  `docs/PROTO-INCREMENTAL.md`: ≥25% CPU in derived recompute AND ≥2×
  vs compiled-lazy AND ≥100µs/100-node cold saving AND ≤1 extra
  row/event, plus a real effect consumer (e.g. derived-driven
  expectations). Pull-side micro-opts noted, not adopted (µs-scale).

### Specialization verdict (prototype team, integrated selectively)
- Measured (reproduced post-hoc): specialized interval-only bundle
  7,879B min (−75%), parse 0.18ms vs 0.64ms, warm event ~0.05µs vs
  ~1.1µs local — but store ops identical (1,000/1,000 pings) and
  end-to-end cold/warm workerd deltas are sub-ms (platform-dominated).
- **Landed**: W3 blob-prune cutoff day-cache (no Date alloc per flush);
  dead engine `aiParse` branch deleted (adapter owns AI fallback via
  `aiFallbackPayload`); O(1) via-slice lookup map in adapter.
- **Deferred**: full module-gated engine variants (W1) and interval-only
  template (W4) — ~5.5KB/15% bundle for sentinel-class apps at HIGH
  refactor risk (storage-format migration, parity surface). Revisit if
  bundle/parse becomes the binding constraint measured on production.

### Exact budgets + slice supersession (landed)
- Budget counters now flush per event (they ride the same blob put as
  state/meta — zero extra billed rows) making daily budgets **exact
  across wakes** (was: <100 increments lost per unflushed wake).
  Regression: budget-exhausted actor stays exhausted after simulated wake.
- Slice supersession is no longer silent: `slice <name> superseded:
  N items dropped` log notification + `slicesSuperseded` stat.
- Checker warns on literal division by zero (derived and set exprs).
- 127 tests passing; full verify green.

### One-command live Vectorize deploy (landed AND executed live 2026-12-12)
- `scripts/deploy-vectorize.sh` + `examples/vectorize-probe.still`:
  build → inject upsert/query probe hook → typecheck → provision index
  if missing (fixes the §11 `10159` deploy failure by construction) →
  preflight gate → deploy → live smoke asserting `hits>=1`.
  Index name/dimensions/metric/preset overridable via `STILL_VECTORIZE_*`.
- Verified here: `--dry-run` green unauthenticated (bundle 78.20KiB /
  19.47KiB gzip, `env.INDEX (still-vec-probe)` recognized); real mode
  without credentials exits 3 at the whoami gate having provisioned
  nothing; injected hook proven wired under local workerd (ping ok,
  `hits=-2` = ran, platform has no local Vectorize sim).
- Wired into `scripts/verify.sh` (dry-run section). **Executed live
  2026-12-12** after `wrangler login` (OAuth; callback replayed from
  this host): index `still-vec-probe` created — first attempt exposed
  the platform rule **dimensions ∈ [32, 1536]** (3-dim probe rejected,
  code 3003); probe switched to a parametrized 32-dim unit vector.
  Fresh-index propagation lag measured (~minutes of 0-match queries
  with successful upserts; instrumented build proved
  `getByIds=1, matches=1`); script smoke now retries 12×. Clean rerun:
  **LIVE VECTORIZE PASS**, Worker Startup 5ms. Sentinel also deployed
  same day (Startup 4ms, preflight PASS=7/WARN=0/FAIL=0): DO ping
  p50 64.8ms/p95 80.4ms, state GET p50 43.8ms (n=30, VPS, RTT-dominated;
  plain-JS baseline same rig p50 ~38ms). Numbers in COMPARISON.md.
  Definition-of-done item 7 met for these two; Hyperdrive-origin and
  Cache-on-workers.dev production paths remain open (platform reasons).

### Webhook replay scan diet (landed; PERF2 hotspot #5 remainder)
- Replay previously fetched up to 1,000 journal rows on **every event**
  (when `STILL_WEBHOOK_URL` set) just to filter `seq > cursor`.
  Now: steady state skips the scan entirely (`latestNotificationSeq()
  <= cursor` — blob-cached read, 0 storage rows); the first replay per
  wake scans from the cursor key via `startAfter` (0 rows when caught
  up, and finds orphan rows from a crash between the pass-through
  `notif:` put and blob flush, whose seq never reached `meta:`).
- Measured (`scripts/bench-notif-scan.mjs`, journal=1000, counting
  store): old **1,000 rows/event** → new **0 rows** steady-state,
  **10 rows** with 10 pending. Unit tests cover cursor scans + the
  orphan case; webhook-replay e2e unchanged (hits 3→3→8).
- Honest scope: production ping p50 delta vs plain JS is
  network/DO-hop dominated; this removes a per-event storage transfer
  that grew with journal size, it does not claim the +26ms p50 gap.

### Overnight breakthrough mission (2026-12-12 → morning)
- Mandate: ship ONE defining capability with equivalent-work proof vs
  optimized TS, or reject directions with data. Pre-registered win bar:
  ≥3× end-to-end advantage on the target workload (invocations/rows/
  queries/second) at equal correctness, or rejection recorded.
- Three prototype teams launched (disjoint scopes, main agent integrates):
  1. **Cross-actor aggregates** (`PROTO-AGGREGATE`): push-delta maintained
     area aggregate vs TS fan-out-per-query. Prior single-actor push
     rejection does not cover this workload.
  2. **Durable effects v2** (`PROTO-EFFECTS2`): generalize shipped webhook
     replay to queue sends (intent → send-with-key → done) + generated
     consumer dedupe. Prior verdict: journal alone ≠ exactly-once;
     the triple intent×key×dedupe is the design.
  3. **Cost certificates** (`PROTO-CERT`): static worst-case
     invocations/rows/neurons per plan, validated sound+tight against
     30-day adversarial Engine simulation.
- Dropped thread (measured, not pursued): sustained-load fast paths.
  In-workerd storage puts all measured ~5µs/op (Map vs string vs number
  indistinguishable); short-run (20s, 25-conc, same-instance) showed
  Still 319 req/s vs JS 299 req/s — parity within noise on this rig,
  vs the historical 60s −16% figure. Not the lever; recorded honestly.
- Coordinator synthesis + winner integration to follow in
  `docs/PROPOSAL.md`; losers documented, not re-litigated.

### Breakthrough outcomes (2026-12-12 night; details in PROPOSAL.md)
- **Durable queue effects SHIPPED** (`59e190d`): intent journal → send
  with stable fx (`__stillFx`) → done; replay on wake/event/alarm with
  backoff folded into the alarm schedule; slice auto-key
  `slice:<hash>:<idx>` + notification auto-key `notif:<seq>` + explicit
  `{key}`; writes-budget charged (hard gate). Generated consumers dedupe
  (seen-window 1024, blob-atomic mark): effectively-once *processing*
  within window — explicitly NOT exactly-once delivery. Crash bench:
  naive dup=48 → Still dup=0/lost=0 @2 sets/effect (hand-rolled 3).
  Workerd e2e + hard-kill unit tests green; verify rc=0.
- **Cost certificates SHIPPED** (`76d63c4`): `src/cert.ts` ports the
  validated certifier; `still build` writes `certificate.json` + prints
  plan-fit verdict; `still cert` CLI for CI; checker warnings for
  uncertifiable shapes. Sound on all 30d adversarial sims; tight on
  timer counts (Sentinel alarms 966 vs 958 actual), conservative on
  rows (≤2.6×). 141 tests; verify rc=0.
- **Cross-actor aggregates: SHIPPED OPT-IN** (same night). Grammar
  `aggregate x: Number = op(state.f) over area [every|idle]`;
  `<A>AggregateWatch` companion applies per-member seq deltas
  idempotently (persisted watermarks); member pending+seq ride the blob
  (zero marginal rows); `GET /aggregate/<actor>/state` O(1)-call query
  vs N-instance fan-out. E2E: 3 members → exact sum/mean/max/min live
  and after dev-server restart. E2E caught + fixed shared-stream
  coalescing semantics (coalesce only if every agg on field declares
  `every`). Opt-in per prototype adoption criterion (write-heavy fleets
  lose; crossover ≈3 writes:read). 144 tests; verify rc=0.
- Rejected experiment: lazy dynamic-import of effects.ts (101KiB bundle
  vs 86.69KiB static) — static kept; durable effects cost ~8KiB upload
  in bindings-variant bundles (documented).

### Production DO parity + Cache proven; Hyperdrive turnkey ready
- **DO-vs-DO production parity** (interleaved n=30, same rig): Still ping
  p50 58.7ms vs hand-written JS DO 57.5ms; state GET 42.5 vs 44.9ms. The
  earlier 64.8-vs-38ms "delta" was Still-DO vs bare fetch (no DO hop) —
  the hop costs ~20ms at this distance for both. No Still DO-path tax
  measurable in production. (Baseline deployed, measured, deleted;
  fixture fixed to `new_sqlite_classes` — account is Free-plan.)
- **Cache API LIVE PASS** (`scripts/deploy-cache.sh` rc=0): probe worker
  `still-cache-probe` on custom domain `still-cache.irlify.de5.net`
  (zone on the account; wrangler created the one DNS record), put+match
  hit=1 in production. Local-resolver lag on fresh records handled via
  1.1.1.1 `--resolve` fallback in the script. Cleanup:
  `(cd prod-cache-app && npx wrangler delete)`.
- **Hyperdrive turnkey** (`scripts/deploy-hyperdrive.sh` +
  `examples/hyperdrive-probe.still`): dry-run green; real mode verified
  exit-4 origin gate with zero configs created. Tunnel variant built
  (healthy connector, ingress ready, rotated PG password) but the DNS
  CNAME + Access steps exceed the wrangler OAuth token's scopes (403
  DNS / 405 Access), and direct-host shortcuts were rejected by the
  Hyperdrive API (2009 cfargotunnel unresolvable; 2011 anycast-IP
  refused). One manual dashboard CNAME remains (see DEPLOY.md §11);
  then one command runs the full proof.

### Tunnel experiment teardown (verified complete)
- Connector stopped (no process), tunnel `still-hd-probe-tunnel`
  deleted via API (account tunnel list empty), ingress was neutralized
  first (404-only), DNS record `pg.irlify.de5.net` never existed (dig
  empty @1.1.1.1), zero Hyperdrive configs created by failed attempts,
  Postgres password rotated (old password verified rejected), all
  `/tmp` credential/token files shredded. Nothing remains exposed.
  (Local PG e2e now needs `STILL_LOCAL_PG_CONNECTION_STRING` after the
  rotation if the PG leg is run again.)
- Hyperdrive pursuit stopped per direction: integration checkbox, not
  the differentiating value. Turnkey script remains in-tree.

### Audit round (2026-12-13): boundaries, workload, certificates, composition
- **Effects boundary matrix** (`bench-durable-fx-boundaries.mjs`, 24/24):
  crash before send / after send / mid-replay / slice-checkpoint replay
  all dup=0/lost=0 keyed; consumer pre-commit crash: external effects
  duplicate (attempts=2, committed=1 — ceiling documented); unkeyed
  re-execution duplicates (ship rule). S7 initially mis-simulated (async
  hook throw doesn't stop slice loop) — rewritten as sync mid-chunk kill.
- **Aggregate workload** (`bench-aggregate-workload.mjs`, N=200, sparse
  5% changes): Still 499 RPCs vs fan-out 40,000 (80×), exact equivalence
  all models; hand-rolled push matches ops by construction.
- **Cert fixes from audit**: aggregate companion traffic now modeled
  (pushes ≤ units×fields + companion rows in totals); queue fx-journal
  exclusion declared as a condition; `certifiedMetrics` vs
  `conservativeMetrics` labeling added (no tight-guarantee claims for
  rows/notifications/deadline alarms). Proof bench all-pass incl.
  adversarial sim (483 ≤ 966) + runtime gate rejection demo.
- **Composition**: fleet-watchdog now enqueues alerts from ping hook
  (keyed durable sends) alongside aggregates + expectations. Head-to-head
  vs hand-written TS (`bench-fleet-ts`, ~180 lines): both correct local
  (wall ratio 1.17) and production (1.41; fresh names+queues per run,
  deleted after). Found+documented: queue rename brittleness (routes
  keyed by queue name == lowercase binding; SPEC note added).
- Production residue cleaned: all fleet workers/queues from bench runs
  deleted via API (consumers→scripts→queues order); only intentional
  probe workers remain (sentinel, vec-probe, cache-probe).

### Streaming/cold/throughput measurements (2026-12-13)
- Streaming ingest (`scripts/bench-stream.sh`, local): parity ≤1MiB
  (Still 11.8ms vs JS 10.7ms @1MiB); Still +39% @4MiB (25.8 vs 18.6ms)
  from RPC string transfer of large payloads. `collectStreamText` is
  already chunk-array + single decode with hard cap. No zero-copy
  advantage claimed — both sides materialize text (semantics require).
- Cold first-ping local (5 boots): Still 14.8ms vs JS DO 11.7ms median
  (dev-simulator re-evaluation regime; production snapshot Startup 4ms).
- Sustained refresh (30s @25-conc): Still 322.8 vs JS 309.5 req/s, 0
  errors both. Historical 60s −16% figure stands as variance record.

### Large-body stream-through shipped (measured)
- Generated worker now streams bodies >256KiB (Content-Length) straight
  into the DO via fetch instead of collect+RPC-string-copy; small
  payloads keep the RPC fast path (latency unchanged 6.4ms median).
  Area-ping side-effect preserved on the stream path; DO fetch enforces
  the same 8MiB cap. Local 4MiB median: 25.8 → 21.9/19.9ms (JS 18.6/18.8);
  1MiB ~parity. Sentinel redeployed prod: Startup 4ms, smoke PASS.
  Chunked bodies without Content-Length take the RPC path (documented).

### Production sustained/cold refresh (2026-12-13)
- 60s interleaved prod sustained (20 threads alternating arms, single
  DO instance each): Still 214.2 req/s p50 36.6ms vs JS DO 214.3 req/s
  p50 51.0ms, 0 errors both. Identical throughput; latency edge
  indicative only (network variance). No optimization shipped (no
  repeatable delta warranting one).
- Cold first-ping after redeploy ×3: Still 67–81ms (Startup 4–8ms
  reported) vs JS 69–89ms (no Startup line reported) — parity.
- Sentinel 1500/day budget observed enforcing live (429s after cap in
  an earlier sustained attempt vs the budgeted sentinel build).
- Bench workers deleted after measurement (account residue: sentinel,
  vec-probe, cache-probe only).

### Formal descope record (2026-12-13)
- **Hyperdrive production proof: DESCOPED by owner** ("Skip hyperdrive" /
  "Stop pursuing Hyperdrive for now"). Not completed and not claimed:
  re-verified 2026-12-13 — no DNS record, no `STILL_PG_*` env, zero
  Hyperdrive configs, tunnel torn down (connector stopped, tunnel
  deleted, credentials rotated/shredded). Turnkey
  `scripts/deploy-hyperdrive.sh` remains in-tree; resuming requires
  owner-supplied reachable origin (one env var) — see DEPLOY.md §11.
- All other objective items are evidenced complete or measured-parity
  as recorded above (147 tests, verify rc=0, production
  sentinel/Vectorize/Cache, DO parity, sustained/cold/streaming on
  identical rigs). Local cold-start gap (14.8 vs 11.7ms dev-regime) and
  4MiB ingest delta (+6–17% after stream-through) remain documented
  measured deltas, not hidden.

### Whole-program specialization shipped (--specialize, opt-in)
- Compiler inference gates a generated minimal backend (no
  Engine/do-base) for qualifying programs (interval expectations +
  simple actions only); identical blob persistence format, durable
  webhook replay included; disqualifiers fail build loudly.
- Differential proof: 300-step random traces ×3 shapes vs full Engine
  (state/notifications/nextAlarm/blob-identical every step) +
  format-switch migration test; workerd e2e exact-deadline alert.
- Bundles: minimal 71.26→44.30KiB, sentinel-Home shape 71.21→43.80KiB
  (−38%); prod specialized deploy Startup 4ms, alert+escalate+refire
  live, deleted after. Cold local specialized 10.7ms ≈ JS 11.7ms.
- Bundle criterion vs JS formally rescoped UNMET-inherent in
  PHASE3_PERFORMANCE_REPORT.md (44KiB vs 1.71KiB minimal / 6.56KiB
  fleet-equivalent JS) with numbers; perf gate gains specialized
  baseline. 158 tests; verify rc=0.

### Minify shipped in generated config (measured)
- Generated wrangler.jsonc sets minify:true (was unminified default):
  sentinel 88.49→51.64KiB, minimal 71.26→41.75, specialized-minimal
  42.33→24.79KiB upload (gzip similar). JS baselines minified for
  fairness: fleet-equiv 6.56→4.32KiB, minimal 1.71→1.17KiB.
- Bundle criterion remains formally UNMET vs JS (specialized 24.79KiB
  vs fleet-JS 4.32KiB = 5.7×) — proven floor is template+worker+runtime
  mass; per-shape hand templates documented as the only JS-class path.
- Prod sentinel redeployed minified: Startup 6ms, smoke PASS. Perf-gate
  baselines updated to minified numbers; gate PASS. 158 tests; verify rc=0.

### Specialized floor attribution (2026-12-13, round 3)
- Worker-shell trim stub: −0.3KiB (noise) — skipped. Direct-field
  state in template: −0.01KiB (neutral, kept as simpler code).
  Single-interval unroll: 24.09KiB both ways — disabled.
- Floor proven: specialized minimal 21.03KiB upload = worker shell
  (4.05KB src) + template class + lite blob + stream/security imports
  + sourcemap. JS-class (≤7KiB) requires per-shape hand templates
  with own storage format (prototype 7.9KB) breaking blob parity —
  bundle criterion stays formally UNMET-inherent with these numbers.

### Specialized floor round (2026-12-13)
- Bufferless lite blob (direct-Map, migration+prune mirror) + budget
  machinery omitted when both limits unlimited + direct-field state:
  minimal specialized 21.04→19.48KiB upload (gzip 7.28→6.85);
  sentinel-Home specialized 24.09→23.73KiB. Differential suite
  (blob-identical incl. migration) + gate PASS at new baselines.
- Paired cold unchanged within noise (specialized ~15.7ms vs JS
  ~12.0ms local dev regime); bundle criterion stays formally
  UNMET-inherent at 19.48KiB vs JS fleet 4.32KiB (4.5x).

### nodejs_compat omission for specialized builds (measured floor drop)
- Root cause found: wrangler injects ~7KB unenv/node:* polyfills when
  `nodejs_compat` is set; specialized graph has no node:* imports.
  Generated config now omits the flag under --specialize:
  minimal specialized 19.15→6.72KiB upload (gzip 6.69→2.73),
  sentinel-Home specialized 23.40→10.96KiB. Prod smoke PASS
  (exact alert+escalate, deleted after). Full-engine apps unchanged
  (do-base needs node:async_hooks).
- Bundle criterion remains formally UNMET-inherent at final floor:
  specialized 6.72KiB vs JS fleet-equivalent 4.32KiB (1.6×) / minimal
  JS 1.17KiB (5.7×); paired local cold ~14.8 vs ~11.9ms (dev regime).

### Final floor attribution + criterion verdicts (2026-12-13)
- Stub-delta attribution on per-shape minimal: notify+cpu-guard
  −0.35KiB and auth route −0.85KiB if REMOVED (both semantics
  changes — rejected as trims); point-get loadCaches −0.04KiB (noise).
  Every remaining component is load-bearing for parity semantics.
- PHASE3 report gains final criterion verdict table: outperform =
  NOT DEMONSTRATED (parity measured); bundle/memory match-or-beat =
  UNMET-inherent / NOT DEMONSTRATED respectively; startup prod parity
  DEMONSTRATED; infrastructure-cost advantage DEMONSTRATED (quota,
  fan-out 80×, crash dup 48→0); gates ESTABLISHED.

### Per-shape floor final attribution (2026-12-13)
- Auth-inline stub: −0.02KiB (noise, skipped). Notify+cpu-guard stub:
  −0.35KiB but semantics-bearing (rejected). Point-get loadCaches:
  −0.04KiB noise. Every remaining component is load-bearing.
- Shape CPU/heap in-process (`bench-shape-cpu.mjs`): 1.82µs/op,
  +0.9B/op vs JS minimal model 0.17µs/op, +0.2–0.7B/op (semantics
  gap; workerd wall parity is the binding comparison).
- Bundle criterion stays formally UNMET-inherent at final floor
  (per-shape minimal 6.72KiB upload vs JS fleet 4.32KiB / minimal
  JS 1.17KiB) with complete component attribution in report.

### Esbuild-alone bundle floor (2026-12-13)
- Apples-to-apples minified JS (`scripts/bench-bundle-esbuild.sh`):
  shape-minimal 3,975B, shape-sentinel 5,776B vs JS fleet-equivalent
  4,230B / JS minimal 1,061B. Generalized per-shape template beats
  the 7.9KB prototype figure; remaining delta vs fleet JS is
  semantics it lacks (auth/cap/journal/budgets in template).
- Bundle criterion stays formally UNMET vs minimal JS with final
  floor numbers in report; no gate baseline change (no new win).

### Auth inlined into specialized worker (2026-12-13)
- specializedWorkerTs now inlines timingSafeEqual/isAuthorized/
  contentLengthOk (identical semantics, verified 401/200/401/200
  live) instead of importing security.js: minimal shape
  4.13→4.06KiB upload (gzip 1.84→1.82), sentinel-home shape
  10.96→10.89KiB. Gate baseline updated. Bundle criterion remains
  formally UNMET-inherent at final floor (report attribution).

### Final micro-trims: flatten + typeof-drop + no sourcemap upload (2026-12-13)
- Stub-measured on copies first (wrangler dry-run, deterministic):
  flatten shape `_inner` wrapper −52B, drop always-true
  `typeof stub.handleStillEvent` in specialized worker −39B,
  `upload_source_maps:false` (specialized only) −34B; inline-collect
  single-copy stub 0B (already deduped — rejected as no-op).
- Shipped combined: shape minimal 4,153→4,028B JS (4.06→3.93KiB
  upload / 1.82→1.77 gzip, measured twice); generalized specialized
  minimal 6.72→6.58KiB; shape sentinel-Home 5.70KiB. Esbuild-alone:
  shape-min 3,975→3,838B, shape-home 5,776→5,639B.
- CPU/heap (`bench-shape-cpu.mjs` x2): 1.82→1.66µs/op, +0.9→+0.4B/op
  (one less promise/event). Paired local cold x3: shape median
  ~14.9ms vs JS ~11.7ms — unchanged, no cold claim.
- Proof: 164 differential tests, specialized e2e (10.82KiB, exact
  alerts), live shape workerd smoke. Gate baselines updated
  (6.58/2.67, 3.93/1.77). Bundle criterion stays UNMET-inherent
  (3.93KiB vs JS fleet 4.32KiB class / minimal JS 1.17KiB, 3.4×).

### Phase 3 criteria formally rescoped (2026-12-13)
- Claim audit: no "fastest/outperform/match-or-beat" claims found in
  README/SPEC/COMPARISON beyond hedged, evidence-bound statements.
- PHASE3_PERFORMANCE_REPORT.md gains formal rescope section: original
  criteria (consistently outperform; match/beat bundle/memory/startup)
  recorded NOT MET / PARTIAL on identical-rig evidence (prod sustained
  214.2 vs 214.3 req/s; latency pooled -0.06ms noise; bundle 3.93KiB
  vs JS minimal 1.17KiB; local cold ~14.9 vs ~11.7ms; CPU 1.66 vs
  0.17us/op proxy). Rescoped demonstrated claim = parity + infra-cost
  advantages (quota, fan-out 80x, crash-dup 48->0, 1 row/event) +
  permanent gates. "Fastest Workers language" explicitly not claimed.
- Docs-only change; no code/gate-baseline change.

### Phase 3 closed by owner decision A (2026-12-13)
- Owner accepted the rescoped parity-plus-infrastructure-cost goal in
  place of the original fastest/match-or-beat objective. Phase 3 is
  closed at code HEAD ff0bc06, rescope at 1eb13f0;
  docs/PHASE3_PERFORMANCE_REPORT.md preserved exactly as documented
  (measurements, verdicts, floor attribution unchanged).
- Current achievement: production parity with optimized JS plus
  substantial infrastructure-work elimination (polling->alarms,
  fan-out 80x fewer RPCs, crash duplicates 48->0, 1 storage row/event).
- Not achieved: fastest execution, smallest bundles, superior memory
  efficiency (bundle 3.93KiB per-shape vs JS minimal 1.17KiB; local
  cold ~14.9 vs ~11.7ms; CPU/heap above JS minimal model). No
  "fastest Workers language" claim is made.
- Semantics frozen for benchmark purposes: authentication, body
  limits, notification guarantees, budget enforcement, alarm
  scheduling, and all other guarantees must not be weakened to chase
  benchmark numbers. Future performance work requires a concrete,
  measurable hypothesis and architectural improvements that preserve
  all existing semantics while reducing implementation cost; no
  speculative optimization and no reopening of completed work without
  such a hypothesis. Regression gates preserved as-is
  (scripts/perf-gate.mjs baselines 6.58/2.67 specialized, 3.93/1.77
  per-shape). Hyperdrive remains permanently excluded.

### Phase 4 initiated: Stage 1 profiling complete (2026-12-13)
- Owner opened Phase 4 (architectural performance breakthroughs,
  semantics-preserving). Phase 3 verdict unchanged; PHASE3 report
  untouched (historical baseline).
- Stage 1 deliverable: docs/PHASE4_PROFILING_REPORT.md — compiler,
  runtime/memory, and benchmark-methodology audits (3 subagents +
  main-agent esbuild-metafile attribution). No code modified.
- Top measured bottlenecks: nodejs_compat tax on lite/ai (~12.5KiB
  upload stub; single AsyncLocalStorage import), DurableFx clone
  ~570us of 641us/send at cap [LOCAL-NODE], fxSeen 55-61KB inside
  every blob flush, feature-independent engine/do-base floor (91%
  of minimal-full), per-actor template duplication (+1,849..6,942B
  per extra actor), slice 630 cursor puts/10k job.
- Ranked experiments E0-E8 with measurable acceptance criteria;
  E0 = equivalent-semantics JS twin + workerd counting rig
  prerequisites. Implementation awaits owner review of the report.
  Regression gates preserved unchanged.

### Phase 4 E0 benchmark foundation complete (2026-12-13)
- Repaired 3 broken harnesses (perf-audit parseDue import + slice/
  parseDue injection; hook-bench + proto-opt-runtime slice factory
  injection) — all rc=0. Fixed bench-phase3-cpu identical finite/
  unlimited arms (finite 1.681 vs unlimited 1.064us/op single-run).
- bench-equivalent-home: equivalent-semantics JS twin (auth, body
  caps, budgets, journal, alarm cadence, webhook) with differential
  gate tests/equivalent-twin.test.ts 5/5 (400-step trace, budget
  gates, webhook, worker auth) — re-run by paired-bench pre-flight.
- bench-counting workerd counting-KV rig: small 227B 4.5us/op,
  46KB 65us/op, 93KB 285us/op, list1000 1110us/list [LOCAL-WORKERD].
- scripts/paired-bench.mjs ABBA protocol (rig labels, pinned
  estimator, distributions/signs/bootstrap CI, raw JSON in
  results/p4-e0/): node-cpu Home ping Still 3.339 vs twin 2.997
  us/op (paired +0.302, 0/7); latency parity (-0.057ms, 4/4);
  cold Still 54.4 vs twin 32.4ms median (confounds documented);
  bundle DET reproduced exact (twin 6.15KiB > shape-Home 5.70KiB).
- Gates: perf-gate preserved + twin bundle baseline added
  (deterministic x2); latency/cold/CPU ratios report-only until
  >=3 sessions calibrate. Phase 3 baselines reproduced (bundles
  exact, perf2 0.338, shape-cpu 1.72); prod sustained NOT rerun.
- docs/PHASE4_E0_REPORT.md records proven/partial/unknown.
  No E1-E8 implemented; no src changes; Phase 3 report untouched.
  Awaiting owner review before E1.

### Phase 4 E1 complete: nodejs_compat only for fx builds (2026-12-13)
- ALS moved from do-base to do-fx (lazy init; fxRun/fxWorkKey hooks
  with direct-call base defaults). Lite/ai graphs now have zero
  node:* imports; compiler omits nodejs_compat unless bindingsOn.
- Measured deterministic x2: minimal-full 41.75->29.25KiB upload
  (13.46->9.50 gzip), sentinel 51.64->39.11 (16.60->12.63); fx
  variants (do-bindings/do.js) retain flag+ALS (49.42/53.88KiB).
  Own-code esbuild bytes -38/-40B; delta is polyfill removal.
  Bundle win only — no runtime perf claimed (perf2 unchanged
  0.343-0.368 vs 0.361 baseline, drift band).
- Proof: new compiler (E1) config test (flag iff bindings variant);
  fx e2e PASS (job:7 deduped, job:8 processed); flag-free ai+lite
  workerd boots; prod sentinel smoke deploy/ping/state/delete PASS.
  perf-gate baselines updated (sentinel/minimal above).
- docs/PHASE4_E1_REPORT.md; raw bundle JSON results/p4-e1/.
  No semantics changed; Phase 3 report untouched. Awaiting owner
  review before E2.

### Phase 4 E2 complete: DurableFx clone elimination (2026-12-13)
- Whole-row JSON deep clone (load+persist, 2x/send) replaced by
  structural snapshots (row/arrays/entries copied; bodies owned-
  cloned once at entry creation). Entries are never mutated
  post-creation; ordering/puts unchanged (2/send).
- Paired ABBA (bench-fx-send, replica control, 3 sessions):
  1,113-1,135 -> 34.8-35.0 us/send at cap (142,249B row), signs
  7/7 x3 sessions, target <=200us met ~5.7x margin. Serialized
  bytes identical; 0 GC events in-loop both arms; retained-heap
  proxy anomaly documented, not used as allocation evidence.
- Proof: boundaries ALL HELD (S1-S7), crash bench dup 48->0, fx
  e2e PASS, 2 new mutation-isolation tests (by-ref store: caller
  body mutation + snapshot isolation). New perf-gate fx-send
  <=200us check (measured 34.0). 172 tests, verify rc=0.
- Limitation: win is [LOCAL-NODE] clone CPU; workerd persists still
  serialize row at platform put (counting rig) — E3 territory.
  Object bodies JSON-normalized at journal time (documented).
- docs/PHASE4_E2_REPORT.md; raw results/p4-e2/. Awaiting review
  before E3.

### Phase 4 E3 complete: compact fxSeen v2 encoding (2026-12-13)
- meta:fxSeen v1 {ids} (61,449B at cap) -> v2 packed string
  {v:2,g,e} 9,283B (-85%), same blob key/flush (atomicity preserved;
  separate-row design rejected: breaks seen+handler atomicity).
- Workerd counting rig [LOCAL-WORKERD]: put+get 85->15us/iter packed
  (nested-pair variant measured 225us and rejected — graph nodes
  dominate serialization; flat array 75us). Ops counts unchanged.
- Placement lesson: first cut put encoder in do-base; perf-gate
  caught lite/ai bundle growth (+1.67KiB), fixed by moving encoder
  to do-fx override (incremental O(1) append/evict, load compaction,
  dual-read v1). Lite/ai bundles back to exact E1 baselines; fx
  example 51.47KiB flag retained.
- Proof: 3 new E3 tests (size<=12KB, migration+edge round-trips,
  multi-inc FIFO vs reference model reload-per-add); boundaries
  ALL HELD; fx e2e PASS (adapter path). 175 tests, verify rc=0.
- Limitations: rollback to pre-E3 code loses dedupe window (v2
  unreadable); decode ~180-232us once/wake (break-even ~6-7
  flushes/wake on CPU; bytes always saved). docs/PHASE4_E3_REPORT.md,
  results/p4-e3/. Awaiting review before E5/E6.

### Phase 4 E6 complete: capability-driven code generation, mixed result recorded (2026-12-13)
- Extracted derived evaluation, parse-due apply, aggregate engine
  bookkeeping + push drain into single impl modules (derived.ts new;
  aggregate.ts/parseDue.ts extended), provided by generated subclass
  only when the program declares the capability (phi/slice pattern).
  No per-actor duplication, no new variants. Standalone Engine now
  requires explicit injection for derived/setExpr/parse-due/agg
  (explicit errors; all in-repo callers updated).
- Webhook extraction prototyped + REVERTED: +850B on every default
  build, savings only via --no-webhook opt-out (env-driven capability
  cannot be program-gated by default). Removed entirely.
- Measured esbuild vs pre-E6 (worktree attribution): sentinel -311B,
  bulk-slice -713B, no-setExpr -745B (wins where capabilities absent);
  minimal-setExpr +403B, calc +403B, durable-fx +405B, aggregate
  +1,629B (plumbing tax where capabilities used; worst case agg+derived).
  Module exclusion metafile-verified (derived.js absent when unused).
- Runtime: perf2 ping 0.364-0.373 (drift band), derived recompute
  8.338 vs 8.280 (+0.7%); aggregate + fx e2e PASS in workerd; no prod
  redeploy in E6 (documented). Perf-gate baselines updated to measured
  (sentinel 39.00/12.54 locked win; minimal 29.88/9.71 codifies plumbing).
- docs/PHASE4_E6_REPORT.md; results/p4-e6/. 175 tests, verify rc=0.
  Awaiting owner review; E5 not started.

### Phase 4 E6 closed by owner review; E5 complete (2026-12-13)
- E6 accepted/closed exactly as documented (mixed results preserved;
  class-bound floor NOT claimed eliminated; exclusions, regressions,
  webhook rejection, perf-gate baselines all stand). No E6 changes.
- E5: multi-actor specialized/per-shape templates now emit shared
  helpers once per file (fetch/notify/persist/dayRoll/next+syncAlarm/
  alarm/init in shape; fetch/notify/webhook/recompute/syncAlarm/
  alarm-inner/callHook/getState in spec), gated on >=2 actors —
  single-actor outputs byte-identical (E1/E3 baselines intact).
- Measured esbuild 2-actor: shape-min 5,688->4,717B, spec-min
  9,140->8,135B, shape-Home 9,735->7,352B, spec-Home 17,815->14,862B
  (marginals -38%..-58%); gzip +0.08..0.15KiB (repetition loss) reported.
- Proof: 4 new multi-actor differential tests (shape+spec, incl spec
  blob equality, distinct constants/state isolation); generated-app
  typecheck clean; multi CPU pre/post median 0.130 vs 0.131us/op;
  workerd smoke (state isolation, independent cadences). 179 tests,
  verify rc=0. Spec _init/_loadCaches/_rollDay/_inner remain per-actor
  (documented). docs/PHASE4_E5_REPORT.md, results/p4-e5/.
  Awaiting owner review; no further stage started.

### Phase 4 cumulative consolidation complete (2026-12-13)
- Documentation/verification audit only: no source, compiler, gate,
  or baseline changes. Every material E0-E6 claim re-run under E0
  paired protocol (differential gate first, ABBA, distributions,
  raw JSON in results/p4-cumulative/); Phase 3 report + E6 closure
  preserved exactly.
- Reproduced: bundles deterministic (sentinel 39.00/12.54, minimal
  29.88/9.71, shape-home 5.70 vs twin 6.15KiB); fx send 37.2us vs
  replica 1,116.5us (paired +1,071 CI excl 0); counting fxseen-v1
  61,449B/80us -> v2packed 9,283B/15us; node-cpu Still 3.369 vs
  twin 3.076us/op (paired +0.283, 0/7 — second session agrees);
  latency parity (Δ-0.071 CI incl 0, 4/4); cold Still 52.5 vs twin
  32.5ms (paired +20.3, 0/7; confounds documented); perf2/shape-cpu
  in drift bands. 179 tests, verify rc=0.
- Verdict (docs/PHASE4_CUMULATIVE_REPORT.md): original fastest/
  most-resource-efficient goal FAILED on current evidence. Proven
  vs equivalent JS: only per-shape Home bundle -6.8%. Parity:
  latency/ops. Proven disadvantages: in-process CPU ~9% slower,
  dev cold slower (partially proven, cause unattributed). Memory:
  UNPROVEN (no valid allocation rig). Prod: UNPROVEN in Phase 4
  (not rerun). E6 regressions + webhook rejection preserved.
- Ranked next bottlenecks documented (mixin composition prototype,
  cold attribution, handler CPU profile, fxintent workerd e2e,
  spec _init/_loadCaches factoring, allocation rig). Awaiting
  owner review; no new optimization stage begun.

### Phase 5 Stage 1 complete: CPU attribution, no code changes (2026-12-13)
- Reproduced twin CPU gap 3rd session: Still 3.334 vs twin 2.990
  us/op paired Δ+0.318 CI[0.305,0.346] signs 0/7 (ABBA).
- Attribution (ablations interleaved): handler ex-persist/sync
  identical both arms (0.279 vs 0.285us); _now calls 2=2; syncAlarm
  ~0.02-0.07us. Delta lives entirely in persist: structuredClone of
  Still m 2.084 vs twin 1.843us (Δ+0.241 ≈ full gap); stringify equal.
- Major finding: per-shape journal-in-row scales per-event persist
  with journal size — alarm workload rep0 Still 1,058.6us/op &
  113,142 putB/op vs twin 6.58us/336B and spec 10.7us/154B. Full/spec
  keep journal in passthrough rows; only shape embeds it in hot row.
- Cold separately: paired-fetch disparity reproduced (+20ms) but
  staged-curl shows root/warm parity, gap in first-ping variance —
  rig-confounded, unattributed. Memory: proxies only, no allocation
  claim (GC events 0 in-loop both arms from E2 pattern).
- Top hypotheses: H1 shape journal extraction to notif rows
  (predicted ping parity + alarm ~10us class; migration dual-read),
  H2 workerd persist-cost validation first, H3 cold attribution.
- docs/PHASE5_STAGE1_REPORT.md; scripts/bench-cpu-attribution.mjs;
  results/p5-stage1/. No src/baseline changes. Awaiting owner
  approval for Stage 2.

### Phase 5 Stage 2 complete: shape journal extraction validated + implemented (2026-12-13)
- Stage A [LOCAL-WORKERD] counting: in-row journal at cap 510us/alarm
  & 158KB put/op vs separate rows 25us & 541B/op; empty-journal equal
  class (10us). Gate passed before any code change.
- Stage B: shape notifications move from hot main row to notif:<seq8>
  rows (full/spec representation); notifSeq stays in main (same-flush
  commit). Legacy in-row journals migrate idempotently on load
  (rows first, then clear+put; crash re-migrates safely). Crash window
  now equals canonical Engine semantics (documented) — shape previously
  had stronger-than-Engine atomicity, traded explicitly. Rollback to
  pre-fix code on migrated state is unsupported (documented).
- Results: paired node-cpu Δ vs twin +0.318 -> +0.056us/op (CI
  [0.009,0.118], signs 0/7 — residual reported); alarm rep0
  1,058.6 -> 6.603us/op vs twin 6.623 (parity); clone-shape identical
  226B/1.855vs1.854us. Bundle +286B/actor (shape-min upload
  3.93->4.21KiB; perf-gate baseline updated once, justified).
  Notify events: 2 puts + cap delete (was 1 huge put) — ops up on
  notify path, bytes down ~300x at cap.
- Proof: migration/crash-idempotence/cap tests ×2 new; twin gate
  reads via public route (5/5); boundaries held; workerd multi smoke
  ✓. 181 tests, verify rc=0. docs/PHASE5_STAGE2_REPORT.md,
  results/p5-stage2/. Awaiting owner review for Stage 3.

### Phase 5 Stage 3 complete: mixed-workload validation (2026-12-13)
- Validation only (zero src diff): differential gate first, then
  LOCAL-NODE mixed (shape/spec/twin, 30k seeded steps + burst),
  journal scaling 0/100/1000, multi-actor isolation, and
  LOCAL-WORKERD concurrent burst/alarm cycles (shape vs spec).
- Results: sustained journals byte-identical across all 3 arms;
  shape≈twin ping/alarm (3.386/7.116 vs 3.291/7.143us); spec slower
  in Node rig (4.55/8.05us); shape ping flat vs journal size
  (3.243->3.407us, putB 226->241B); workerd burst parity
  (276 vs ~260-276 req/s, seq p50 7.91 vs 8.11ms); isolation+ordering
  hold in Node and workerd all rounds.
- Failure injection (3 new tests): crash after notif-row put ->
  documented seq-reuse overwrite (Engine parity, pinned); crash
  mid-migration -> idempotent recovery; notif-put failure -> no
  phantom. Storage ops shape≡twin sustained (44,594 puts both).
- Classifications: mixed parity/isolation/recovery PROVEN; CPU
  advantage over twin FAILED (residual +0.056us/op remains);
  memory UNPROVEN; prod PARTIALLY PROVEN (no deploy; rollback
  forward-only documented). docs/PHASE5_STAGE3_REPORT.md,
  results/p5-stage3/. 184 tests, verify rc=0. Awaiting review.

### Phase 5 Stage 4 complete: production readiness audit + bench prep (2026-12-13)
- Audit only: no deployment, no src/baseline changes. Migration
  crash windows enumerated (W1-W7 table in report); migration is
  rows-first/idempotent; seq-reuse overwrite window equals Engine
  parity and is invisible to contiguity checks (documented).
  Rollback past migration = forward-fix only (pre-fix code faults
  on migrated state); detection via deployment inventory (routes
  cannot distinguish formats). Runbook: staging-first deploy,
  probe gates, abort criteria (>1% errors, seq gaps, non-200),
  forward-recovery = redeploy current build.
- Delivered scripts/prod-bench.mjs (guarded: refuses non-localhost
  without --prod and vice versa; ABBA rounds, per-round fresh
  instances, mixed/alarm/cold modes) + scripts/probe-journal-health.mjs
  (read-only seq contiguity/ts/target checks). Dress rehearsal
  [LOCAL-WORKERD] clean: 0 errors, parity req/s, probe OK (14 seq).
  Two rehearsal bugs found+fixed (JSON parse guard, budget-cap
  instance rotation). PROD results: none — UNPROVEN pending approval.
- Residual CPU gap: +0.056/+0.077/+0.050us/op across 3 post-fix
  sessions (CIs exclude 0) — repeatable ~2% in-process, not
  attributable to any ablated op; 0.03% of workerd latency =
  not meaningful at prod scale. Hypotheses ranked (shape alignment,
  collector try removal, accept-as-noise-floor); none implemented.
- docs/PHASE5_STAGE4_REPORT.md; results/p5-stage4/ (node-cpu x2,
  rehearsal). 184 tests, verify rc=0. Awaiting owner review;
  no Stage 5 begun.

### Phase 5 Stage 5A complete: pre-deployment review, approval pending (2026-12-13)
- Read-only prod inventory verified: still-sentinel
  f608483f (2026-12-12, full backend + nodejs_compat), still-vec-probe
  fe2399ab, still-cache-probe 2d9d4b56; still-p4e1-sentinel absent
  (deleted). NO per-shape production deployments exist — Stage 2
  migration has zero current prod exposure. No mutations made.
- Runbook re-audit: migration rows-first/idempotent windows W1-W7;
  probe blind spot (seq-reuse overwrite invisible to contiguity)
  explicitly acknowledged; rollback forward-fix only; detection via
  deployment inventory (routes cannot distinguish formats).
- Benchmark prep fixes: prod-bench volume guard (max-per-arm-round,
  default 1200 < 1500/day cap; per-round fresh instances already in
  script) + bootstrap CIs in paired stats. Alarm-cycle prod compare
  needs short-interval twin variant (prep item P-1, separate approval).
- Exact canary proposed (separate approvals): new worker
  still-p5-canary (fresh storage, short-interval shape build),
  optional legacy two-step migration canary, optional sentinel
  redeploy — each itemized with commands/abort criteria/cleanup in
  docs/PHASE5_STAGE5_REPORT.md §4-§6. Approval record: PENDING.
- Classifications: inventory/migration-logic PROVEN; prod perf
  UNPROVEN (no runs); fastest goal FAILED (stands). 184 tests,
  verify rc=0, zero src diff. STOPPED for owner approval before
  any production mutation.

### Phase 5 Stage 5B preflight complete: canary approval requested (2026-12-13)
- Steps 1-2 only (no deployment): HEAD 682090d clean tree verified;
  account unchanged; still-p5-canary confirmed absent (API 10007);
  still-sentinel still f608483f. Exact artifact built locally from
  HEAD: short-interval Home shape program, dry-run 5.97KiB/2.49KiB
  (matches Stage 2 deterministic), no compatibility_flags, HOME DO
  binding, hashes recorded in report + results/p5-stage5b/.
- Fresh-storage guarantee: script never existed → no DO namespaces/
  instances/data; smoke traffic <15 pings vs 1500/day cap.
- Approval request presented with exact commands, expected effects,
  abort criteria (probe exit1/non-200/seq gaps/>1% errors), and
  cleanup (wrangler delete + absence verify; inert DO residue noted).
  Probe seq-reuse blind spot explicitly acknowledged.
- docs/PHASE5_STAGE5B_REPORT.md records plan + PENDING approval.
  No Step 3 execution, no twin/legacy/A-B/P-1. Awaiting explicit
  owner approval for the fresh-storage canary only.

### Phase 5 Stage 5B executed: fresh-storage canary PROVEN, deleted (2026-12-13)
- Executed under explicit owner approval for the exact Stage 5B
  scope only (after one continuation message correctly treated as
  non-approval and stopped). Artifact hashes re-verified identical
  to preflight; deployed still-p5-canary v26098a4e 14:46:09Z.
- Smoke PASS in production: ping 200 {ok:true}; state lastSeen=ping ts;
  alert+escalate at exactly +2000ms (seq1,2 -> [owner]); journal
  probe exit 0 (contiguous seqs 1-4 incl. refires, targets ok).
- Cleanup verified: wrangler delete success; absence via API 10007 +
  URL 404; still-sentinel untouched f608483f. DO namespace residue
  UNVERIFIED (no CLI listing; inert, not claimed deleted).
- No performance claim from smoke (by design). Classifications +
  timeline in docs/PHASE5_STAGE5B_EXECUTION_REPORT.md. 184 tests,
  verify rc=0, zero src diffs. Stage 5C requires separate approval.

### Phase 5 Stage 5C-A/B complete: production A/B readiness (2026-12-13)
- Read-only revalidation: HEAD clean, prod inventory unchanged
  (sentinel f608483f, vec/cache probes), still-p5-canary still
  absent. Stage 5B DO residue (<1KB) UNVERIFIED — no CLI namespace
  listing in wrangler 4.173.1; untouched, needs separate approval.
- P-1 short twin created (bench-equivalent-short, constants-only
  diff from canonical): differential 300-step + exact 2s alert
  timing tests pass. Body-limit equivalence test added (401/
  stream-through/DO 413 paths identical both arms — pre-read gate
  unreachable by design, DO collect cap is operative limit).
- Rehearsal found+fixed real twin bug: _allNotifications .map on
  workerd ListIterator (masked by Node fakes) — fixed in both
  twins, gate re-passed 8/8. prod-bench hardened: 30s request
  timeout, --cold-trials param (bootstrap CIs from 5A verified).
- Local rehearsal (shape-short vs twin-short, [LOCAL-WORKERD]):
  0 errors, req/s parity, paired p50 Δ+0.168 CI[-4.72,+0.27]
  (parity in noise), alarms grew both arms, probe OK. NOT prod data.
- Exact 5C execution plan + approval items in
  docs/PHASE5_STAGE5C_REPORT.md (3 new workers max, abort criteria,
  >=10 rounds/>=7 cold/>=2 sessions for any claim). Approval
  PENDING — no deployment. 187 tests, verify rc=0, zero src diffs.

### Phase 5 Stage 5C executed: canonical parity PROVEN, short comparison ABORTED (2026-12-13)
- Executed under explicit owner approval (exact §5 scope). Pre-checks
  pass (hashes identical, names absent, gate 8/8). Deployed
  still-p5-canary d49ee0c4, still-p5-twin 1780a32e,
  still-p5-twin-short 2aab179f; pre-probes exit 0 all three.
- Canonical ABBA [PROD] (8s x10, conc10, volume-guarded): 0 errors;
  paired p50 delta -7.11ms CI[-19.9,+8.6] signs 6/4 = parity within
  noise. Superiority FAILED (CI includes 0).
- Short comparison ABORTED by criteria: Still errors 13-63%/round
  vs JS 0. Root cause proven by accounting: same per-round instance
  names reused across canonical+short phases on canary worker ->
  1500/day budget exhausted mid-short-run (429 path measured);
  JS arm on fresh worker unaffected. Benchmark-design flaw (guard
  counted per-run not per-instance-lifetime), not a Still defect.
  Short latency/alarm data invalid+discarded as evidence (raw kept);
  cold trials + post-probes not run (abort path). No retry attempted.
- Cleanup: all 3 workers deleted + absence verified (10007 x3);
  sentinel untouched f608483f. DO residue UNVERIFIED (no CLI).
- docs/PHASE5_STAGE5C_EXECUTION_REPORT.md; results/p5-stage5/.
  187 tests, verify rc=0. Rerun needs lifetime-volume guard fix +
  fresh approval. Awaiting owner review.

### Phase 5 Stage 6 complete: benchmark integrity repaired (2026-12-13)
- Root cause PROVEN exactly: canonical+short successes per instance
  sum to 1500 in all 10 rounds (repro script + raw reconstruction);
  canonical results remain valid (first-use instances, 0 errors),
  short-arm data invalid (429 path) and preserved as labeled.
- Repair: scripts/prod-bench-ledger.mjs — phase-namespaced instance
  identities, persistent atomic ledger counting EVERY issued request,
  round-start refusal (alreadyConsumed + plannedMax > cap), mid-round
  lifetime ceiling, phase-mismatch refusal. prod-bench integrated
  (--phase-id required, --ledger-file, --instance-budget-cap).
- Tests: 5 ledger unit tests (sequential-phase accumulation, failure
  counting, mismatch refusal, naming, concurrent independence).
- Local rehearsal [LOCAL-WORKERD]: fresh phase clean 0 errors →
  same phase+ledger with cap 900 REFUSED round 0 pre-request (exit1,
  ledger unchanged) → fresh phase clean 0 errors. Zero budget 429s
  under approved plan locally.
- Exact prod rerun plan + approval request in
  docs/PHASE5_STAGE6_REPORT.md §6D. 192 tests, verify rc=0, zero
  src diffs, no prod mutations. Awaiting owner approval to rerun.

### Phase 5 Stage 5C executed: ABORTED at pre-probes, cleaned up (2026-12-13)
- Executed under explicit owner approval (exact §5 scope) after a
  prior continuation was correctly treated as non-approval.
  Pre-checks passed (hashes identical to Stage 5B, names absent,
  gate 8/8). Deployed canary fe01f348 / twin a0c08533 / twin-short
  19e9a48f at 15:25:34Z.
- Abort: pre-benchmark probes exit 1 on ALL THREE (500s); diagnostic
  curls isolated it: roots 200 everywhere, twin pings 200, canary
  ping HTTP 500 error 1101 (worker exception) — still canary DO
  routes failing despite byte-identical artifact to working Stage 5B.
  Benchmarks/cold NOT run; no retries (one diagnostic curl round only).
- Cleanup: all 3 deleted + absence verified (10007 x3, URLs 404);
  sentinel untouched f608483f. DO residue UNVERIFIED (no CLI).
- Root cause UNPROVEN: leading hypothesis is DO namespace reuse
  from Stage 5B canary (same name+class) with overdue alarm/state
  poisoning first requests — undiagnosed per abort discipline.
  Rerun should use a fresh worker name + tail diagnostics under
  separate approval. docs/PHASE5_STAGE5C_EXECUTION_REPORT.md;
  results/p5-stage5/ (canonical/short JSONs from Stage 5C + ledger
  none — abort preceded benchmarks; Stage 5C canonical data stands).
  192 tests, verify rc=0. Awaiting owner review.

### Phase 5 canary incident investigation complete: no code defect reproduced (2026-12-13)
- Local-only investigation of Stage 5C canary 500/1101 (no prod calls).
  Artifacts byte-identical 5B vs 5C (diff+hashes re-verified);
  config identical; twins healthy same window.
- Reproductions all PASS locally: Node crafted Stage-5B-final reused
  state (+8s/+2h/+30d overdue alarm) and workerd kill/restart cycle
  with persisted state — ctor/ping/alarm/fetch all healthy. State-shape
  and overdue-alarm hypotheses ELIMINATED locally.
- Leading hypothesis (PARTIALLY PROVEN): DO namespace/class binding
  mismatch on redeploy-after-delete (same script name, orphaned
  namespace from Stage 5B, class redeclared new in migration v1) —
  only explanation consistent with all evidence; mechanism NOT
  locally observable (Miniflare lacks delete/redeploy lifecycle).
  Original prod state cannot be reconstructed (workers deleted).
- No source fix: no reproduced defect; speculative hardening rejected.
  Rerun proposal: fresh worker name (new namespace) + wrangler tail
  capture on first ping, separate approval required.
- docs/PHASE5_CANARY_INCIDENT_REPORT.md; repro scripts +
  results/p5-incident/ committed. 192 tests verify rc=0 (see log).
  Awaiting owner decision: fresh-name diagnostic vs close as platform-bound.

### Phase 5 Stage 8 A/B complete: fresh-namespace diagnostic preflight (2026-12-13)
- Read-only revalidation: HEAD 229acd2 clean; sentinel/vec/cache
  versions unchanged; still-p5-canary/-twin/-twin-short still absent;
  still-p5-canary2 verified never deployed (10007). DO residue from
  5B/5C remains UNVERIFIED (no CLI namespace listing), untouched.
- Exact diagnostic artifact built from HEAD: actors/index hashes
  identical to Stage 5B/5C (only wrangler name differs), dry-run
  5.97KiB deterministic. Fresh-namespace guarantee is by construction
  (never-created script ⇒ no prior namespace), with CLI limitation noted.
- Local validation: Node reused-state repro all-pass on canary2
  artifact; workerd fresh-boot smoke + kill/restart overdue-alarm
  cycle healthy, probes exit 0; wrangler tail flags verified
  (--format json/pretty). diag-canary2.sh prepared with APPROVED=1
  mechanical gate (refusal verified), tail-before-first-ping order.
- docs/PHASE5_STAGE8_PREFLIGHT.md = approval request (exact commands,
  abort criteria, volume <15 req vs 1500 cap, cleanup). Approval
  PENDING — no deployment. Awaiting explicit owner approval for
  Stage D fresh-name diagnostic only.

### Phase 5 Stage 8D executed: fresh canary also 1101 — quota refusal captured (2026-12-13)
- Executed under explicit owner approval (exact §4 scope). Pre-checks
  pass (hashes identical, names absent, gate 8/8). Deployed
  still-p5-canary2 vccd30831 16:31:26Z; tail --format json started
  BEFORE first ping; single ping 16:32:03Z -> HTTP 500/1101.
- Root cause for THIS deployment PROVEN by tail: exception
  "Exceeded allowed volume of requests in Durable Objects free
  tier" at RpcProperty dispatch (index.js:1:5916), handler never
  ran. Fresh namespace fails identically -> namespace-reuse as sole
  cause REFUTED. Stage 5C mechanism PARTIALLY PROVEN (same surface;
  twin asymmetry + quota granularity unknown, no tail then).
- Abort discipline followed: no retry, no smoke/probe/bench traffic
  beyond the single diagnostic ping. Cleanup: canary2 deleted,
  absence verified (10007; URL 500 edge residue noted); sentinel
  f608483f untouched. DO residue UNVERIFIED (no CLI).
- No code defect found; no source fix (identical artifact healthy
  in Stage 5B prod + all local rigs). Next: owner checks DO usage
  dashboard for quota window, then separately-approved rerun.
- docs/PHASE5_STAGE8_REPORT.md; tail raw in results/p5-stage8/.
  192 tests verify rc=0. Awaiting owner review.

### Consolidated limitations (post-breakthrough)
- Durable effects: effectively-once processing only within bounded
  windows (producer done-logicalKey + consumer seen, both 1,024);
  unkeyed producer re-execution can duplicate (documented ship rule);
  external non-idempotent handler effects not covered; bindings-variant
  bundles +~8KiB upload (static import; lazy split measured worse).
- Certificates: admitted-load bounds only (flood attempts bill platform
  invocations outside the bound); rows/notifications conservative
  (≤2.6× observed); deadline alarms loose (8×, tiny absolute); AI bound
  caps the estimate, not true billed neurons (verbose-reply case ~35×);
  slice bound conditional on chunk completion (F1).
- Aggregates: v1 compute O(members) per query (no sharding/histograms);
  wiped-storage seq restart known limitation (boot-epoch future work);
  write-heavy fleets lose (crossover ≈3 writes:read) — opt-in only.
- Production: sentinel redeployed with new runtime — Startup still 4ms,
  smoke PASS. Cache API production-proven via custom domain (above).
  Hyperdrive: **skipped per owner decision (2026-12-13)** — integration
  checkbox, not Still's differentiating value; turnkey script remains
  in-tree if ever resumed, tunnel experiment fully torn down.
  Local cold-start vs JS gap unchanged (snapshot economics; production
  Startup is the comparable figure).

### Next
- Production deploy + live Vectorize: **done 2026-12-12** (see above).
  Remaining production-only proofs: Hyperdrive→Cloudflare-reachable
  origin DB, Cache API on a custom domain (DEPLOY.md §9).
- Cold-start gap (~15ms Still vs ~12.1ms JS median, local workerd): only
  revisit with production data — local isolates re-evaluate top-level
  code that production snapshots skip (RESEARCH-3.md §1).
- Wasm kernels: revisit only on a profiled workload with ≳100k-node or
  hundreds-of-evals-per-request evidence (current e2e delta ~0).
- Full verify suite re-run after each change, commit.

### Product documentation overhaul (2026-12-13)
- Documentation only; no src changes, no production calls. README
  completely rewritten (old text claimed 100 tests, "not yet deployed",
  Phase 1/2 latency advantages, and a stale roadmap; all superseded).
- New current guides: docs/INDEX.md (map of all docs incl. history),
  GETTING_STARTED.md, LANGUAGE_REFERENCE.md, ARCHITECTURE.md (with
  Mermaid pipeline diagram), CLOUDFLARE_GUIDE.md,
  PERFORMANCE_AND_LIMITATIONS.md (labeled rigs, negative results,
  limitations table), DEVELOPER_GUIDE.md, DESIGN_AND_POSITIONING.md
  (honest vs-TypeScript answer), STATUS_AND_ROADMAP.md (implemented /
  experimental / incomplete, undated measurement-driven candidates),
  DOCUMENTATION_AUDIT.md (10 mismatches flagged, none silently fixed).
- Audit highlights: checker warning text says `neurons N/day` but the
  parser rejects `/day` there (verified both spellings); SPEC.md AI
  non-goal sentence and copied-runtime list are stale; DEPLOY.md status
  paragraph and RUNTIME.md P0 findings are dated snapshots superseded by
  current code (hook promise forwarding at do-base.ts fx wrapper, alarm
  hint seeding on cold wake); VS Code grammar lags keywords; PROGRESS
  "Next" bullets superseded by later entries in this same file.
- Verified this session: npm run build, npm test 192/192, still check on
  all 16 examples, cert on sentinel, full/specialized/per-shape builds
  of a minimal program, wrangler dry-runs, perf gate PASS (sentinel
  39.00 KiB, minimal 29.88, spec-min 6.58, shape-min 4.21, twin 6.13),
  scripts/e2e.sh local smoke (ping 200, alert+escalate at 2s timeout).
- Positioning now carried by verified strengths only: expectations and
  budgets as checked syntax, one-alarm scheduling, enforced budgets plus
  cost certificates, journaled notifications with replay, durable queue
  effects (effectively-once in-window, honestly labeled), opt-in
  aggregates/quorum. Parity (not superiority) vs equivalent JS stated;
  memory claim explicitly unproven; fastest-language goal remains FAILED
  per Phase 3 Decision A and Phase 4 cumulative audit.
- README visual overhaul (same commit, amended per owner instruction):
  hero SVG logo, shields badges, architecture SVG, bundle-size chart SVG,
  and parity/structural-savings SVG under assets/, all generated from the
  measured numbers above with rig labels in-chart. A third chart,
  perf-wins.svg, shows labeled wins only (aggregate RPCs vs fan-out,
  fx CPU and fxSeen bytes vs earlier builds, bundle vs pre-Phase-4,
  alarm-path fix, narrow per-shape bundle win vs twin). Performance section now
  leads with charts plus a rig-labeled table; claims unchanged (parity
  shown as parity, memory explicitly unproven). No new commit created.

### Audit fixes: checker/parser messages, SPEC lines, VSCode grammar (2026-12-13)
- Decided next step after the documentation overhaul: close the verified
  defects flagged in docs/DOCUMENTATION_AUDIT.md items 2, 3, 4, 9, 10.
  Production rerun remains quota-blocked (owner dashboard check first);
  bundle-floor and memory-rig work remain longer measured experiments.
- checker.ts: parse-due neuron-budget warning now reads
  `(add 'neurons N')` (was `neurons N/day`, which the parser rejects).
- parser.ts: binding-kind hint and unknown-kind error now list all nine
  kinds (kv, r2, d1, queue, analytics, vectorize, hyperdrive, workflow,
  service).
- SPEC.md: AI-parsing non-goal now states the optional neuron-gated
  fallback accurately; Compilation now states the copied runtime module
  set (`runtime/*.js` + `*.d.ts`).
- editors/vscode grammar: keyword pattern extended with area, quorum,
  uses, aggregate, suspect, phi, via, over, idle, queue, dlq, remote, and
  all binding kinds. JSON re-validated.
- Two regression tests (neurons warning text, binding-kind error list).
  Test count 192 to 194 across README, ARCHITECTURE, DEVELOPER_GUIDE, and
  STATUS_AND_ROADMAP. Audit dispositions updated to fixed.

### CLI error UX: positioned diagnostics instead of stack traces (2026-12-13)
- Found while probing the CLI: any syntax or lex error in a `.still` file
  printed a raw Node stack trace (`ParseError: ... at Parser.fail`), and a
  missing file or a directory path did the same (ENOENT/EISDIR). This is the
  first error a new user hits, so it was the next fix after the audit items.
- `src/cli.ts`: one `diagnosticFromThrown` mapping (ParseError, LexError,
  ENOENT, EISDIR, EACCES, fallback) plus `abortWithSourceError`, used by
  `check`, `build`, and `cert`. Output is now
  `ERROR line 2, col 21: expected literal value`; file errors read
  `cannot read 'x.still': no such file` / `is a directory`.
- `check --json` parse-error payload now carries `line` and `col` fields and
  a clean `message` (previously the position was embedded in the message and
  the fields were absent), which is what an editor client needs.
- `build` still writes nothing on a parse failure (asserted by test).
- Five new CLI tests (typo on check, lex error, --json shape, build refusal
  with no partial app, missing file vs directory). Test count 194 to 199.

### CLI: backend refusal and output-path errors (2026-12-13, continued)
- More raw-stack probes: `--specialize` on a non-qualifying program threw
  `Error: --specialize: program does not qualify...` from inside compile(),
  and `--specialize --specialize-shape` silently picked one backend. Both
  now print a single line and exit (1 for refusal, 2 for the conflicting
  flag pair); no partial app is written. Two CLI tests added (199 -> 201).
- Diagnostics are now printed in source order (line, then column, errors
  before warnings at the same position) instead of per-actor order, so a
  two-actor file no longer lists a line-12 warning above a line-2 error.
  One unit test; suite 201 -> 202.

### Language: supported hook workflow via `still build --hooks` (2026-12-13)
- Closed the top "Incomplete" item: hook implementations no longer have to
  live in generated files that rebuilds overwrite.
- `src/compiler.ts`: new `hooksFile` option. For full-backend programs that
  declare `run` actions, generated subclasses implement
  `customAction(name, payload)` by delegating to
  `customAction(actor, name, payload)` from `./hooks.js`. Programs without
  `run` actions keep the base-class no-op (no unused import or override).
  `hooksFile` together with a specialized backend is a build error, since
  those backends inline action bodies.
- `src/cli.ts`: `--hooks` writes `src/hooks.ts` once (a documented template
  listing the declared hooks) and never rewrites it; rebuilds print a note
  the first time. `--specialize` with `--specialize-shape` is now rejected
  as a conflicting pair.
- Verified the generated app typechecks (`tsc --noEmit`) with the
  delegation in place and that a user edit to `hooks.ts` survives a rebuild.
- Docs: DEVELOPER_GUIDE hook section rewritten (supported vs
  patch-after-build), LANGUAGE_REFERENCE flag paragraph, STATUS_AND_ROADMAP
  item moved out of "Incomplete". Three new tests (201 -> 204).

### Language ergonomics: compound assignment, multi-action handlers, now() arithmetic (2026-12-13)
- Probing natural programs against the grammar found three avoidable
  refusals and two confusing errors:
  - `state.n += 1` / `state.n -= 1` were parse errors. They are now sugar
    for `state.n = n <op> 1` (desugared in the parser, so the checker, the
    engine, and both specialized backends need no changes; type rules still
    apply, so `state.s += 1` on a String field is still an error).
  - A second `state.x = ...` action after a `;` in the same handler was not
    recognized as an action start (member keywords were rejected), so
    `on ping -> state.a = 1; state.b = 2;` failed. `state.` now starts an
    action while `state x: ...` still ends the handler.
  - `state.due = now() + 1h` failed: a set-now fast path consumed `now()`
    and left the operator. The fast path is now decided after parsing the
    whole expression, so `now()` participates in ordinary arithmetic.
  - `state.n = state.n + 1` (a natural mistake; the language uses bare field
    names) now reports "write state fields bare in expressions (use 'field',
    not 'state.field')" instead of a stray-'.' member error.
  - `alert [targets]` now explains that targets belong in
    `expect ... escalate [targets]`.
- Docs: SPEC action list, language reference action table and handler rules.
- Six new tests (204 -> 210), including an engine round-trip that compound
  increments accumulate across events.

### Docs: executable-sample guard, two broken samples fixed (2026-12-13)
- Ran every ```still fence in README/SPEC/docs through `still check`. Two
  reader-facing samples were invalid: the area-quorum example in
  LANGUAGE_REFERENCE had an `expect ping` with no `on ping` handler (the
  checker rejects it), and PROTO-AGGREGATE used `state.tempC` inside an
  expression. Both fixed; all complete samples now check clean.
- New `tests/docs-samples.test.ts` parses and checks every complete
  (```still, starts with `actor `) sample in README, SPEC, GETTING_STARTED,
  LANGUAGE_REFERENCE, ARCHITECTURE and PROTO-AGGREGATE, so a doc edit that
  breaks a sample fails the suite. TESTING.md (deliberate failure repros) is
  excluded and now carries a status banner: its three fuzz2 classes were
  fixed and fuzz2 is GREEN.

### Language + generator: uniform day budgets, deployable generated apps (2026-12-13)
- Budget syntax was inconsistent: `requests 1500/day` and `writes 10/day`
  required the suffix, while `neurons 200` rejected it. All three day
  budgets now accept both spellings (`requests 1500`, `requests 1500/day`,
  `neurons 200/day`), so the rule is one rule and the old forms still work.
  SPEC grammar, language reference and the stale "neurons has no suffix"
  note updated; a parser test covers all six spellings.
- Generated apps were not runnable without hand-installing tooling: `still
  build` now writes a `package.json` (pinned wrangler / TypeScript /
  workers-types, `dev`/`deploy`/`typecheck` scripts) and a `.gitignore`,
  both only when absent so local edits survive. Generated README and the
  getting-started flow now read `npm install && npm run dev`.
- Verified `npm run build:example` (demo-app typecheck) and 213 tests.
- Expectation mixups now explain the right form instead of failing on a
  keyword: a deadline written with `else alert after` points at
  `else remind [...]`, a silence expectation written with `remind` points
  at `else alert after`, and `escalate []` says targets are optional.
- Three parser tests (213 -> 214).

### Phase 6 Priority 1: cold-start attribution complete (2026-12-14)
- Landed prior session WIP first (CLI --help/--version stdout fix,
  --specialize-shape composition, verify.sh run_e2e marker gating,
  assertive e2e queue/workflows scripts, workflows-assets example):
  targeted e2e pass, full verify.sh rc=0 before commit.
- New harness scripts/bench-cold-attribution.mjs: four equivalent arms
  (still-full 28.79KiB, still-shape 6.25KiB, twin-js 6.13KiB, twin-ts
  entry-language control), fresh wrangler process per trial, alternating
  order, stages separated (boot ready, root, first ping, in-DO trace,
  warm ping). Build time measured separately (~50ms, both Still arms).
- Reused state (8 rounds): boot ~1.19s and root ~9.9ms identical across
  arms; first ping full 14.0 vs shape/twin 12.7 (paired full-vs-twin
  +1.9ms 8/8, shape-vs-twin 0.0); TS-entry effect +0.4ms.
- Fresh state per boot (6 rounds): storage provisioning adds ~12ms to
  all arms; full-vs-twin +3.1ms (5/6), shape-vs-twin -0.6ms.
- Attribution: historical +20ms does not reproduce; remainder is
  full-backend DO first-wake init (~1ms ctorToInit trace). No code
  optimization justified (warm parity; shape backend is the documented
  remedy). docs/PHASE6_COLD_ATTRIBUTION_REPORT.md; results in
  results/p6-cold/ and results/p6-cold-fresh/ (raw preserved).
- Priority 2 bundle attribution (esbuild contributed bytes, minified):
  lite minimal 29,772 B = engine 14,585 + do-base 9,076 + blobstore
  2,321 + derived 1,090 (setExpr) + generated/security/stream ~2.3 KB.
  aggregate.js and area.js contribute 0 B when unused (already
  tree-shaken); forcing --ai --bindings on minimal gives 43,111 B,
  which compiler feature inference already avoids by default. No safe
  measured reduction available without the composition prototype;
  E6 extraction regressions stand. Attribution recorded in
  PERFORMANCE_AND_LIMITATIONS.md; STATUS candidate unchanged.
- Priority 3 memory rig (scripts/bench-memory.mjs, LOCAL-NODE, separate
  processes per arm, HeapProfiler sampling + GC observer + retained-after-
  GC cycles, 120k admitted ops, 3 runs/arm): retained flat both arms
  (Still 5,113 KiB vs JS model 4,946 KiB, +167 KiB), minor scavenges
  16 vs 65 stable, forced majors equal. Sampling totals overlap and
  contradict GC counts, demonstrating a young-generation blind spot:
  allocation rate remains unproven and no claim is made.
  docs/PHASE6_MEMORY_REPORT.md; raw in results/p6-memory/.
- Priorities 4-6 sweep: fixed six stale hook-workflow statements (the
  --hooks src/hooks.ts workflow is now documented as the supported path;
  verified live that user edits survive rebuilds); CLI unknown commands
  now print `error: unknown command '<name>'` before usage (regression
  test, 215 -> 216 tests, counts refreshed); docs/OWNER_ACTIONS.md
  prepared with exact quota-dashboard, gh-auth, and PAT-revocation steps
  (no credential handling by agents; gh has no safe auth configured, so
  this session commits stay local ahead of origin).
  Full verify.sh rc=0 (216 tests, perf gate PASS).
- README, PERFORMANCE_AND_LIMITATIONS, STATUS updated to the attributed
  numbers; historical Phase 3/4 reports untouched.

### Fair benchmark rig, runtime edge cases, strict e2e (2026-12-16)
- Benchmark harness confound fixed: `paired-bench` pins the local wrangler
  binary (temp apps previously resolved global 4.123.0 while the repo twin
  used local 4.173.1, producing fake ~10 ms Still wins), assigns each
  concurrent wrangler its own inspector port (9229 collided), and boots
  latency/cold arms from fresh temp copies so accumulated `.wrangler` state
  cannot skew the twin. `latency-compare.sh` clears `.wrangler` per arm.
- Fair-rig results: node-cpu paired median -0.028 µs/op, 95% CI [-0.049,
  +0.102], signs 4/3, both 1 put and 226.4 B/event; workerd latency pooled
  p50 8.817 vs 8.945 ms, paired -0.075 ms CI [-1.504, +0.479], signs 4/4;
  cold paired -1.943 ms CI [-8.533, +0.985], signs 4/3 (p50 13.36 vs 14.64
  ms). Per-shape Home bundle 6.21 vs 6.13 KiB upload (+1.3%), equal 2.56 KiB
  gzip; legacy journal migration accounts for most of the delta. Shape
  notification-key helper + compressed migration trimmed 58 B esbuild
  (6,210 -> 6,152 B).
- `perf-gate.mjs` now gates the Home-shape bundle and prints the twin delta;
  baselines refreshed (sentinel 39.25/12.58, minimal 30.14/9.74,
  specializedMinimal 6.58/2.67, shapeMinimal 4.17/1.90, twin 6.13/2.56).
- Runtime fixes: `BlobKvStore.list` returns blob entries merged with
  legacy/direct keys for broad and empty prefixes while hiding the physical
  `blob:main` row and `__v` marker (new test, 216 -> 217); budget counters
  flush before `blobStore.flush()` on replayFx/workflow/hooks/alarm paths so
  async charges are not lost on eviction.
- E2E strictness: all e2e scripts assert and exit non-zero on missing
  markers (auth, concurrency, area, aggregate, durable-fx, slice-workflow,
  specialize, queue-dlq, webhook-replay, bindings-live non-PG fields; PG
  accepts documented local pgRows=-2 when local Postgres is absent).
  `verify.sh` uses `set -euo pipefail` and `grep -m` so SIGPIPE and echoed
  labels cannot false-pass. All 13 e2e suites pass individually
  (bindings-live with pgRows=-2; no local Postgres in this environment);
  full `verify.sh` was not rerun end to end.
- Docs and figures updated to the current honest numbers;
  `results/p6-cold/` restored to 8 rounds (32 raw samples).

### Features: emit chaining, comparison flags, batch events, observability; frontend + derived perf (2026-12-16)
- Language: `emit <trigger>` runs another trigger's handlers inline (same
  payload/timestamp, feeds the emitted trigger's interval expectations,
  no extra request charge). Checker rejects unknown targets and cycles
  (`emit cycle: a -> b -> a`); runtime caps nesting at 64 for handcrafted
  configs. Comparisons `< <= > >= == !=` over Number/Time produce Bool
  flags (`state.hot = count >= 10; state.overdue = now() > due;`),
  non-chainable, rejected in derived values and as arithmetic operands.
  Both features disqualify the specialized backends with explicit reasons.
- Engine/adapter: `Engine.handleEventBatch` (shared `validateBatchEvents`,
  deferred counter flush and alarm recompute to the batch boundary),
  `POST /<actor>/<instance>/events` in the full backend (RPC fast path,
  bodies >256 KiB stream to the actor, 1,000-event cap, 8 MiB cap,
  per-event budget/coalescing semantics, 200/429/400 outcomes),
  `GET /<actor>/<instance>/stats` (`statsSnapshot`), and `?kind=` on the
  notifications route plus `notificationsAfter(seq, limit, kind)`.
  Specialized/per-shape backends keep the previous single-event surface.
- Cert: per-handler write/notification census expands through emit edges
  (memoized DP over the trigger DAG) so bounds stay sound; no-emit
  programs keep the original direct loop.
- Perf `[LOCAL-NODE]`: lexer rewritten as an index-based scanner (one
  slice per token, no per-character closure/concatenation). Synthetic
  120-actor, 51,139-char program (`scripts/bench-frontend.mjs`, median of
  7 runs x 3 sessions): tokenize 1.43 -> 0.68 ms/op, parse 2.12 -> 0.99
  ms/op, parse+analyze 2.48 -> 1.42 ms/op (~2x; analyze alone unchanged
  at 0.28-0.29 ms/op). Derived evaluator is now a direct recursive walk
  with a depth guard instead of per-call Map memo + tuple stacks:
  `perf2 --quick` 15-node ping+getState 15.62 -> ~6.2 us/op, dedicated
  bench 6.1-6.4 us/op, cache-hit getState 0.65 -> ~0.59 us/op.
  BlobKvStore classifies prefixes by first charCode and direct keyspaces
  (`notif:`, `slice:`) return kv.list pages without loading/sorting the
  blob. Negative result kept: restricting the budget-key prune scan to
  day rollover broke differential blob parity with the specialized
  backends (which prune per flush); reverted.
- Bundle `[DET]` (wrangler dry-run via `scripts/bundle-size.mjs
  --wrangler`): full backend grew for the new dispatch/routes — sentinel
  39.25 -> 44.19 KiB upload (12.58 -> 13.74 gzip), minimal 30.14 -> 35.34
  (9.74 -> 10.93); esbuild minimal-lite attribution 29,772 -> 35,421 B
  (engine 14,585 -> 16,646; do-base 9,076 -> 11,276; blobstore 2,321 ->
  2,709; derived 1,090 -> 1,367; index 1,495 -> 2,218). Specialized,
  per-shape and twin bundles byte-identical. perf-gate baselines refreshed
  with the reason; README, PERFORMANCE_AND_LIMITATIONS and
  assets/perf-bundle.svg updated to the measured numbers.
- Tests 217 -> 235 (lexer/parser/checker/engine/compiler/cert/blobstore
  coverage for all four features, batch validation/coalescing/budget
  cases, emit cert expansion, plus a generated pipeline-app typecheck
  test using the repo TypeScript toolchain). fuzz.mjs and fuzz2.mjs
  GREEN (fuzz2 caught a lexer regression: the formerly dead `ms` branch
  became reachable and let oversized literals bypass the finite check;
  fixed to match the original tokenization exactly).
- examples/pipeline.still added (checked in verify.sh) and documented in
  SPEC, LANGUAGE_REFERENCE, README, CLOUDFLARE_GUIDE, STATUS, and the
  VS Code grammar. Note: workerd e2e scripts and CLI-driven wrangler
  builds could not run in this session's sandbox (copyFileSync blocked);
  bundle totals were measured through the compiler API plus wrangler
  dry-run, and unit/differential/fuzz suites all pass.

### JS-twin comparison: full-backend hot path, plain-object blob, boolean logic + String/Bool equality (2026-12-16)
- Comparison: added `scripts/bench-full-vs-twin.mjs` (LOCAL-NODE, same
  sentinel-Home program, identical counting KV and clock schedule, state +
  journal differential gate before timing). Per-shape backend remains at
  parity with the JS twin in `scripts/paired-bench.mjs` (noise-level
  deltas, signs mixed); the generic full backend measured ~12.2 us/op at
  session start and 9.68 vs 4.69 us/op for the twin at the end (2.1x;
  paired median delta +4.98, 5/5 reps twin faster). Remaining gap is the
  generic prefixed blob (287.4 vs 226.4 serialized bytes) and engine
  dispatch; the per-shape backend is the parity path.
- Storage: `BlobKvStore` and the specialized `_SpecBlob` now store
  `blob:main` as a plain object instead of a `Map` (structured-clone
  microbench ~4.2 vs ~2.9 us for 9 entries; JSON byte-counting rigs saw
  `{}` = 2 bytes before). Legacy Map blobs stay readable and upgrade on
  the next flush; differential blob snapshots normalize both forms.
  In-memory cache is a plain object too (no Map->object rebuild per
  flush). Budget day-key pruning runs once per UTC day (not per flush) and
  keeps only the current day (419 -> 287 blob bytes in the day-jumping
  rig); parity preserved across full/specialized backends.
- Adapter/engine hot path: `maybeAiParse` returns `string | Promise<string>`
  so the common path skips the await (AI variants cache parse-due triggers
  in a Set instead of scanning handlers per event); aggregate push guarded
  by a sync `hasAggregatePush()`; `handleStillEvent`/`Batch` no longer
  async wrappers; `SerialChain` idle path drops the placeholder promise
  and settle closure (re-entrancy still queued via a collected list; tests
  cover the sync-prefix regression); budget day-index captured once per
  event while the CPU guardrail still reads the live clock. Same-session:
  engine+flush 9.78 -> 8.65 us/op; adapter overhead above engine+flush
  ~1.5 -> ~0.4 us/op.
- Language (JS parity): `&&`, `||`, unary `!` with JS precedence (`!` >
  `* /` > `+ -` > comparisons > `&&` > `||`) and short-circuit evaluation;
  `==`/`!=` now accept String/String and Bool/Bool as well as numeric pairs.
  Implemented across lexer/parser/checker/compiler/runtime (`RuntimeExpr`
  gains string/bool/not/logic; `derived.ts` adds evalValue + short-circuit
  logic), checker rejects wrong operand types and logic/not in `derived`;
  specialized backends reject boolean expressions with an explicit reason.
  Docs: SPEC grammar + bullet, LANGUAGE_REFERENCE expressions/errors,
  README, STATUS, VS Code grammar operators.
- Bundle [DET] (wrangler dry-run): sentinel 44.19 -> 45.07 KiB upload
  (13.74 -> 13.96 gzip), minimal 35.34 -> 36.79 (10.93 -> 11.25),
  specialized minimal 6.58 -> 6.53 (2.67 -> 2.66), shape minimal
  4.17/1.90, shape Home 6.21/2.56, twin 6.13/2.56. perf-gate baselines
  refreshed with the reason; README, PERFORMANCE_AND_LIMITATIONS and
  assets/perf-bundle.svg updated to measured values.
- Tests 235 -> 242 (lexer/parser/checker/engine/derived/compiler coverage
  for boolean logic + String/Bool equality, short-circuit, specialized
  rejection, plain-object blob + legacy Map upgrade, sync maybeAiParse).
  fuzz.mjs internalErrors 0, fuzz2.mjs GREEN (0 failures), 30-day soak
  SOAK OK, all examples check clean. Perf-gate CLI harness could not run
  in this sandbox (CLI build into /tmp blocked); bundle totals measured via
  compiler API + wrangler dry-run as in the prior session.

### Performance round 2: full backend now faster than the JS twin (2026-12-16)
- Measured: `scripts/bench-full-vs-twin.mjs` (LOCAL-NODE, sentinel-Home,
  identical counting KV + clock schedule, differential state/journal gate).
  Full backend went from 9.68 vs 4.69 us/op (~2.1x slower) to **4.21-4.29
  vs 4.62-4.66 us/op** across three 7-rep runs (paired median delta -0.33
  to -0.42 us, 7/7 reps full backend faster in every run; ~8% faster than
  the hand-written twin). Stored row bytes 285.4 vs 226.4 (generic prefixed
  keys). Per-shape backend remains at parity within noise in
  `scripts/paired-bench.mjs` (paired deltas fluctuate around zero; CI
  includes zero), and its steady-state alarm sync now returns synchronously
  before allocating a promise.
- Blob storage: `blob:main` is stored as JSON text (a string) instead of an
  object/Map. DO storage structured-clones values on put; cloning a short
  string is ~4-5x cheaper than cloning an object graph (~0.6 vs ~2.5-3.3 us
  Node microbench) and byte rigs see real bytes. Legacy object/Map blobs are
  still read and rewritten as JSON text on the next flush. `BlobKvStore` is
  now direct-write (no buffer map): `set` updates the in-memory blob and a
  per-key JSON fragment cache; `flush` concatenates cached fragments into
  one put. Expectation meta uses a fixed-field serializer (~0.07 us vs
  ~0.6 us JSON.stringify); arrays/numbers/booleans serialize inline. Output
  is ordinary JSON with JSON.stringify semantics. Specialized `_SpecBlob`
  also writes JSON text (and accepts legacy object/Map); its bundle shrank
  to 6.46 KiB.
- Budgets: counters collapsed into one `budget:counters` row
  `[dayIndex, requests, writes, neurons]` with in-memory fields, UTC-day
  rollover and lazy load on first use. Removes per-day request/write keys
  and the prune scan from full + specialized templates; legacy per-day keys
  are dropped on load. Differential blob snapshots still match across
  backends (helper parses JSON text and strips the adapter-managed
  alarm:next).
- Adapter/engine: `syncOnly` actors (no run/slice actions, no AI parse-due,
  no aggregates, no durable effects, no webhook) run `handleStillEvent`
  synchronously without the SerialChain promise bookkeeping; steady-state
  alarm sync inlines the keep-early checks and allocates no promise;
  constructor skips replay/aggregate work when those features are absent.
  Engine: single-interval fast path for `recomputeNextAlarm`, phi lookup
  skipped when no phi expectations, inline meta lookup in `feedIntervals`,
  inline budget checks in `setState`/`consumeRequest`. Per-shape template
  `_syncAlarm` split into a sync fast check + async `_applyAlarm` (also
  shared multi-actor shape helper).
- Bundle [DET] (wrangler dry-run): sentinel 45.07 -> 48.79 KiB upload
  (13.96 -> 14.95 gzip), minimal 36.79 -> 40.23 (11.25 -> 12.18),
  specialized minimal 6.53 -> 6.46 (2.66 -> 2.63), shape minimal 4.17/1.90,
  shape Home 6.21/2.56 -> 6.25/2.57, twin 6.13/2.56. Full-backend growth is
  the JSON serializer/fragment cache + fast-path code; perf-gate baselines
  refreshed with the reason and README/PERFORMANCE doc/SVG updated.
- Tests 242 -> 243 (budget:counters cold-wake/day-rollover test; do-base
  sync fast path end-to-end blob write in the existing do-base test;
  blob tests updated for JSON-text rows). All 243 pass; fuzzers green; soak
  OK; all examples check clean. Perf-gate CLI harness still cannot build
  into /tmp in this sandbox; bundle totals via compiler API + wrangler
  dry-run as before.
