# Phase 5 Stage 8 — Fresh-namespace diagnostic canary: preflight & approval request (2026-12-13)

Stages A (read-only preflight) and B (local validation) complete.
**No production mutations were made.** Stage D execution requires
explicit owner approval of §6 below. The diagnostic script is
prepared at `scripts/diag-canary2.sh` and refuses to run without
`APPROVED=1` (verified).

## 1. Production inventory (read-only re-verification)

HEAD `229acd2`, clean tree at preflight start (this stage's changes
are docs/scripts/results only). Account `07fe87ba…ea260`.

| Worker | Status |
|---|---|
| still-sentinel | present, version `f608483f…` unchanged (2026-12-12) |
| still-vec-probe | present, `fe2399ab…` unchanged |
| still-cache-probe | present, `2d9d4b56…` unchanged |
| still-p5-canary / -twin / -twin-short | absent (10007, re-verified) |
| **still-p5-canary2** | **absent — never deployed** (10007 this session) |

DO residue from Stage 5B/5C deletions remains UNVERIFIED (no
namespace-listing CLI in wrangler 4.173.1; untouched).

## 2. Diagnostic artifact (exact)

Program: short-interval Home (bytes in
`results/p5-stage8/canary2-program.still`, sha256 `4c2833f9…` —
same source as Stage 5B/5C canary). Built from HEAD `229acd2`:

| File | sha256 | Note |
|---|---|---|
| wrangler.jsonc | `70c92590…` | differs from Stage 5B config only by `name: still-p5-canary2` (diff-verified) |
| src/actors.ts | `18e0946c…` | **identical** to Stage 5B/5C artifact |
| src/index.ts | `42a4d996…` | **identical** |

Config: DO binding `HOME → Home`, migration `v1
new_sqlite_classes:[Home]`, minify on, `upload_source_maps:false`,
**no compatibility flags**. Dry-run: 5.97 KiB / 2.49 KiB gzip,
esbuild-alone 5,925 B. Journal-row code present (migration block,
`notif:` put/delete/list in artifact).

**Namespace assumption (stated precisely):** DO namespaces are
created per script + class binding. `still-p5-canary2` has never
existed as a script (10007), so no namespace for it can pre-exist;
its `Home` namespace will be created fresh at deploy. This is by
construction + name-absence evidence; direct namespace listing is
not available via CLI (limitation recorded). The experiment
therefore isolates the namespace-reuse hypothesis: identical
code, genuinely fresh namespace.

## 3. Local validation (Stage B, all local rigs)

- Node reused-state repro (`scripts/repro-canary-reused-state.mjs`
  on the exact canary2 artifact): fresh, Stage-5B-final @+8s,
  @+2h, @+30d — ctor/ping/alarm/fetch all succeed, journal
  contiguous. **ALL SCENARIOS PASS**.
- Workerd restart cycle (fresh boot → smoke → kill → 4s down with
  overdue alarm → restart same state): ping 200, notifications
  intact with correct refire, probes exit 0 both boots; no
  exception in wrangler log. (`results/p5-stage8/local-validation.log`)
- Probe script against local canary2 app: exit 0, contiguous seq.
- `wrangler tail` flags verified (`--format json|pretty`,
  `--status error`); capture procedure rehearsed only as far as
  command validity — tailing a not-yet-deployed worker is not
  possible locally (noted limitation).
- `scripts/diag-canary2.sh` syntax-checked; approval guard
  verified (refuses without `APPROVED=1`, performs no calls).

## 4. Exact Stage D sequence (prepared, NOT executed)

Script: `scripts/diag-canary2.sh` (the executable form of this plan).
Steps, in order, with expected effects:

1. `APPROVED=1 bash scripts/diag-canary2.sh /tmp/p5-canary2-build`
   (build dir rebuilt from HEAD at execution time; hashes must
   re-match §2 or the script's deploy step is not run — operator
   checks hashes printed in §2 before invoking).
2. Deploy `still-p5-canary2` (only mutation #1). Expected:
   version created under fresh namespace; URL
   `https://still-p5-canary2.pharma-pos-licence.workers.dev`.
3. Start `wrangler tail still-p5-canary2 --format json` →
   `results/p5-stage8/tail-canary2.jsonl` (250s cap), wait 8s for
   connection. Tail starts **after deploy, before first ping**.
4. **Single first ping** `POST /home/kitchen/event/ping`:
   - 200 `{"ok":true}` → proceed; the 1101 does not reproduce on
     a fresh namespace (namespace hypothesis strengthened).
   - 500/1101 → **abort**: stop, preserve tail log excerpt
     (exception text/stack distinguishes routing vs worker init
     vs DO construction vs alarm), delete worker, verify absence,
     exit 1. No retry.
5. Alarm smoke: sleep 3s → notifications expect alert+escalate
   seq 1,2 `[owner]`; probe script expect exit 0.
6. Cleanup: `wrangler delete --name still-p5-canary2`; verify
   absence (deployments 10007 + sentinel version unchanged).
   DO residue recorded as unverified (same limitation as 5B/5C).
Volume: <15 requests total vs 1500/day instance budget.
Abort thresholds: deploy failure, tail-connect failure, ping
non-200, missing notifications after 5s total wait, probe exit 1,
any error touching other workers (none possible — isolated script).

Diagnostic value: outcome (with tail log) separates namespace
binding failure (fresh name healthy vs reused name 1101) from a
latent code defect (fresh name also 1101 **with stack trace** —
then a local fix becomes justified and reviewable).

## 5. Classifications (pre-execution)

| Claim | Class |
|---|---|
| Inventory/names/head verified read-only | **PROVEN** |
| Artifact determinism (identical code to working 5B + failed 5C) | **PROVEN** |
| Fresh-name ⇒ fresh namespace | **PARTIALLY PROVEN** (by construction + absence; no CLI listing exists) |
| Local health of exact artifact (fresh + reused + restart) | **PROVEN** `[LOCAL-NODE]`+`[LOCAL-WORKERD]` |
| Tail capture procedure | **PARTIALLY PROVEN** (flags/help verified; live tail untested until deploy) |
| Prod outcome either way | **UNPROVEN** (approval pending) |
| Root cause of 5C 1101 | **PARTIALLY PROVEN** (namespace hypothesis leading, unconfirmed) |

## 6. Approval record — PENDING

Requested explicit approval, exact scope:
> Deploy only `still-p5-canary2` from the §2 artifact, capture
> `wrangler tail` before the single first ping, run the §4 smoke
> (ping → alarm wait → notifications → probe), abort+delete on any
> failure with no retry, then delete the worker and verify absence.
> No other production changes, no benchmarks, no twin deploys.

No approval has been received for Stage D yet. **Stopping here.**
