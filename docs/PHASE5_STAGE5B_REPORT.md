# Phase 5 Stage 5B — Fresh-storage production canary: preflight & approval request (2026-12-13)

**Status: Steps 1–2 complete. NO deployment has occurred.**
This report presents the exact canary for explicit owner approval.
Execution (Step 3) happens only after approval specifically
authorizing the fresh-storage canary described here.

## Step 1 — Final preflight (read-only, re-verified this session)

| # | Check | Result |
|---|---|---|
| 1 | HEAD + clean tree | `682090da17e0558d3f16e38adc3e6578f5c89ee9`, `git status` clean before this report |
| 2 | Exact artifact | Built locally from HEAD (`npm run build` rc=0): program sha256 `4c2833f9…`, wrangler.jsonc sha256 `a0cd4f31…`, actors.ts `18e0946c…`, index.ts `42a4d996…`. Dry-run: **5.97 KiB / 2.49 KiB gzip**, esbuild-alone 5,925 B — matches Stage 2 shape-Home measurement exactly (deterministic) |
| 3 | Account / target | OAuth `jamesronaldick@gmail.com`, account `07fe87ba3eea0c7b88990a5e123ea260`, wrangler 4.173.1 |
| 4 | Name conflicts | `still-p5-canary` — **does not exist** (API error 10007 "This Worker does not exist"). Existing workers unchanged: still-sentinel still at version `f608483f` (2026-12-12) |
| 5 | Fresh storage | Guaranteed by absence: a never-created script has no DO namespaces/instances. First ping creates the `kitchen` instance with fresh defaults; journal migration code runs but finds no legacy array (no-op path) |
| 6 | Probe behavior | `probe-journal-health.mjs` syntax-checked; logic rehearsed locally in Stage 4 (exit codes verified). **Blind spot acknowledged:** seq-reuse overwrite is invisible to contiguity checks (Stage 4 §A) |
| 7 | Config | `name: still-p5-canary`, `minify: true`, `upload_source_maps: false`, **no `compatibility_flags`** (shape backend), DO binding `HOME → Home`, migration `v1 new_sqlite_classes: [Home]`, compat date 2025-01-01. Journal-row code present in artifact (`notif:` put/delete/list + migration block) |
| 8 | Budgets for smoke scope | Program caps: requests 1500/day/instance, writes 100000/day. Smoke sequence below uses <15 pings + reads on one instance — orders of magnitude under caps |

Program (exact source in `results/p5-stage5b/canary-program.still`):
`Home`, budget cpu 8ms/writes 100000/requests 1500, `lastSeen`,
ping→now, `expect ping every 1s else alert after 2s escalate [owner]`.

## Step 2 — Approval request (exact scope)

**Requested approval:** deploy the artifact above as the new
worker `still-p5-canary` on the account above, run the smoke
sequence, then delete it. Nothing else. No twin deployment, no
legacy build, no A/B benchmark, no changes to existing workers.

Exact commands for Step 3 (not yet executed):
```
# build (already verified locally; rebuild at execution for freshness)
npm run build
node dist/src/cli.js build results/p5-stage5b/canary-program.still -o /tmp/p5-canary-build --specialize --specialize-shape --app-name still-p5-canary

# deploy (the ONLY mutation)
(cd /tmp/p5-canary-build && npx wrangler deploy)     # workers.dev URL printed by wrangler

# smoke (read + synthetic ping traffic only, instance "kitchen")
curl -X POST https://still-p5-canary.<acct>.workers.dev/home/kitchen/event/ping        # expect {"ok":true,"notifications":[]}
sleep 3
curl "https://still-p5-canary.<acct>.workers.dev/home/kitchen/notifications?limit=1000" # expect alert seq1 + escalate seq2, targets [owner]
node scripts/probe-journal-health.mjs --url https://still-p5-canary.<acct>.workers.dev --actors home:owner   # expect exit 0

# cleanup (approved as part of canary approval)
(cd /tmp/p5-canary-build && npx wrangler delete)     # delete still-p5-canary only
npx wrangler deployments list --name still-p5-canary  # expect 10007 absent
```
Expected production effects: one new worker script + one new DO
namespace (Home class) created; one DO instance (`kitchen`)
created on first ping with <1 KB state + ≤2 journal rows;
synthetic traffic only (no real users on this hostname);
estimated cost <$0.01. Deletion removes the script; DO namespace
storage may persist as residue (no CLI namespace-delete in
wrangler 4.173.1 — removal would be via API/dashboard as a
separate owner action if desired; residue is inert).

**Abort criteria (immediate stop, then cleanup delete):**
deploy failure; ping non-200; notifications missing after 5s;
probe exit 1; any error touching other workers (none expected —
isolated script). Abort path = run cleanup commands above and
report; no retries without re-approval.

**Not requested / not included:** twin deployment, production
A/B benchmarks (Stage 5C), legacy-migration canary, sentinel
redeploy, P-1 short-twin prep, any config change to existing
workers.

## Classifications (preflight stage)

| Claim | Class |
|---|---|
| HEAD/tree/account/name-absence verified | **PROVEN** (read-only API this session) |
| Artifact determinism (matches Stage 2 measurements) | **PROVEN** |
| Fresh-storage guarantee (no prior instances/data) | **PROVEN** (by absence of the script) |
| Probe detects gaps/duplicates/non-200 | **PROVEN** (local rehearsal, Stage 4) |
| Probe detects seq-reuse overwrite | **FAILED** (known blind spot, disclosed) |
| Canary smoke outcome in production | **UNPROVEN** (pending approval + execution) |
| Production migration of legacy data | **UNPROVEN** (not in this canary's scope) |

## Verification

- Wrangler read-only calls only (`whoami`, `deployments list` ×2);
  one `versions view` from Stage 5A rechecked by version id.
- Artifact built + dry-run locally; hashes recorded above.
- `node --check` clean on both bench/probe scripts.
- Full `scripts/verify.sh` rc=0 at commit (see log): 184/184 tests,
  PERF GATE PASS. Zero diffs under `src/` during this stage
  (docs/results/scripts only — prod-bench edits were Stage 5A).

**Awaiting explicit owner approval for Step 3 as scoped above.**
