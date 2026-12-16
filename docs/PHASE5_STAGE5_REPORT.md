# Phase 5 Stage 5A — Controlled production canary: pre-deployment review (2026-12-13)

**Status: Stage 5A complete. NO production mutations were made.**
This report is the exact plan presented for explicit owner
approval. Stage 5B (canary deployment) and Stage 5C (production
A/B) require separate approvals; neither is implied by the other.

## 1. Verified production inventory (read-only, this session)

Account `07fe87ba3eea0c7b88990a5e123ea260` (OAuth, wrangler 4.173.1):

| Worker | Version (100%) | Created | Bindings / flags (versions view) |
|---|---|---|---|
| still-sentinel | f608483f-018b-401c-bc53-b81ad75738ef | 2026-12-12 | HOME + HOME_AREA + INVOICE DOs, AI; `nodejs_compat` present |
| still-vec-probe | fe2399ab-59d1-4d4c-9384-bf9f425c5254 | 2026-12-12 | (Phase 2 probe, full backend) |
| still-cache-probe | 2d9d4b56-b0ec-40a4-a421-20033035527a | 2026-12-12 | (Phase 2 probe, custom domain) |
| still-p4e1-sentinel | — (deployments list empty) | deleted in E1 ✓ | verified absent |

Findings:
- **No per-shape production deployments exist.** The Stage 2
  journal migration therefore has **zero current production
  exposure**; no production data would be migrated by a fresh
  canary (fresh DO storage). Legacy-format migration in
  production can only be exercised via the optional two-step
  canary in §4 (deploy pre-fix build, generate journal, deploy
  fixed build).
- still-sentinel runs pre-Phase-4 full-backend code (with
  `nodejs_compat`, per versions view). Stage 2 changes do not
  affect it (full Engine journal was already row-based).
  Redeploying sentinel would test E1+E6 in production — **not**
  in the proposed canary scope; it needs its own approval (§4).

## 2. Runbook review (independent re-read of migration code)

Migration (shape ctor + `_shInit`, both modes): legacy
`m.notifications[]` entries are written to `notif:<seq8>` keys
first, then the key is deleted and the migrated main row put —
all synchronously in the constructor. Crash windows verified by
inspection against Stage 3 injection tests:

| Window | Outcome |
|---|---|
| Before any put | Legacy intact; next wake re-runs |
| Mid row-writes | Partial rows + legacy array intact; re-migration idempotent (same keys/values) |
| After migrated main put | Complete; seq continues from `notifSeq` |
| Steady-state notify crash (row put ✓, main flush ✗) | Orphan row; next notify reuses seq and overwrites (Engine parity) |

Assumptions checked: DO kv `put` is atomic per key (platform
guarantee the design relies on — same assumption as full Engine);
constructor completes before the instance serves events (platform
guarantee); migration cost at cap ≈ 1000 small puts ≈ tens of ms
first-wake latency (counting-rig put class ~5 µs/op → ~5 ms; not
measured end-to-end in prod — canary smoke will observe).

**Probe blind spot (explicit):** contiguity checks cannot detect
the seq-reuse overwrite window (journal stays contiguous by
construction). Detection there requires content audit against an
external receiver log. The probe script's exit criteria cover
gaps/duplicates/non-200 only.

## 3. Benchmark equivalence review (prod-bench.mjs)

- Arms: Still shape build vs `bench-equivalent-home` twin — same
  program semantics (differential gate green at HEAD). Twin alert
  cadence is 10m: **alarm-cycle comparison in production is not
  feasible at benchmark timescales** with the canonical twin.
  Measuring prod alarm cycles requires a short-interval twin
  variant (prep item P-1 in §5, separate approval).
- Budget isolation: per-round fresh instances (script-enforced)
  **plus** new volume guard (`--max-per-arm-round`, default 1200
  < 1500/day cap). At Phase-3-observed prod rates (~210 rps
  aggregate), an 8s round ≈ 850 req/arm — under cap with margin;
  guard aborts loudly instead of measuring 429s if exceeded.
  Preflight ping + alarm-read phases don't charge the requests
  budget (route reads bypass handleStillEvent) — verified in code.
- ABBA: round start arm alternates; requests round-robin across
  arms within sustained phase (20→10 concurrent workers planned);
  paired round medians + bootstrap 95% CI (added Stage 5A sessions
  have CI; script now computes it too — verified by syntax check,
  full rehearsal was Stage 4).
- Sample retention: all raw samples in `--out` JSON; no deletion;
  429-class errors counted per arm (abort threshold §4).

## 4. Proposed canary (Stage 5B — approval required)

**Target:** NEW worker `still-p5-canary` (no existing resource
touched). Build: current HEAD, program = short-interval Home
(`expect ping every 1s else alert after 2s escalate [owner]`,
budgets cpu 8ms / writes 100000 / requests 1500), flags
`--specialize --specialize-shape --app-name still-p5-canary`.

Exact commands (executed only after approval):
```
node dist/src/cli.js build <home-short.still> -o /tmp/p5-canary-build --specialize --specialize-shape --app-name still-p5-canary
(cd /tmp/p5-canary-build && npx wrangler deploy)        # EXPECTED: new worker created, 100% traffic to v1
curl -X POST https://still-p5-canary.<account>.workers.dev/home/kitchen/event/ping   # EXPECTED: {"ok":true}
sleep 3; curl "https://still-p5-canary.../home/kitchen/notifications?limit=1000"       # EXPECTED: alert+escalate seq 1,2
node scripts/probe-journal-health.mjs --url https://still-p5-canary... --actors home:owner   # EXPECTED: exit 0
node scripts/prod-bench.mjs --prod --still-url https://still-p5-canary... --js-url <twin-url> --duration=8 --rounds=10 --concurrency=10 --out results/p5-stage5/prod-ab.json  # only if 5C approved
```
**Abort criteria (immediate stop + forward-fix or delete):**
probe exit 1; ping non-200; seq gaps; error rate >1% in any round;
ctor/migration errors in `wrangler tail` (if monitored).
**Cleanup (approved as part of canary approval):**
`npx wrangler delete` (name still-p5-canary) + verify absence via
deployments list; DO namespace residue checked via API if token
scope permits, else recorded as known residue (namespaces for
deleted workers persist storage until manually removed — no
effect on other workers).

**Optional legacy-migration canary (separate approval item L):**
deploy pre-fix shape build (git worktree at `3d4c5f5^`), generate
journal (pings + alarm waits), redeploy current build to the same
worker, probe (expect migrated rows, contiguous seqs, ping ok).
This is the only way to exercise migration on real DO storage.

**Explicitly out of scope:** still-sentinel/vec/cache probes
(any redeploy needs separate approval), traffic shifting,
custom domains.

## 5. Proposed Stage 5C (separate approval)

- Deploy twin as `still-p5-twin` (bench-equivalent-home, canonical
  10m-alert program): ping/mixed/cold comparable; alarm cycle
  **excluded** unless prep item P-1 approved:
  P-1 = short-interval twin variant (constants changed) +
  differential test vs shape-short generated class (Node, ~1 file
  + 1 test) — created and gated locally before any deploy.
- Rounds: `--duration=8 --rounds=10 --concurrency=10`, fresh
  instances per round (script), ABBA order, ≥3 sessions on
  different occasions for any superiority claim (single-session
  prod results classified PARTIALLY PROVEN at best).
- Cold: `--cold` DO-cold trials after fresh deploy(s); isolate-cold
  requires redeploy between trials (manual, documented in output).

## 6. Approval record

**PENDING — no production mutations authorized yet.** Approval
wording requested, itemized:
- [ ] 5B canary deploy of `still-p5-canary` (new worker, fresh
      storage) + smoke + cleanup delete as §4.
- [ ] (optional, separate) 5B-Legacy two-step migration canary.
- [ ] 5C twin deployment `still-p5-twin` + prod-bench runs (§5).
- [ ] (optional, separate) P-1 short-twin prep (local files only).

## 7. Classifications (Stage 5A)

| Claim | Class |
|---|---|
| Prod inventory & versions as listed | **PROVEN** (read-only API, this session) |
| No shape deployments / zero prod migration exposure | **PROVEN** |
| Migration logic crash-safety (local injection tests) | **PROVEN** (Stage 3) |
| Prod-bench guards (localhost refusal, volume guard) | **PARTIALLY PROVEN** (syntax + Stage 4 rehearsal; volume guard added untested in prod — rehearsed locally only by construction) |
| Probe detects API-visible journal anomalies | **PROVEN** (local) |
| Probe detects seq-reuse overwrite | **FAILED** (by construction — disclosed blind spot) |
| Production performance of Stage 2 architecture | **UNPROVEN** (no prod runs; approval pending) |
| Fastest/most-resource-efficient goal | **FAILED** (cumulative verdict stands) |

## 8. Verification (Stage 5A)

- Read-only wrangler: whoami, deployments list ×3 workers,
  versions view (sentinel compat flags + bindings) — outputs in
  session transcript; deleted canary verified absent.
- `node --check` clean on both scripts after Stage-5A edits.
- Full `scripts/verify.sh` rc=0 (see commit): 184/184 tests,
  gates unchanged. Zero `src/` diff; Phase 3 report untouched.

**Stop here for explicit owner approval of §6 items.**
