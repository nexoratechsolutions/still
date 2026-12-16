# Phase 5 Stage 5C-A/B — Production A/B readiness & local validation (2026-12-13)

Preparation only. **No production deployments, benchmarks, config
changes, or cleanups were performed.** Local rehearsal results are
`[LOCAL-WORKERD]` and are not production evidence.

## 1. Read-only revalidation (Stage 5C-A.1–2)

- HEAD at audit start `0c11336`, tree clean; account unchanged
  (`07fe87ba…ea260`).
- `still-p5-canary`: still absent (deployments API 10007) —
  Stage 5B deletion holds.
- Existing workers unchanged: still-sentinel `f608483f…`,
  still-vec-probe `fe2399ab…`, still-cache-probe `2d9d4b56…`
  (all 2026-12-12, 100% traffic).
- **DO residue:** the Stage 5B canary's `Home` namespace may still
  exist with <1 KB of smoke state (main row + ≤4 journal rows).
  Wrangler 4.173.1 exposes no namespace list/delete CLI
  (`wrangler api` is not a command in this version), so residue
  is **UNVERIFIED and untouched** — cleanup needs a separate
  approval via API/dashboard and is not attempted here.

## 2. prod-bench audit (Stage 5C-A.3)

| Aspect | State | Evidence |
|---|---|---|
| ABBA ordering | ✅ round start arm alternates; requests round-robin across arms within sustained phase | code + rehearsal rounds |
| Fresh instances | ✅ per-round instance suffix (`-p5r{round}`) both arms | rehearsal: budget never binds (0 errors) |
| Volume guard | ✅ added Stage 5A (max-per-arm-round 1200 < 1500/day cap), aborts round loudly instead of measuring 429 path | Stage 4 rehearsal failure mode that motivated it is documented in Stage 4 report |
| CIs | ✅ bootstrap 95% CI on paired round medians (added Stage 5A) | rehearsal summary below |
| Raw retention | ✅ `--out` JSON with all samples, errors, alarm waits | results/p5-stage4/rehearsal-short.json |
| Request timeout | ✅ added this stage (30s AbortSignal) — a hung worker no longer stalls a round forever | syntax + rehearsal |
| Cold trials | ✅ `--cold-trials` parameter (default 7, DO-cold; isolate-cold needs manual redeploy between trials — documented in script) | rehearsal script path exercised Stage 4 |
| Guards | ✅ non-localhost refused without `--prod`; `--prod`+localhost refused (re-exercised this stage) | rehearsal output |

Known limitation: sustained-phase workers share one round-robin
counter (atomic between awaits in single-threaded Node — fair),
but per-arm counts can differ by <1% at deadline cutoff; rounds
are paired by round index regardless.

## 3. Twin equivalence audit (Stage 5C-A.4) — one real bug found & fixed

Differential gate at HEAD: PASS (canonical). Body-limit audit
clarified semantics on **both** workers: the Content-Length
pre-read gate is unreachable-by-design for >256KiB declarations
(those route to DO stream-through first, on both arms); the
operative limit is the DO-side 8MiB actual-bytes collect cap.
New equivalence test asserts identical behavior on all three
paths (401 unauthenticated, stream-through routing on oversized
CL, 200 small body verbatim) plus DO-level 9MiB→413 / small→200
on both classes. **8/8 twin tests pass.**

**Bug found by rehearsal:** the twin's `_allNotifications()` called
`.map` on workerd's `ListIterator` (masked locally by Map-returning
fakes) — canonical twin `/notifications` threw in real workerd.
Fixed in both twins to iterate entries generically; differential
gate re-passed after fix. Still's generated fetch already iterated
correctly (proven Stage 5B prod smoke). This is exactly the class
of bug the dress rehearsal existed to catch.

## 4. P-1 short-interval twin (Stage 5C-A.5–6, 5C-B local validation)

Created `bench-equivalent-short/` — canonical twin with only
cadence constants changed (alert 10m→2s, suspect→2500ms unreachable
by construction, refire→2s, escalate→[owner]); canonical twin
untouched except the §3 ListIterator fix. Differential proof
(new tests, all local): 300-step seeded trace identical to
generated per-shape class for the short program (state/counters/
journal/next-alarm/platform alarm every step), plus exact timing
(no notification at +1999ms; alert+escalate at +2000ms; refire at
+4000ms with alertCount 2 — identical both arms).

Local rehearsal (`[LOCAL-WORKERD]`, shape-short vs twin-short,
3 rounds × 8s, concurrency 5 — script validation, not a result):
0 errors both arms; req/s identical by construction (round-robin);
paired round-p50 median Δ +0.168 ms, 95% CI [−4.72, +0.27],
signs 1/3 — parity within local rig noise; alarm grew on both
arms (~1.81s waits where journal was empty at wait start);
journal probe on Still arm: OK (17 contiguous seqs).

## 5. Exact production plan (Stage 5C execution — approval required)

New resources only (no existing worker touched):
1. `still-p5-canary` — redeploy verified shape-short artifact
   (hashes in Stage 5B report; rebuild+capture hashes again at
   execution). Fresh DO namespace (prior canary deleted; any
   residue namespace is distinct — new script = new namespace id).
2. `still-p5-twin` — deploy `bench-equivalent-home` (canonical).
3. `still-p5-twin-short` — deploy `bench-equivalent-short`
   (only if alarm-cycle comparison is approved; ping/mixed/cold
   comparisons use canonical twin).

Commands (each step's expected effect in parentheses):
```
# builds (local, no mutation)
node dist/src/cli.js build <short.still> -o /tmp/p5c-still --specialize --specialize-shape --app-name still-p5-canary
cp -r bench-equivalent-home /tmp/p5c-twin        # deploy from copy to keep repo clean of .wrangler
cp -r bench-equivalent-short /tmp/p5c-twin-short

# deploys (THE mutations — three new workers, nothing else)
(cd /tmp/p5c-still && npx wrangler deploy)
(cd /tmp/p5c-twin && npx wrangler deploy)
(cd /tmp/p5c-twin-short && npx wrangler deploy)     # only if alarm comparison approved

# probes before benchmarks (expect exit 0 both)
node scripts/probe-journal-health.mjs --url https://still-p5-canary... --actors home:owner
node scripts/probe-journal-health.mjs --url https://still-p5-twin... --actors home:owner

# A/B (separate approval item; ABBA inside script)
node scripts/prod-bench.mjs --prod --still-url https://still-p5-canary... --js-url https://still-p5-twin... --duration=8 --rounds=10 --concurrency=10 --out results/p5-stage5/prod-ab.json
node scripts/prod-bench.mjs --prod --cold --still-url ... --js-url ... --cold-trials=7 --out results/p5-stage5/prod-cold.json

# cleanup (approved as part of same approval)
(cd /tmp/p5c-still && npx wrangler delete)   # likewise twin copies
npx wrangler deployments list --name still-p5-canary   # expect 10007
npx wrangler deployments list --name still-p5-twin     # expect 10007
```
Abort thresholds: probe exit 1 pre-bench; any arm error rate >1%
in a round; seq gaps in post-run probe; ping non-200 in preflight.
On abort: stop, delete deployed canaries, verify absence, report —
no retries without fresh approval.
Sample requirements for any claim: ≥10 sustained rounds/arm,
≥7 cold trials/arm, ≥2 sessions on different occasions;
single-session prod results classify at most PARTIALLY PROVEN.

## 6. Residual CPU gap (Stage 4 carry-over, no new optimization)

Post-fix paired sessions: Δ +0.056 / +0.077 / +0.050 µs/op
(CIs exclude 0) — repeatable ~2% in-process, unattributable to
any ablated operation (Stage 1/4 evidence), and 0.03% of workerd
latency. Ranked hypotheses unchanged from Stage 4 (shape/dispatch
micro-alignment; collector try/finally removal; accept as noise
floor at prod scale). No Stage 5C code change is justified by the
residual alone; production A/B (§5) is the arbiter that matters.

## 7. Classifications

| Claim | Class |
|---|---|
| Prod inventory unchanged; canary absent | **PROVEN** (read-only recheck) |
| Canonical twin ≡ Still shape (auth/budgets/journal/alarm) | **PROVEN** (differential gate incl. body-limit paths) |
| Short twin ≡ Still shape-short (incl. exact 2s timing) | **PROVEN** (new differential tests) |
| Twin workerd `/notifications` bug existed & is fixed | **PROVEN** (rehearsal failure → fix → rerun clean) |
| prod-bench guards/ABBA/CI/retention correct | **PARTIALLY PROVEN** (local rehearsal; prod execution pending) |
| Production performance parity or superiority | **UNPROVEN** (no prod runs; approval pending) |
| DO residue from Stage 5B removed | **UNPROVEN** (unverifiable via CLI; untouched) |
| Fastest/most-resource-efficient goal | **FAILED** (unchanged) |

## 8. Verification

- Twin differential suite: **8/8 pass** (canonical 5 + short 2 + worker body-limit 1).
- Full `scripts/verify.sh` rc=0 at commit (184+3 tests; see log).
- Zero `src/` diff this stage (bench files + tests + docs only);
  canonical twin changed only by the ListIterator fix (differential
  re-passed after); perf-gate baselines untouched. Phase 3 report untouched.

**Approval requested:** items in §5 (canary redeploy, twin deploy(s),
prod-bench runs, cleanup) as separate checkboxes. Stopping here;
no production mutation made.
