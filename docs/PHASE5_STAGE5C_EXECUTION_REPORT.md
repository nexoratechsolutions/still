# Phase 5 Stage 5C — Production A/B execution report (2026-12-13)

Executed under explicit owner approval for the exact
`docs/PHASE5_STAGE5C_REPORT.md` §5 scope. **Result: ABORTED at
pre-benchmark probes.** The Still canary returned HTTP 500
(Cloudflare error 1101, worker exception) on ping/state/
notifications while both JS twins were healthy. Per abort
criteria the benchmark was not started, no retries were made,
and all three workers were deleted and verified absent.
No performance comparison data was produced.

## Approval & pre-checks (all passed)

- Approval: owner message *"Approved: Execute Phase 5 Stage 5C
  production benchmark exactly as documented in
  docs/PHASE5_STAGE5C_REPORT.md §5"* enumerating the three
  deploys, probes, ABBA runs, cold trials, deletes, absence
  verification, with abort-on-condition and no-retry rules.
  (A prior continuation message without that wording was treated
  as non-approval and stopped on, per its own Step 1.)
- HEAD `ad45bb7` clean tree; account `07fe87ba…ea260`;
  all three target names absent (10007) before deploy;
  sentinel unchanged `f608483f`.
- Artifact hashes: canary rebuilt from HEAD — wrangler.jsonc
  `a0cd4f31…`, actors.ts `18e0946c…`, index.ts `42a4d996…`
  (**identical to Stage 5B preflight**); twin index.js
  `2304b13e…`, twin-short index.js `147188d0…` (recorded Stage 6);
  twin diff = cadence constants only (re-verified).
- Differential gate 8/8 PASS immediately before deployment.
- Guards verified in script: volume guard (1200/arm/round),
  lifetime ledger (phase-id `s7canon1` planned for canonical,
  `s7short1` planned for short — never reached), 30s timeouts,
  bootstrap CIs, cold-trials=7 default, ABBA order.

## Timeline (UTC)

| Time | Event |
|---|---|
| 15:25:20 | Canary deploy started |
| 15:25:34 | All deployed: canary v`fe01f348` (5.97 KiB), twin v`a0c08533` (6.13 KiB), twin-short v`19e9a48f` (6.12 KiB) |
| ~15:25:40 | Pre-benchmark probes: **all three exit 1** — notifications 500 + state 500 on every worker at first probe |
| ~15:26:00 | Diagnostic curls (read-only, to distinguish propagation from worker failure): root `/` → 200 on all three; ping → **canary HTTP 500 `error code: 1101`**, twin 200 `{"ok":true}`, twin-short 200 `{"ok":true}` |
| 15:26:01 | **Abort declared** (probe-failure abort condition); benchmarks/cold not started; no retries |
| 15:26:01–11 | Deletes: canary, twin, twin-short — all "Successfully deleted" |
| post | Absence verified ×3 (deployments API 10007; URLs HTTP 404); still-sentinel untouched at `f608483f` |

## Analysis (what is proven vs hypothesized)

Proven: the canary worker's root route served (200) while every
DO-backed route (ping/state/notifications) returned 500/1101;
both JS twins on the same account/region window were healthy;
the deployed canary artifact is byte-identical to the Stage 5B
canary that passed the identical smoke sequence in production
two hours earlier. The failure is therefore specific to the
Still canary's DO execution in this deployment instance, not
account/platform-wide.

**Unverified hypothesis (explicitly not investigated further per
no-retry rule):** DO namespace reuse — `still-p5-canary` reuses
the Stage 5B script name + `Home` class, so Cloudflare may have
reattached the undeleted Stage 5B namespace, whose `kitchen`
instance carries an overdue alarm (last ping 14:46Z, alarm due
+2s) and migrated journal state. An alarm firing on wake
interacting with the new instance could poison first requests.
Alternative: transient DO provisioning fault on first spawn.
Distinguishing these requires `wrangler tail` logs, which the
abort discipline (no retries/diagnostics beyond the probe +
one diagnostic curl round already performed) did not permit
collecting. Recorded as UNPROVEN.

## Classifications

| Claim | Class |
|---|---|
| Pre-checks & hashing (above) | **PROVEN** |
| Canary deployed at recorded version/artifact | **PROVEN** |
| Canary DO routes healthy in production (this deployment) | **FAILED** (500/1101 on ping/state/notifications; root 200) |
| Twins healthy in production | **PROVEN** (ping 200 both) |
| Canonical ABBA parity/superiority | **UNPROVEN** (not run — aborted before benchmarks) |
| Short-twin alarm comparison | **UNPROVEN** (not run) |
| Cold trials | **UNPROVEN** (not run) |
| Cleanup: three workers deleted + absent | **PROVEN** (API 10007 ×3, URLs 404) |
| DO residue removed | **UNPROVEN** (no CLI listing; not claimed) |
| Sentinel/existing workers untouched | **PROVEN** (version unchanged) |
| Fastest/most-resource-efficient goal | **FAILED** (unchanged verdict) |

## Residual state & risks

- Residue: DO namespaces for the three deleted scripts may
  persist inertly (same unverified status as Stage 5B). No route
  to them exists (scripts deleted, URLs 404).
- The canary 500/1101 failure mode is **undiagnosed** — any
  future canary redeploy under the same name risks reattaching
  the same namespace/residue. A rerun should use a **fresh
  worker name** (new namespace) or capture `wrangler tail`
  during first ping under a separately approved diagnostic scope.
- Benchmark integrity repairs from Stage 6 were not exercised in
  production (abort preceded benchmarks); ledger/volume guards
  remain locally proven only.

## Verification

- Pre-deploy: twin gate 8/8 PASS; hashes matched; names absent.
- Post-abort: absence ×3 verified; sentinel version unchanged.
- Full `scripts/verify.sh` rc=0 at commit (192 tests — see log);
  zero `src/` diffs in this stage.

**Next:** owner review. Any rerun (fresh name + tail diagnostics,
or lifetime-ledger canonical/short ABBA) requires fresh approval.
