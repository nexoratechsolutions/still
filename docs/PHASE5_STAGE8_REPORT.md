# Phase 5 Stage 8 — Fresh-namespace diagnostic canary: execution report (2026-12-13)

Executed under explicit owner approval for the exact scope in
`docs/PHASE5_STAGE8_PREFLIGHT.md` §4 / Stage 8D. **Outcome: the
fresh-namespace canary failed identically (HTTP 500 / error 1101)
on its first ping, with tail capture identifying the platform
exception. Benchmarks were not started; the worker was deleted
and absence verified. No retries.**

## Timeline (UTC)

| Time | Event |
|---|---|
| pre-check | HEAD `34f9630` clean; all three prior names absent (10007); sentinel `f608483f` unchanged; artifact rebuilt, hashes match preflight exactly (`a0cd4f31/18e0946c/42a4d996`); twin gate 8/8 |
| 16:31:21 | Deploy `still-p5-canary2` started |
| 16:31:26 | Deployed v`ccd30831-eddb-4db1-a7d7-449a8bb527dc` (5.97 KiB), fresh script name never previously deployed |
| 16:31:59 | `wrangler tail still-p5-canary2 --format json` running (timeout 240s), log to `results/p5-stage8/tail-canary2.jsonl` — **before first ping** |
| 16:32:03 | **First (only) ping**: HTTP 500 `error code: 1101` (66.9 ms) |
| 16:32:03–06 | Tail captured exactly one event: outcome `exception`, message **"Exceeded allowed volume of requests in Durable Objects free tier."**, stack at `RpcProperty.<anonymous>` → `Object.fetch (index.js:1:5916)` — i.e. thrown at worker→DO RPC dispatch, before handler code |
| 16:32:28 | Abort declared (first-ping-failure criterion); tail stopped, log preserved |
| 16:32:32 | `still-p5-canary2` deleted ("Successfully deleted") |
| post | Absence verified: deployments API 10007; URL returns HTTP 500 (edge routing residue observed, script gone per API); sentinel version unchanged `f608483f` |

No smoke beyond the single diagnostic ping was run (abort path).
No alarm/probe/benchmark traffic was issued to the canary.

## Root-cause analysis

**Proven (this deployment):** the 1101 exception is a Cloudflare
free-tier Durable Objects request-volume refusal thrown at the
worker→DO RPC boundary (`RpcProperty` fetch), before any Still
handler, storage, migration, or alarm code executes. Evidence:
tail JSON event (preserved verbatim in
`results/p5-stage8/tail-canary2.jsonl`): outcome `exception`,
`scriptVersion.id = ccd30831…` (the canary2 deploy), message as
above, empty logs, handler never entered.

**Namespace-reuse hypothesis: refuted as sole cause.** The fresh
name `still-p5-canary2` had never been deployed (10007 verified
twice pre-deploy), so no prior namespace/state could be reused —
yet the identical failure occurred on its first DO request.
Whatever quota/binding state governs this is not carried by the
script name's history.

**Relation to Stage 5C (15:25Z):** same error code and same
DO-dispatch surface, but there both twins succeeded minutes
later while the reused-name canary failed — a pure
account-cumulative quota does not explain that asymmetry.
Quota accounting granularity (per-namespace? per-class? burst
window? account daily volume with per-script buckets?) is
**not observable from available evidence** and is recorded as
unknown. Stage 5C may share this mechanism (its canary namespace
had prior Stage 5B volume + a fresh-deploy spike?) or may have
had a distinct binding cause; with no tail captured then, that
remains **UNPROVEN** either way. The incident report's
classification stands as amended only by this section: a
platform quota refusal at DO dispatch is now PROVEN for
Stage 8; for Stage 5C it is PARTIALLY PROVEN (consistent, not
directly observed).

**Code defect:** none found and none fixed. The identical
artifact (hashes equal) executed correctly in production at
Stage 5B and locally throughout (Stage 8 local validation:
fresh + restart cycles, probes exit 0). The exception occurs
before user code runs; no source change can affect it.

## Classifications

| Claim | Class |
|---|---|
| Stage 8 first-ping failure cause = free-tier DO request-volume refusal at RPC dispatch | **PROVEN** (tail message + stack, preserved raw) |
| Namespace reuse as sole cause of 5C failure | **FAILED** (fresh namespace fails identically) |
| Stage 5C 1101 mechanism | **PARTIALLY PROVEN** (same surface/code; no tail captured; twin asymmetry unexplained by simple account quota) |
| Canary artifact/code defect | **FAILED to substantiate** (identical artifact healthy in 5B prod + all local rigs) |
| Cleanup (canary2 deleted + absent) | **PROVEN** (API 10007; URL 500 edge residue noted) |
| DO namespace residue removed | **UNPROVEN** (no CLI listing; not claimed) |
| Production performance conclusions | **UNPROVEN** (no benchmark traffic ran) |
| Fastest/most-resource-efficient goal | **FAILED** (unchanged) |

## Recommended next steps (separate approval required)

1. **Owner checks Cloudflare dashboard** (Workers & Pages → the
   account's Durable Objects usage/requests graph) to identify
   which quota is exhausted (daily vs monthly, per-namespace vs
   account) and when it resets. This single datum resolves the
   remaining mechanism unknown.
2. Only after quota headroom is confirmed: rerun the Stage 5C
   scope (canonical + short ABBA) under the Stage 6 lifetime
   ledger, with tail capture on the first ping of each deploy.
   Fresh worker names remain advisable regardless (avoids any
   namespace-binding confound) but are no longer expected to be
   the deciding factor.
3. If quota is monthly-accumulating, the rerun should wait for
   reset or use a plan with DO headroom — an owner cost decision.

## Verification

- Tail JSON preserved raw: `results/p5-stage8/tail-canary2.jsonl`
  (single event; headers contain no credentials — canary was
  unauthenticated by design; client IP is the sandbox egress).
- Deploy/delete/absence outputs in session transcript; sentinel
  version rechecked unchanged after cleanup.
- Full `scripts/verify.sh` rc=0 at commit (192 tests); zero
  `src/` diffs in Stage 8; prior reports untouched.

**Stopping here. No further production experiment begun.**
