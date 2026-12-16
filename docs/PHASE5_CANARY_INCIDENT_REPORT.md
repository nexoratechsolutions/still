# Phase 5 canary incident investigation — Stage 5C HTTP 500 / error 1101 (2026-12-13)

Investigation only, local rigs (`[LOCAL-NODE]`, `[LOCAL-WORKERD]`).
No production calls were made in this investigation. Historical
reports are preserved unchanged; this report supplements
`docs/PHASE5_STAGE5C_EXECUTION_REPORT.md`.

## 1. Executive summary

On 2026-12-13 the Stage 5C canary (`still-p5-canary`, version
`fe01f348`) returned HTTP 500 / Cloudflare error 1101 on every
Durable-Object-backed route while its worker root route served
200 and both JS twins (fresh deployments) were fully healthy.
The deployment was aborted and cleaned up per criteria.

**Finding:** the deployed artifact was byte-identical to the
Stage 5B canary that passed the identical smoke sequence in
production two hours earlier. Local reproduction attempts —
fresh state, Stage-5B-final reused state, overdue alarms
(+8s/+2h/+30d), and a full workerd kill/restart cycle with
persisted state — **all pass**. No code defect could be
reproduced locally. The surviving explanation is platform-level:
DO namespace/class binding state carried over from the deleted
Stage 5B script (same script name + class redeclared as a new
sqlite class in migration `v1`), which local Miniflare cannot
model. **Root cause: PARTIALLY PROVEN** (namespace-reuse is the
only hypothesis consistent with all evidence; mechanism not
directly observable without production logs). **No source fix
is justified** — there is no reproduced code defect to fix.

## 2. Incident timeline (from Stage 5C execution record)

| Time (UTC) | Event |
|---|---|
| 14:46:09 | Stage 5B canary v`26098a4e` deployed (first-ever `still-p5-canary`); smoke passes (ping 200, alarm at +2000ms, probe exit 0) |
| 14:46:26 | Stage 5B canary deleted; absence verified (10007) |
| 15:25:34 | Stage 5C redeploy of byte-identical artifact (hashes verified): v`fe01f348`; twins deployed fresh |
| ~15:25:45 | Pre-benchmark probes: all three workers 500 on DO routes |
| ~15:26:00 | Diagnostic curls: roots 200 (all); canary ping **500 / 1101**; twin pings 200 |
| 15:26:01–11 | Abort declared; all three workers deleted; absence verified ×3 |

## 3. Facts (established)

1. **Artifacts identical.** Stage 5B build (`/tmp/p5-canary-build`)
   and Stage 5C build (`/tmp/s7-still`) are byte-identical:
   `diff -r src/` empty, wrangler.jsonc identical, sha256 of
   actors.ts/index.ts/wrangler.jsonc match across builds
   (re-verified this investigation).
2. **Configuration identical.** Same account, compat date, no
   compat flags, minify on, one DO binding `HOME→Home`,
   migration `v1 new_sqlite_classes:[Home]`, no vars/routes.
3. **Failure surface:** worker root (non-DO path) 200; every
   DO-backed route (ping RPC, state, notifications via
   `stub.fetch`) 500/1101 on the canary only. Twins (fresh
   script names, fresh namespaces) fully healthy in the same
   minutes on the same account.
4. **Stage 5B instance state at deletion:** `kitchen` instance
   with main row (alerted, notifSeq=4, alarmNext ≈ lastFired+2s),
   journal rows seq 1–4, alarm overdue within seconds of
   deletion and increasingly overdue thereafter.
5. **Local reproductions all pass** (§5): fresh, reused-final-state,
   overdue-alarm (+8s/+2h/+30d), and workerd kill/restart with
   persisted state + overdue alarm — ping/alarm/fetch all 200.

## 4. Hypotheses evaluated

| # | Hypothesis | Verdict | Evidence |
|---|---|---|---|
| H1 | Artifact/config defect in Stage 5C build | **Eliminated** | Byte-identical to working Stage 5B artifact (diff + hashes) |
| H2 | Reused instance state poisons ctor/init (migration, day roll, seq) | **Eliminated locally** | Crafted Stage-5B-final state passes ctor/ping/alarm/fetch at Node level (`scripts/repro-canary-reused-state.mjs`, 4 scenarios incl. +30d) |
| H3 | Overdue alarm on wake throws / poisons instance | **Eliminated locally** | Workerd kill→wait→restart cycle passes (ping 200, journal intact, refire correct); Node +2h/+30d scenarios pass |
| H4 | Journal-row state corruption (migrated rows) | **Eliminated locally** | Same scenarios read/write rows correctly; Stage 3 injection tests pass locally |
| H5 | DO namespace/class binding mismatch on redeploy-after-delete (same script name + class redeclared `new_sqlite_classes` in migration v1 while orphaned namespace from deleted Stage 5B script persists) | **Consistent with all evidence; mechanism not locally observable** | Explains: identical artifact works first-deploy (5B), fails redeploy-after-delete (5C); twins (first deploys) healthy; non-DO routes healthy (failure at DO instantiation/binding, error 1101 = worker exception on DO dispatch). Local Miniflare does not model script-delete namespace lifecycle, so it cannot reproduce this),
| H6 | Transient platform/propagation fault | **Weakened** | Twins healthy same window; canary root 200 while DO routes 500 across ≥30s of probes |

## 5. Reproduction attempts (local only)

- **Node reused-state** (`scripts/repro-canary-reused-state.mjs`,
  output `results/p5-incident/node-reused-state.json`): fresh,
  Stage-5B-final @+8s, @+2h, @+30d — ctor, ping, alarm, fetch
  state/notifications all succeed; journal contiguous.
- **Workerd restart cycle** (`scripts/repro-canary-restart.sh`,
  log `results/p5-incident/workerd-restart.log`): boot → smoke
  (alarm seq1–2) → kill → 4s downtime (alarm overdue) → restart
  same state dir → ping 200, state 200, notifications intact
  with correct refire. No exception in wrangler log (only
  shutdown-signal noise).
- **Not reproducible locally:** delete-script-then-redeploy-same-name
  namespace semantics (H5) — Miniflare has no equivalent
  lifecycle; reproducing it would require production deploys,
  which this investigation forbids. The original production
  state (namespace association at 15:25Z) **cannot be
  reconstructed** — the workers are deleted and their namespaces
  are not listable via wrangler 4.173.1 CLI.

## 6. Fix decision

**No source change.** No concrete code defect was reproduced;
the failing code paths (ctor init, migration, alarm, notify,
fetch) all pass locally under fresh and reused state, and the
identical artifact previously ran successfully in production.
Speculative hardening (e.g. wrapping ctor/alarm in try/catch)
without a reproduced defect would risk masking real errors and
is explicitly not justified. If H5 is confirmed by future
evidence, the remedy is operational (fresh script name /
namespace deletion via API), not code.

## 7. Production diagnostic & re-test proposal (separate approval required)

Minimal, safe-by-design sequence for a future approved test:
1. Choose a **brand-new worker name never used before**
   (e.g. `still-p5-canary2`) — new DO namespace by construction;
   do not reuse `still-p5-canary` until its namespace residue is
   resolved via API/dashboard.
2. Deploy; immediately attach `wrangler tail` (read-only log
   stream) in a separate terminal **before** the first ping.
3. Single ping; capture tail output verbatim (exception text +
   stack distinguishes: routing (no tail exception, edge 404/500
   HTML) vs worker init (module/ctor exception at tail) vs DO
   construction (binding/namespace exception) vs alarm handler).
4. If ping 500s again on a fresh namespace: stop, preserve tail
   output, delete worker — root cause is then in code/config and
   locally reproducible from the captured stack.
5. If ping succeeds: proceed with the already-approved Stage 5C
   scope shape (probes → ABBA → cleanup), unchanged abort rules.
Abort criteria and cleanup remain as Stage 5B/5C documents.

## 8. Classifications

| Claim | Class |
|---|---|
| Artifacts/configs identical (5B vs 5C) | **PROVEN** |
| Reused-state/overdue-alarm code paths sound locally | **PROVEN** (Node + workerd reproductions pass) |
| Namespace-reuse binding mismatch is the cause | **PARTIALLY PROVEN** (only hypothesis consistent with all evidence; mechanism not directly observed) |
| Any code defect in the canary artifact | **FAILED** (no defect reproduced; identical artifact previously healthy in prod) |
| Fix implemented | **N/A — none justified** (no reproduced defect) |
| Production readiness for rerun | **PARTIALLY PROVEN** (fresh-name + tail diagnostics plan ready; execution needs approval) |
| Fastest/most-resource-efficient goal | **FAILED** (unchanged) |

## 9. Verification

- Reproduction scripts committed: `scripts/repro-canary-reused-state.mjs`,
  `scripts/repro-canary-restart.sh`; outputs in `results/p5-incident/`.
- Full `scripts/verify.sh` rc=0 at commit (192/192 tests, gates unchanged).
- Zero `src/` diffs in this investigation; no production calls made
  (read-only `wrangler deployments list` rechecks only, Stage 5C
  absence re-confirmed at start of this investigation per §2 timeline).

**Next decision required from owner:** approve a fresh-name canary
diagnostic (§7) or accept the incident as platform-namespace-bound
and close it without rerun.
