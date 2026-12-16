# Phase 5 Stage 4 — Production readiness & performance confirmation (2026-12-13)

Audit and benchmark preparation only. **No deployment was made, no
production data touched, no source/compiler/baseline changes.**
`scripts/prod-bench.mjs` refuses non-localhost URLs without `--prod`
and refuses `--prod` with localhost URLs (verified this session);
all Stage-4 bench numbers below are `[LOCAL-WORKERD]` rehearsals,
not production results.

## Objective A — Production readiness audit

### Migration & crash windows (shape journal, Stage 2 design)

| Window | State on recovery | Detection | Recovery |
|---|---|---|---|
| Crash before any migration put | Legacy in-row journal intact | — | Next wake re-runs migration |
| Crash after some `notif:` row puts, before main put | Partial rows + legacy array intact | Row keys exist; main still has array | Re-migration idempotent (same keys/values), then clears |
| Crash after migrated main put | Rows + cleared main | Probe: contiguous seqs | None needed |
| Crash after notif-row put, before main flush (steady state) | Orphan row at seq N+1, disk notifSeq=N | **Not detectable by seq contiguity** (overwrite keeps contiguity); ts-monotonicity may flag replacement | Engine-parity window: next notify reuses seq and overwrites orphan. Accepted semantics (Stage 2), pinned by injection test |
| Storage failure on notif put | Event/alarm fails, main unchanged | Error surfaced to caller/alarm retry | Alarm refires; no phantom (injection-tested) |
| Storage failure on list (fetch route) | Request errors | Probe status != 200 | Retry; journal unaffected |

Migration safety: rows-first-then-clear ordering makes every
interruption resumable; migration runs synchronously in the
constructor on first wake after deploy — no background job, no
partial-visibility window for readers (constructor completes
before the instance serves events).

### Rollback & forward-recovery

- **Rollback limitation (hard):** pre-Stage-2 shape code cannot
  read migrated state (`m.notifications` absent → notify/fetch
  fault). Rolling back a migrated shape deployment requires a
  forward-fix build, never a revert. Pre-Stage-2 deployments that
  have *not yet* been redeployed are unaffected (legacy format
  still served by old code; migration triggers only on the new
  build's first wake).
- **Detection of migrated state:** not exposed via HTTP routes
  (both formats serve identical `/notifications`). Reliable
  signal = deployment inventory (build version per worker).
  Runtime probe (`scripts/probe-journal-health.mjs`) verifies
  journal *health* (200s, seq contiguity, ts monotonicity,
  target allowlist) but cannot distinguish formats — by design.
- **Forward-recovery procedure:** redeploy current build (migration
  resumes idempotently; journal rows keyed by seq cannot duplicate).
  If `notifSeq` in main ever lagged rows (crash window above),
  next notify overwrites the orphan at the reused seq — journal
  remains contiguous; content of that one slot is the newer
  notification (documented loss window, Engine parity).

### Observability (designed; probe script delivered)

`scripts/probe-journal-health.mjs` (read-only, existing routes):
per actor/instance — notifications 200 + count + head/tail seq,
strict seq contiguity (gap/duplicate detection), ts monotonicity,
optional target allowlist, state 200. Exit 1 on any anomaly.
Known blind spot: seq-reuse overwrite is *invisible* to contiguity
checks (by construction) — detect only via ts/content audit
against an external webhook receiver log if configured.
No metrics exist for notify rates or migration events; probe
cadence (e.g. hourly + post-deploy) is the available control.

### Deployment preflight / smoke / abort (for owner-approved run)

1. Build candidate with `--specialize --specialize-shape` from the
   exact source program; confirm generated bundle typechecks.
2. Deploy to a **staging-named** worker first; run probe script
   (healthy) + ping/alarm smoke (alert+escalate observed,
   seqs contiguous from 1).
3. Production deploy only after staging passes; first wake per
   actor migrates synchronously (watch for ctor errors in tail).
4. Post-deploy: probe all shape actors; abort/forward-fix if:
   probe exit 1, seq gaps, notifications route != 200, or
   error rate >1% in prod-bench sustained rounds.
5. Rollback = forward-fix only (see above). Never revert a
   migrated shape worker to a pre-Stage-2 build.

Unproven operational risks: DO alarm retry behavior on ctor
failure during migration under real platform faults (local
injection tests cover logic, not platform retry semantics);
migration latency on first wake for max-size journals
(1000 rows ≈ 110 KB of puts — counting rig puts ~5 µs/op class,
sub-ms expected, unmeasured end-to-end).

## Objective B — Production benchmark preparation

`scripts/prod-bench.mjs` (delivered, guard-verified): interleaved
round-robin sustained + mixed reads + alarm-wait cycles, ABBA
round order, per-round fresh instances (budget isolation —
learned in rehearsal: sustained pinging otherwise measures the
429 path after requests caps bind), `--cold` DO-cold mode,
distributions + paired CIs, raw JSON retained.

**Dress rehearsal `[LOCAL-WORKERD]`** (shape-home vs twin,
concurrency 5, 2×8s rounds — script validation only, not a
comparative claim): 0 errors both arms; still p50 16.98/19.02 ms
vs js 19.57/19.52 ms; req/s parity (130–133 both); alarm grew on
still (2s program), not js (10m program vs 3s cap — expected);
journal probe OK (14 contiguous). Two script bugs found and fixed
in rehearsal: unsafe JSON parse on non-JSON responses, and
budget-cap contamination (per-round instance rotation added).

**Production results: none.** No deployment was performed (per
instructions). Sustained/cold/latency in production remain
**UNPROVEN in Phase 4/5**; Phase 3 prod parity (214.2 vs
214.3 req/s) stands as historical record under its own rig.
Owner-approved protocol when ready: deploy both arms (budget
headroom ≥ expected volume or budget-free bench builds), fresh
instance names per round (script-enforced), ≥3×60s rounds,
cold trials across fresh deploys (manual redeploy between
isolate-cold trials), probe before/after each phase.

## Objective C — Residual CPU gap (+0.056 µs/op)

Post-fix paired sessions (`[LOCAL-NODE]`, ABBA 7×20k):

| Session | Still | Twin | Paired Δ [95% CI] | Signs |
|---|---|---|---|---|
| Stage 2 | 2.950 | 2.884 | +0.056 [0.009, 0.118] | 0/7 |
| Stage 4 #1 | 2.970 | 2.892 | +0.077 [0.062, 0.114] | 0/7 |
| Stage 4 #2 | 2.924 | 2.870 | +0.050 [0.029, 0.075] | 1/7 |

Repeatable, small (~2%), CI excludes 0 in all three sessions.
Attribution status: every ablated component measured equal or
Still-faster (handler skeleton, sync, clone shape identical at
226 B / 1.855 vs 1.854 µs, `_now` counts equal). Remaining
candidates are distributed micro-costs (method dispatch shapes,
inline-cache behavior, collector try/finally) below ablation
resolution; no single operation accounts for +0.05 µs.
Meaningfulness: 0.05 µs is ~0.03% of workerd ping latency
(~17 ms local rehearsal p50; ~8 ms paired-bench) — not meaningful
for production latency; it is an in-process CPU accounting
residual only.

Ranked hypotheses (proposals only, none implemented):
1. **Object-shape/dispatch micro-alignment** — match twin's field
   declaration style (class fields vs assignments) and property
   order exactly. Predicted ≤0.05 µs/op; risk negligible;
   validation: paired node-cpu ×2 sessions, CI includes 0.
2. **Collector try/finally removal in shape handler** — swap-based
   collector set/restore without try (single-threaded DO instance;
   restore in normal flow + catch-rethrow path manually).
   Predicted ≤0.02 µs/op; risk: exception path must restore
   collector (differential + throw-injection tests required).
3. **Accept residual as rig noise floor** — evidence: workerd
   latency/burst parity in every rig; Stage 2 attribution showed
   parity in its interleaved script. If (1)/(2) don't move the
   paired CI, close the gap as unmeasurable-at-workerd-scale.

## Classifications

| Claim | Class |
|---|---|
| Migration crash-safety/idempotence (logic) | **PROVEN** (injection tests) |
| Rollback limitation exists & is documented | **PROVEN** (by code inspection; not exercised in prod) |
| Journal health probe detects gaps/duplicates (API-visible) | **PROVEN** (local rehearsal) |
| Seq-reuse overwrite invisibility | **PROVEN** (by construction + injection test) |
| Prod benchmark scripts correct & guarded | **PARTIALLY PROVEN** (local rehearsal clean; prod run pending approval) |
| Production performance parity/superiority | **UNPROVEN** (no Phase 4/5 prod runs) |
| Residual CPU gap repeatable | **PROVEN** (3 sessions, CI excl. 0) |
| Residual gap attributable to a specific op | **UNPROVEN** (all ablations equal) |
| Residual gap meaningful at workerd scale | **FAILED** (0.03% of latency; parity everywhere) |
| Overall fastest/resource-efficient goal | **FAILED** (cumulative verdict stands) |

## Verification

- Differential gate PASS (inside every paired run); 184/184 tests;
  full `scripts/verify.sh` rc=0 in this session (see commit).
- Probe: OK on local shape app (14 contiguous, targets ok).
- Prod-bench guards: non-localhost refused without `--prod`;
  `--prod`+localhost refused (both exercised).
- Zero `src/` diff; baselines/gates unchanged; Phase 3 report untouched.

**Next:** owner review. No production deployment and no Stage 5
implementation begun.
