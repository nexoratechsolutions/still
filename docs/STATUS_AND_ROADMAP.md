# Status and roadmap

This page states what Still is today: implemented, experimental, and
incomplete. Dates below refer to the project record; `docs/PROGRESS.md` is
the dated engineering log and supersedes this summary where they differ.

## Implemented

Core framework and compiler:

- Actors with typed state (`Time`, `Number`, `String`, `Bool`), derived
  values with dependency-based recomputation, and handlers (`on`) with
  actions (assignment, comparisons and `&&`/`||`/`!` boolean expressions
  producing `Bool` flags, `mark`, `parse-due`, `alert`, `log`, `emit`,
  `run`, `slice`).
- Internal event chaining via `emit <trigger>`: runs the target trigger's
  handlers inline (same payload and timestamp), feeds the emitted trigger's
  silence expectations, charges no extra request, and is statically checked
  for missing targets and cycles (runtime depth cap 64 for handcrafted
  configs). Specialized backends reject `emit` and comparison/boolean assignments.
- Silence expectations in one-stage, two-stage fixed, and phi-accrual forms;
  deadline expectations with reminder offsets and proof closure.
- Budgets: hard per-day `requests`, `writes`, and `neurons` gates; advisory
  `cpu` estimates. Checker errors and warnings as documented in the declaration
  reference.
- Cost report on every build and cost certificates via `still cert`
  (certified versus conservative metrics, plan limits, admitted-load
  semantics stated in output).
- CLI: `check` (with `--json`), `build` (full, `--specialize`, and
  `--specialize-shape` backends; `--no-ai`, `--no-bindings`, `--no-auth`,
  `--assets` feature flags), and `cert`.

Runtime and platform integration:

- Storage-agnostic engine with serialized per-instance event and alarm
  handling, one self-rearming alarm per actor, and one-row-per-unit-of-work
  storage coalescing (`BlobKvStore` v2 with legacy migration).
- Generated Worker routes for events, state, notifications, health, email,
  and queue entry points, with optional shared-secret token gate and 8 MiB
  body cap. Full backend also exposes `POST /<actor>/<instance>/events`
  batch delivery (up to 1,000 events per RPC; one serialized unit of work,
  one blob flush, one alarm sync), `GET /<actor>/<instance>/stats`
  (engine counters, derived cache stats, next alarm, budget spend), and
  `?kind=` notification filtering.
- Notification journal with monotonic sequence numbers, retention cap, and
  durable at-least-once webhook replay (full backend).
- Platform bindings via `uses`: KV, R2, D1, Queues (producers and
  consumers, dead-letter queues), Analytics Engine, Vectorize, Hyperdrive
  connection strings, Workflows (generated entrypoint classes plus
  trigger/inspect routes), service bindings, Cache API helpers, and
  Workers AI fallback for parse-due with neuron gating and semantic cache.
- Durable queue effects: intent journaling, stable effect ids, replay after
  crashes, consumer dedupe with a 1,024-entry seen-window, and auto-keys for
  slice and notification sends.
- Time slicing on the Durable Object alarm backend (AIMD chunk growth,
  16-item checkpoints, supersede notifications) and on the Workflows backend
  (`via workflow`, persisted steps, no completion write-back in v1).
- Area quorum companions and cross-instance aggregate companions, generated
  only when declared.
- Specialized and per-shape backends for qualifying programs, with
  differential tests against the full engine and idempotent legacy journal
  migration in the per-shape backend.

Verification and tooling:

- 273 unit tests, local workerd end-to-end suites for the features above,
  fuzzers (5,000 mutations in one script and 10,000 multi-source mutations
  plus 5,000 parse-due cases in the other, zero internal errors required), 30-day soaks, phi soak, deploy preflight
  (`scripts/deploy-check.sh`), deploy dry-run in the verify gate, and a
  deterministic performance gate (`scripts/perf-gate.mjs`).
- VS Code extension (grammar, snippets, language configuration) in
  `editors/vscode/`, maintained in-tree and not published as a package.

Production history: a sentinel deployment and small probe deployments have
run on the project Cloudflare account. Phase 3 production parity
measurements are historical (see the performance guide). The Phase 5
production rerun is blocked as described below.

## Experimental

These work, are tested locally, and carry explicit caveats:

- **Phi-accrual silence detection.** Implemented and soaked; threshold
  choice is a false-alert versus detection-delay tradeoff the operator must
  tune. Certificate alarm bounds for phi are labeled looser.
- **AI-assisted parse-due.** Deterministic parsing is the default; the
  Workers AI fallback is neuron-gated and semantically cached, but the
  certificate bounds estimated charged neurons, not true billed neurons
  (verbose model replies can exceed estimates; see limitations).
- **Per-shape specialized backend.** Behaviorally parity-tested, but its
  storage format differs from the shared blob format and webhook delivery
  there is at-most-once. Treat backend choice as a deployment-time decision.
- **Workflows slice backend.** Delegation and persisted steps work; workflow
  completion is not written back into actor state in v1.
- **Cost certificates.** Certified metrics are bounds under stated
  admitted-load conditions; several metrics are conservative by design
  (observed up to about 2.6x loose). They are decision aids with stated
  assumptions, not platform guarantees.
- **Vectorize and Cache live paths.** Proven live in production probes
  historically; Vectorize has no local simulation, and the Cache API needs
  a custom domain on an account zone. Hyperdrive live proof is excluded by
  owner decision (below), so that binding is implemented but not live-proven
  end to end.

## Incomplete

- **Production performance confirmation.** Blocked on account state, not
  code: Stage 8 diagnosis proved the project's Cloudflare account refusing
  Durable Object requests at the free-tier request-volume limit (tail
  capture preserved in `results/p5-stage8/`). A rerun needs the owner to
  confirm quota headroom in the dashboard, then a fresh approval for the
  exact scope, then the Stage 6 ledger-guarded benchmark. Until then, no
  production performance claim is current.
- **Hook workflow.** Supported via `still build --hooks`, which writes a
  user-owned `src/hooks.ts` once and generates delegation to it; rebuilds
  preserve hook code. The patch-after-build pattern remains in e2e scripts
  only. Specialized backends do not call hooks (they inline action bodies).
- **Aggregate boot epoch.** A member whose storage is wiped and whose
  instance name is reused restarts its sequence numbers. A boot-epoch
  mitigation is recorded as future work.
- **Memory measurement (rig built Phase 6).** Retained heap, peak, and GC
  events are now measured (`PHASE6_MEMORY_REPORT.md`): retained flat in
  both arms (Still +3.4%), minor scavenges 16 vs 65 (JS model). Allocation
  rate remains unproven because V8 sampling misses short-lived
  young-generation allocations; no allocation claim is made.
- **Local cold-start attribution (resolved Phase 6).** Stage-separated
  alternating trials attribute the local cold path: wrangler boot and
  worker root are identical across arms, TS entry is under 1 ms, and the
  only remainder is full-backend DO first-wake init at +1.9 ms (reused
  state) to +3.1 ms (fresh state) first ping versus twin and per-shape,
  warm parity. The historical +20 ms claim is superseded locally; see
  `PHASE6_COLD_ATTRIBUTION_REPORT.md`. Production snapshot startup parity
  remains historical Phase 3 evidence.
- **Full-runtime bundle floor.** The generic engine plus adapter floor
  (about 14.6 KiB minified engine class) keeps full-backend bundles well
  above minimal hand-written equivalents. Specialized backends address the
  qualifying subset; further reduction is a recorded candidate, not a
  commitment.
- **Documentation debt in historical files.** Several older documents are
  dated snapshots whose status lines are superseded (listed in
  `DOCUMENTATION_AUDIT.md`). They are preserved as history and flagged
  rather than rewritten.

## Explicitly not planned

- Hyperdrive end-to-end integration work (owner decision, 2026-12-13). The
  declaration, wrangler section, and connection-string helper remain.
- Tunnel experiments (owner boundary).
- Claiming fastest or most resource-efficient status. The Phase 3 close-out
  (Decision A) and Phase 4 cumulative audit record the original goal as not
  met on current evidence; the project messaging follows the audits.

## Next candidates (measurement-driven, undated)

In the order the evidence suggests, each gated on measurement before code:

1. Resolve account quota headroom, then rerun the approved production
   comparison under the lifetime ledger. (Operations, owner-gated.)
2. Prototype composition for the full-runtime floor (capability methods
   without delegation plumbing), accepted only on a measured net reduction
   with differential tests green on minimal and aggregate programs.
3. Allocation-rate measurement that counts young-generation allocations
   (heap-snapshot diffing protocol or a workerd-level counter), before
   any allocation claim is attempted. The Phase 6 rig covers retained,
   peak, and GC events; sampling alone is insufficient.
4. Aggregate boot-epoch mitigation, if wiped-storage member reuse becomes
   a reported operational problem.

Wasm kernels remain conditional: revisit only with a profiled workload
showing large derived graphs or many evaluations per request, which current
programs do not exhibit.

## Versioning note

`package.json` reports version 0.1.0 and publishes to npm as `still-lang`
(CLI binary `still`). The declaration syntax is referenced as v1 in
`SPEC.md`. Consumers can install the package from npm or build from source.
