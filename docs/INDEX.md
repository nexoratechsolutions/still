# Still documentation index

This page is the map. The README is the front door. The guides below are the
current user-facing documentation. Everything else in this directory is
preserved engineering history: phase reports, research notes, prototypes, and
audits. Those documents are evidence, including their negative results, and
some describe snapshots that have since been superseded. Each factual claim
in the current guides is tied to the implementation or to a labeled
measurement so you can tell the difference.

## Start here

1. [README](../README.md): positioning, short example, quick start, and the
   honest performance summary.
2. [Getting started](GETTING_STARTED.md): install the compiler, write a first
   program, run it locally with wrangler, and understand the generated app.
3. [Declaration reference](LANGUAGE_REFERENCE.md): every construct that exists,
   explained against the current parser and checker. The formal grammar is
   in [SPEC.md](../SPEC.md).
4. [Architecture](ARCHITECTURE.md): how source becomes a Worker, how the
   engine and adapters work, and where state lives.

## By task

- Run something locally: [Getting started](GETTING_STARTED.md) sections on
  local development, and `scripts/e2e.sh` for the short-timeout smoke test.
- Understand the syntax: [Declaration reference](LANGUAGE_REFERENCE.md), then
  the programs in `examples/`.
- Deploy: [Cloudflare guide](CLOUDFLARE_GUIDE.md) for concepts, then the
  step-by-step runbook in [DEPLOY.md](DEPLOY.md). Run
  `bash scripts/deploy-check.sh <appdir>` before any deploy.
- Evaluate performance claims: [Performance and limitations](PERFORMANCE_AND_LIMITATIONS.md).
  Read the rig labels before quoting a number.
- Work on the compiler or runtime: [Developer guide](DEVELOPER_GUIDE.md).
- Understand design choices and tradeoffs:
  [Design and positioning](DESIGN_AND_POSITIONING.md).
- Check project state: [Status and roadmap](STATUS_AND_ROADMAP.md), and the
  dated log in [PROGRESS.md](PROGRESS.md).
- Audit documentation against implementation:
  [Documentation audit](DOCUMENTATION_AUDIT.md), which lists known stale or
  contradictory older documents.

## Current guides

| Document | Covers |
|---|---|
| [GETTING_STARTED.md](GETTING_STARTED.md) | Prerequisites, building the compiler, first program, local run, generated app anatomy, deploy outline, troubleshooting |
| [LANGUAGE_REFERENCE.md](LANGUAGE_REFERENCE.md) | Actors, state, derived values, handlers, actions, expectations, budgets, bindings, queues, durable effects, aggregates, area quorum, hooks, slicing, routes, and explicit non-features |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Compiler pipeline, code generation, runtime engine, Durable Object adapter, storage model, alarm lifecycle, companions, specialization backends |
| [CLOUDFLARE_GUIDE.md](CLOUDFLARE_GUIDE.md) | Worker generation, bindings and placeholders, state lifecycle, observability, quota constraints, production checklist |
| [PERFORMANCE_AND_LIMITATIONS.md](PERFORMANCE_AND_LIMITATIONS.md) | Benchmark methodology, bundle and CPU measurements, parity results, disadvantages, unproven claims, full limitations list |
| [DEVELOPER_GUIDE.md](DEVELOPER_GUIDE.md) | Repository layout, build and test workflow, generated code rules, verification scripts, adding a framework feature |
| [DESIGN_AND_POSITIONING.md](DESIGN_AND_POSITIONING.md) | Why Still exists, design principles, architectural decisions, tradeoffs against TypeScript |
| [STATUS_AND_ROADMAP.md](STATUS_AND_ROADMAP.md) | Implemented, experimental, and incomplete features; current blockers; next candidates |
| [OWNER_ACTIONS.md](OWNER_ACTIONS.md) | Exact owner-only steps: Durable Objects quota check, safe `gh` authentication, classic PAT revocation |
| [DOCUMENTATION_AUDIT.md](DOCUMENTATION_AUDIT.md) | Mismatches between older documents and the current implementation, and features that cannot yet be documented precisely |

## Reference and runbooks

| Document | Covers |
|---|---|
| [../SPEC.md](../SPEC.md) | Formal grammar and v1 semantics. The parser is the final authority where wording and behavior differ; known differences are listed in the audit |
| [DEPLOY.md](DEPLOY.md) | Production deploy runbook and preflight (`scripts/deploy-check.sh`). Its opening status paragraph is a dated snapshot and is superseded as noted in the audit |
| [RUNTIME.md](RUNTIME.md) | Dated characterization of async hooks and cold wake (2026-12-12 snapshot). Useful mechanism detail, but its P0 findings describe that snapshot, not current code |
| [INTEGRATIONS.md](INTEGRATIONS.md) | Platform binding details, including Vectorize and Hyperdrive notes |
| [TESTING.md](TESTING.md) | Test and verification organization |
| [BUNDLE.md](BUNDLE.md) | Bundle-size history and audits |
| [COMPARISON.md](COMPARISON.md) | Earlier Still versus hand-written JS, Penelope, Temporal, and Rust comparisons. Superseded in part by the Phase 4 equivalent-twin measurements |
| [PERF-AUDIT.md](PERF-AUDIT.md), [PERF2.md](PERF2.md) | Hot-path audit and measurement harnesses |
| [VERIFICATION_AUDIT.md](VERIFICATION_AUDIT.md) | Verification audit record |

## Design history and research

These documents explain how the design arrived at its current shape. Treat
measurements here as historical unless a current guide repeats them with a
fresh rig label.

- [DESIGN.md](DESIGN.md): original design thesis and architecture.
- [PROPOSAL.md](PROPOSAL.md): project proposal.
- [RESEARCH.md](RESEARCH.md), [RESEARCH-2.md](RESEARCH-2.md),
  [RESEARCH-3.md](RESEARCH-3.md): prior-art and platform research.
- [HYBRID.md](HYBRID.md): JavaScript, Wasm, Containers, and services decision
  matrix.
- [PROTO-AGGREGATE.md](PROTO-AGGREGATE.md), [PROTO-CERT.md](PROTO-CERT.md),
  [PROTO-DURABLE.md](PROTO-DURABLE.md), [PROTO-EFFECTS2.md](PROTO-EFFECTS2.md),
  [PROTO-INCREMENTAL.md](PROTO-INCREMENTAL.md),
  [PROTO-OPT-BENCH.md](PROTO-OPT-BENCH.md),
  [PROTO-OPT-COMPILER.md](PROTO-OPT-COMPILER.md),
  [PROTO-OPT-RUNTIME.md](PROTO-OPT-RUNTIME.md),
  [PROTO-SPECIALIZE.md](PROTO-SPECIALIZE.md): prototype and experiment
  reports. Several mechanisms were later shipped, reduced, or rejected based
  on these measurements.

## Phase reports

The Phase 3, 4, and 5 reports are the measurement record behind the current
guides. They are preserved exactly, including verdicts that failed.

- Phase 3 close-out under Decision A: [PHASE3_PERFORMANCE_REPORT.md](PHASE3_PERFORMANCE_REPORT.md).
  [PHASE3_PERFORMANCE_REPORT.md](PHASE3_PERFORMANCE_REPORT.md) is a frozen
  historical baseline and is never edited.
- Phase 4 profiling and experiments E0 to E6:
  [PHASE4_PROFILING_REPORT.md](PHASE4_PROFILING_REPORT.md),
  [PHASE4_E0_REPORT.md](PHASE4_E0_REPORT.md),
  [PHASE4_E1_REPORT.md](PHASE4_E1_REPORT.md),
  [PHASE4_E2_REPORT.md](PHASE4_E2_REPORT.md),
  [PHASE4_E3_REPORT.md](PHASE4_E3_REPORT.md),
  [PHASE4_E5_REPORT.md](PHASE4_E5_REPORT.md),
  [PHASE4_E6_REPORT.md](PHASE4_E6_REPORT.md), and the consolidation in
  [PHASE4_CUMULATIVE_REPORT.md](PHASE4_CUMULATIVE_REPORT.md).
- Phase 5 profiling, journal extraction, validation, readiness, canary, and
  quota diagnosis: [PHASE5_STAGE1_REPORT.md](PHASE5_STAGE1_REPORT.md),
  [PHASE5_STAGE2_REPORT.md](PHASE5_STAGE2_REPORT.md),
  [PHASE5_STAGE3_REPORT.md](PHASE5_STAGE3_REPORT.md),
  [PHASE5_STAGE4_REPORT.md](PHASE5_STAGE4_REPORT.md),
  [PHASE5_STAGE5_REPORT.md](PHASE5_STAGE5_REPORT.md),
  [PHASE5_STAGE5B_REPORT.md](PHASE5_STAGE5B_REPORT.md),
  [PHASE5_STAGE5B_EXECUTION_REPORT.md](PHASE5_STAGE5B_EXECUTION_REPORT.md),
  [PHASE5_STAGE5C_REPORT.md](PHASE5_STAGE5C_REPORT.md),
  [PHASE5_STAGE5C_EXECUTION_REPORT.md](PHASE5_STAGE5C_EXECUTION_REPORT.md),
  [PHASE5_STAGE6_REPORT.md](PHASE5_STAGE6_REPORT.md),
  [PHASE5_CANARY_INCIDENT_REPORT.md](PHASE5_CANARY_INCIDENT_REPORT.md),
  [PHASE5_STAGE8_PREFLIGHT.md](PHASE5_STAGE8_PREFLIGHT.md), and
  [PHASE5_STAGE8_REPORT.md](PHASE5_STAGE8_REPORT.md).
- Phase 6 cold-start attribution: [PHASE6_COLD_ATTRIBUTION_REPORT.md](PHASE6_COLD_ATTRIBUTION_REPORT.md)
  (stage-separated LOCAL-WORKERD trials; historical +20 ms superseded locally).
- Phase 6 memory rig: [PHASE6_MEMORY_REPORT.md](PHASE6_MEMORY_REPORT.md)
  (retained/peak/GC measured; allocation sampling blind spot documented).
- Living engineering log: [PROGRESS.md](PROGRESS.md).

## Examples and editor support

- `assets/`: README visuals (logo, architecture diagram, and performance
  charts) generated from measured project numbers. The data sources and rig
  labels are in [PERFORMANCE_AND_LIMITATIONS.md](PERFORMANCE_AND_LIMITATIONS.md).
- `examples/`: small checked-in programs, each with a header comment stating
  what it demonstrates. All of them pass `still check`.
- `editors/vscode/`: TextMate grammar, language configuration, and snippets
  for VS Code. Install from the folder; no marketplace package is published
  from this repository.
- `bench-equivalent-home/` and `bench-equivalent-short/`: semantics-equivalent
  hand-written JavaScript twins used by the differential and paired
  benchmarks. They exist so performance comparisons compare equivalent
  behavior, not a full implementation against a stub.
