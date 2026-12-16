# Phase 5 Stage 6 — Benchmark integrity repair & experimental readiness (2026-12-13)

Scope: repair the Stage 5C benchmark design flaw and prove the repair
locally. **No production mutations, no runtime/compiler changes, no
baseline changes.** Historical Stage 5C data preserved and labeled.

## Stage 6A — Root-cause reconstruction (PROVEN)

`scripts/repro-stage5c-accounting.mjs` over preserved raw results
(`results/p5-stage6/accounting-reconstruction.json`):

| Round | Canonical still successes | Short still successes | Sum | Short errors |
|---|---|---|---|---|
| 0 | 773 | 727 | **1500** | 142 |
| 1 | 1105 | 395 | **1500** | 750 |
| 2 | 1203 | 297 | **1500** | 905 |
| 3 | 856 | 644 | **1500** | 241 |
| 4 | 1040 | 460 | **1500** | 679 |
| 5 | 966 | 534 | **1500** | 461 |
| 6 | 1044 | 456 | **1500** | 661 |
| 7 | 908 | 592 | **1500** | 611 |
| 8 | 857 | 643 | **1500** | 222 |
| 9 | 785 | 715 | **1500** | 248 |

Every round sums to **exactly 1500** — the requests/day cap.
Instance names (`kitchen-p5r{round}`) were reused across the
canonical and short phases on the same canary worker; canonical
consumed 773–1203 per instance, short consumed the remainder,
then 429s (4,920 Still errors; JS short arm on a fresh worker: 0).
The per-run volume guard counted only within one invocation and
could not see prior-phase consumption.

**Canonical ABBA validity confirmed:** canonical instances were
first-use with per-instance successes ≤1203 < 1500 and 0 errors —
its recorded parity result stands as reported in Stage 5C
execution report. Short-arm latency/alarm data remain invalid
(preserved raw, labeled in both reports).

## Stage 6B — Lifetime-aware accounting (implemented)

New `scripts/prod-bench-ledger.mjs`, integrated into
`scripts/prod-bench.mjs` (benchmark scripts only; zero `src/` diff):

- **Phase-namespaced instance identity:** sustained instances are
  `<base>-<phaseId>-p5r<round>`, cold instances
  `<base>-<phaseId>-cold<trial>`; `--phase-id` is required and
  validated (`^[a-z0-9][a-z0-9-]{2,30}$`). A new campaign cannot
  collide with consumed instances by construction.
- **Persistent ledger:** every issued ping (success or failure —
  conservative counting) increments `ledger[arm:instance]`;
  saved atomically (tmp+rename) after every round/trial and on
  abort paths. Phase mismatch on load refuses (accounting cannot
  silently reset); retries/partial failures only ever increase counts.
- **Round-start refusal:** if `alreadyConsumed + plannedMax >
  budgetCap` (default cap 1500, plannedMax default 1200) the round
  is refused *before any request is issued*, recorded in output,
  campaign exits 1. Mid-round issuance also stops at the lifetime
  ceiling (`budgetAbort` path).
- Preserved: ABBA ordering, per-round fresh instances, bootstrap
  CIs, raw sample retention, 30s request timeout (Stage 5C/5A),
  `--cold-trials` (default 7).

Unit tests (`tests/prod-bench-ledger.test.ts`, 5 tests): sequential
phases sharing an instance accumulate and refuse at the boundary
(773 + 800 refused, 773 + 727 allowed); failed requests count;
phase mismatch throws; naming uniqueness/stability + file
round-trip; concurrent multi-instance independence.

## Stage 6C — Local validation `[LOCAL-WORKERD]` rehearsal

Shape-short vs twin-short, staggered boots, concurrency 5:

| Invocation | Setup | Result |
|---|---|---|
| A fresh phase `repairtest` | 2 rounds × 8s | **0 errors** both arms; ledger: 1006–1047 requests/instance |
| B same phase + ledger, cap lowered to 900 | expect refusal | **REFUSED round 0 before any request** (alreadyConsumed 1006 > cap−planned), exit 1, ledger unchanged |
| C fresh phase `repairtest2` | same ledger pattern, new file | **0 errors** both arms |

Zero budget-induced 429s in clean runs; cumulative accounting
verified across invocations (B refusal decisions recorded in
`rehearsal-b-refusal.json`). Semantics unchanged (differential
gate 8/8 before rehearsal; no runtime files touched).

## Stage 6D — Production re-run plan (approval required)

Resources (all new, none existing touched): `still-p5-canary`
(shape-short, hashes as Stage 5C), `still-p5-twin` (canonical),
`still-p5-twin-short` (short). Instance lifecycle: names embed
phase-id + round/trial; each instance used by exactly one round
in one phase; ledger file persisted across phases of the campaign
(`results/p5-stage5/prod-ledger-{phaseId}.json`, `--ledger-file`
explicit in commands).

Lifetime volume proof per instance: plannedMax 1200 < cap 1500
(20% margin) and round-start refusal uses *cumulative* ledger
counts, so even accidental cross-phase name reuse (same phase-id
replayed) refuses instead of exhausting. Expected consumption at
Phase-3-observed prod rates (~107 req/s/arm): 8s round ≈ 856 req
< 1200 plannedMax ✓. Writes budget (100000/day) never binds at
these volumes (max ~1200 writes/instance-round + journal rows).

Exact commands (execution only after approval):
```
# builds (local)
node dist/src/cli.js build <short.still> -o /tmp/p5c-still --specialize --specialize-shape --app-name still-p5-canary
cp -r bench-equivalent-home /tmp/p5c-twin; cp -r bench-equivalent-short /tmp/p5c-twin-short
# deploys (the only mutations, plus deletes below)
(cd /tmp/p5c-still && npx wrangler deploy)
(cd /tmp/p5c-twin && npx wrangler deploy --name still-p5-twin)
(cd /tmp/p5c-twin-short && npx wrangler deploy --name still-p5-twin-short)
# probes (expect exit 0 ×3) then benchmarks
node scripts/probe-journal-health.mjs --url https://still-p5-canary... --actors home:owner
node scripts/prod-bench.mjs --prod --phase-id=<campaign> --ledger-file=results/p5-stage5/ledger-<campaign>.json \
  --still-url https://still-p5-canary... --js-url https://still-p5-twin... \
  --duration=8 --rounds=10 --concurrency=10 --alert-wait-ms=3000 --out results/p5-stage5/prod-ab-canonical-rerun.json
node scripts/prod-bench.mjs --prod --phase-id=<campaign> --ledger-file=results/p5-stage5/ledger-<campaign>.json \
  --still-url https://still-p5-canary... --js-url https://still-p5-twin-short... \
  --duration=8 --rounds=10 --concurrency=10 --alert-wait-ms=8000 --out results/p5-stage5/prod-ab-short-rerun.json
node scripts/prod-bench.mjs --prod --cold --phase-id=<campaign> --ledger-file=results/p5-stage5/ledger-<campaign>.json \
  --still-url ... --js-url ... --cold-trials=7 --out results/p5-stage5/prod-cold-rerun.json
# cleanup + absence verification (10007 ×3, sentinel untouched check)
(cd /tmp/p5c-still && npx wrangler delete)  # likewise twin copies with --name
```
Abort thresholds: probe exit 1; any arm error rate >1% in a round;
ledger refusal (plan error — stop, fix phase-id/volume, fresh
approval to rerun); seq gaps in post-probe. Samples required for
claims: ≥10 sustained rounds, ≥7 cold trials/arm, ≥2 sessions.

## Classifications

| Finding / claim | Class |
|---|---|
| Stage 5C root cause = cross-phase instance budget exhaustion (sums =1500×10) | **PROVEN** (exact reconstruction) |
| Canonical Stage 5C results independently valid | **PROVEN** (first-use instances, 0 errors, ≤1203 < cap) |
| Short-arm Stage 5C data invalid for performance claims | **PROVEN** (429-path measurements; preserved raw) |
| Lifetime ledger prevents recurrence (unit tests) | **PROVEN** |
| Repair works end-to-end locally (clean → refuse → clean) | **PROVEN** `[LOCAL-WORKERD]` rehearsal |
| Zero budget 429s under approved volume plan (local) | **PROVEN** (rehearsal A/C) |
| Production rerun readiness | **PARTIALLY PROVEN** (scripts rehearsed; prod execution pending approval) |
| Production performance parity/superiority | **UNPROVEN** (canonical parity from Stage 5C stands; no new prod data) |
| Memory/allocation claims | **UNPROVEN** (no valid measurement; none made) |
| Fastest/most-resource-efficient goal | **FAILED** (unchanged) |

## Verification

- Ledger unit tests 5/5; twin differential gate 8/8 (re-run in rehearsal path via tests).
- Full `scripts/verify.sh` rc=0 at commit: **192/192 tests**
  (187 + 5 ledger), PERF GATE PASS, boundaries held.
- Zero `src/` diff; baselines/gates unchanged; Phase 3 report untouched.
- No production mutations this stage (read-only wrangler calls only
  during 5C execution already reported; none in Stage 6).

**Approval requested:** §6D scope (three deploys, probes, canonical +
short ABBA reruns, cold trials, cleanup) as itemized. Stopping here;
no Stage 7 begun.
