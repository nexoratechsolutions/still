# Phase 5 Stage 5B — Fresh-storage production canary: execution report (2026-12-13)

Executed under explicit owner approval for exactly the scope in
`docs/PHASE5_STAGE5B_REPORT.md` Step 3: deploy only
`still-p5-canary` (verified artifact, fresh storage), run ping /
notification / journal-health smoke, delete only the canary,
verify absence. No twin, no legacy experiment, no P-1, no A/B
benchmark, no changes to existing workers, no source changes.

## Approval evidence

Owner approval received in-session: *"Approved: Execute Phase 5
Stage 5B fresh-storage production canary exactly as documented in
docs/PHASE5_STAGE5B_REPORT.md, Step 3"* with enumerated scope
(deploy only still-p5-canary; specified smoke tests; delete only
the canary; verify absence; abort on documented conditions; no
retries without further approval) and exclusions (legacy, twin,
P-1, A/B, existing-worker changes). A prior continuation message
without that wording was treated as not-approval and no action
was taken on it.

## Execution timeline (UTC, 2026-12-13)

| Time | Action | Result |
|---|---|---|
| pre-check | HEAD `ecacbf3`, clean tree; `still-p5-canary` absent (10007); artifact rebuilt from HEAD, hashes **match preflight exactly** (wrangler.jsonc `a0cd4f31…`, actors.ts `18e0946c…`, index.ts `42a4d996…`) | PASS |
| 14:46:04Z | Deploy began | — |
| 14:46:09Z | `wrangler deploy` complete: **Version ID `26098a4e-6600-48bb-afff-0e7b372753ad`**, Total Upload 5.97 KiB / gzip 2.49 KiB, URL `https://still-p5-canary.pharma-pos-licence.workers.dev` | PASS |
| 14:46:16Z | Ping `POST /home/kitchen/event/ping` | **200 `{"ok":true,"notifications":[]}`** |
| 14:46:16Z | State read | `lastSeen=1797173176637` (= ping ts) |
| 14:46:19Z | Notifications after 3s silence | alert seq1 + escalate seq2, ts exactly ping+2000ms, targets `[owner]`, alertCount 1 |
| 14:46:22Z | Journal probe (`home:owner`, instance kitchen) | **exit 0**: count 4 (refires seq3–4 by probe time), contiguous, ts-monotonic, targets-only-owner, state 200 |
| 14:46:26Z | `wrangler delete` (canary only) | "Successfully deleted still-p5-canary" |
| 14:46:29Z | Absence verification | deployments API → 10007 does-not-exist; canary URL → HTTP 404; still-sentinel still `f608483f` @100% (untouched) |

No abort condition was met at any step. No retries were needed.
No errors were observed in any response.

## Classifications

| Claim | Class |
|---|---|
| Artifact deployed was exactly the preflight-verified build | **PROVEN** (hashes matched post-rebuild, version recorded) |
| Fresh-storage behavior (new instance, empty journal, seq from 1) | **PROVEN** (prod responses above) |
| Alarm scheduling exactness in production (alert at +2000ms) | **PROVEN** (ts diff exactly 2000ms) |
| Journal rows + probe contiguity in production | **PROVEN** (probe exit 0, seqs 1–4 contiguous) |
| Cleanup: script deleted + absent | **PROVEN** (API 10007 + URL 404) |
| DO namespace/storage residue removed | **UNPROVEN** (no CLI listing in wrangler 4.173.1; not claimed — residue, if any, is inert; removal needs API/dashboard action) |
| Production performance (throughput/latency/CPU) | **UNPROVEN** (smoke only, by design; no superiority claim made) |
| Legacy migration in production | **UNPROVEN** (not in approved scope; local injection tests stand) |
| Fastest/most-resource-efficient goal | **FAILED** (unchanged; a smoke canary cannot establish it) |

## Residual state

- Production workers: only the three pre-existing probes remain
  (sentinel/vec/cache), unchanged versions.
- Canary DO storage residue: **unverified** (see table). The
  `Home` DO namespace created for `still-p5-canary` may persist
  with the smoke instance's ~500 B of state (main row + ≤4 notif
  rows) until namespace deletion via API/dashboard. No traffic
  route exists to it (script deleted, URL 404).
- Account cost: one short-lived worker deployment + a handful of
  requests — negligible (free-plan class usage).

## Verification

- Full `scripts/verify.sh` rc=0 at this commit (184/184 tests —
  see commit log), gates unchanged, zero `src/` diff in this stage.
- Phase 3 report and all E1–E6/Stage 1–4 reports untouched.

**Next:** Stage 5C (production A/B) requires separate explicit
approval. Nothing further was deployed or benchmarked.
