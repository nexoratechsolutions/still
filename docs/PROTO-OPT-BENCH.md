# PROTO-OPT-BENCH — Phase 3 baseline census (HEAD 9c08b5b)

Independent re-measurement of the prior performance claims at the audit
baseline, plus a reproducible one-command harness for future regression
gates. **Scope of this document/harness: local measurements and bundle
census only. No production numbers are produced here** (see
"What local numbers cannot prove" below).

| Item | Value |
|---|---|
| Harness | `scripts/bench-phase3-baseline.mjs` (Node, stdlib only; sha256 `f30fd3cf3a3662d3188505de0ae3bbcadd25698dda5d0e76fbad93d690c40a34`) |
| Git HEAD | `9c08b5bc35438ee6bc6694ee617891be09b888ef` |
| Authoritative run | 2026-12-13T03:34:14.770Z → 03:35:04.697Z (50.8 s wall, exit 0, `ok:true`, `errors:[]`) |
| Why `.mjs`, not `.sh` | The contract is one JSON document with raw per-trial data, process-group lifecycle for repeated workerd boots, parsing of three existing harnesses' stdout, and statistics. In shell that means python heredocs + jq (jq is not a repo dependency); Node is already required everywhere here and `spawn`/`fetch` cover it. |

## Rig identification (captured by the harness in its JSON `rig` object)

| Field | Value |
|---|---|
| Hostname | `dev-e5-flex` |
| Platform | `linux 7.0.0-1013-oracle x64` |
| CPU | AMD EPYC 9J14 96-Core Processor, 20 CPUs visible |
| Memory | 54.9 GiB |
| Load average at assembly | `[1.52, 1.34, 0.81]` |
| Node | `v22.24.0` |
| Wrangler | `4.173.1` |
| workerd | `workerd 2026-12-08` |
| curl | `curl 8.5.0 (x86_64-pc-linux-gnu) libcurl/8.5.0 …` |
| Python | `3.12.3` (used internally by `cold-bench.sh`) |
| Git | detached HEAD at `9c08b5b…` (clean worktree, see Provenance) |

Reproduce figures only on the same rig class. Absolute local numbers are
session-sensitive (see trial-spread analysis): the JS latency baseline
moved +23.8% between the audit session and this session while Still moved
+4.2%, on a low-load host. Treat cross-session absolutes as ±25% until
more sessions say otherwise; within-session Still-vs-JS ratios and bundle
sizes are far stabler.

## Provenance of the authoritative run (read this before trusting the tables)

The first run was executed in the main tree and **discarded**: during it,
concurrent uncommitted edits landed in `src/compiler.ts`,
`src/runtime/do-base.ts`, `src/runtime/engine.ts` (mtimes 03:31:21–03:32:02,
mid-run) and `e2e-app/` was rebuilt by another process (03:32:14). Evidence
of contamination: that run's sentinel bundle was 98.76 KiB vs 97.68 KiB
clean (+1.08 KiB), its cold Still boots contained 58.551 ms / 30.278 ms
outliers, and its JS cold boots contained an implausible 0.127 ms sample.

The tables below are from a second run in a **clean detached worktree at
9c08b5b** (`git worktree add --detach … 9c08b5b…`, shared `node_modules`
symlink — that symlink is the `?? node_modules` entry in the JSON's
git-status fields; the only other entry is the harness copy itself). The
harness file in the worktree is byte-identical to
`scripts/bench-phase3-baseline.mjs` in the main tree (sha256 above, `diff`
empty). The discarded run is used only as cautionary evidence in the
spread analysis; no table below mixes the two runs.

## Methodology (what the harness does, in order)

`node scripts/bench-phase3-baseline.mjs [--out=path.json]` — progress to
stderr, exactly one JSON document to stdout, exit 0 iff all sections pass
1. `npm run build` (so generated apps/perf2 measure current `src/`, not a
   stale `dist/`), then rebuild `e2e-app` fresh per `scripts/e2e.sh:6-7`
   (`node dist/src/cli.js build examples/e2e.still -o e2e-app`) so its
   provenance is this run, not a stale ignored directory.
2. **Latency:** boot `e2e-app` (Still, :18791) and `bench-default` (JS DO,
   :18792) once each (`wrangler dev --local --ip 127.0.0.1`, GET `/`
   readiness poll as in `latency-compare.sh`), then 3 trials × 20 sequential
   POST pings per app, each timed by a fresh `curl -w %{time_total}` process
   — the same measurement `latency-compare.sh` uses. URLs:
   Still `/home/kitchen/event/ping`, JS `/event/ping`. All 120 samples
   returned HTTP 200.
3. **Cold:** invoke `scripts/cold-bench.sh` unchanged, 5 boots each
   (Still :18811, JS :18812): wait for `Ready on` in the log (no HTTP
   probe), time the first POST ping. Boot-order raw values are recovered
   from the `/tmp/cold-<label>.txt` file cold-bench appends to; its printed
   sorted list + median are also captured verbatim. Sub-1 ms samples are
   flagged in `suspectSamplesBelow1ms` (cold-bench does not check curl's
   exit code/HTTP status, so a refused first curl records a fake-fast
   sample; none occurred in the authoritative run).
4. **Bundle census:** `wrangler deploy --dry-run` per app, `Total Upload`
   line captured verbatim (ANSI stripped).
   Still sentinel (full): recipe from `scripts/deploy-sentinel.sh:36`,
   `node dist/src/cli.js build examples/sentinel.still -o <tmp>/sentinel --app-name still-sentinel`.
   Still lite: recipe from `scripts/verify.sh:49-51`,
   `node dist/src/cli.js build examples/e2e.still -o <tmp>/lite --no-ai --no-bindings`.
   Both are built into a temp dir (removed after capture) so a run leaves
   no app dirs in the tree. JS: in-tree `bench-default/`, `bench-stream-js/`
   (no build step).
5. **Engine:** `node scripts/perf2.mjs --quick --no-cpu-prof`; the
   `a_pingHandleEvent` (ping) and `b1_pingPlusInvalidationOnly`
   (ping+invalidation) bench objects are embedded verbatim.

**Median definition:** conventional median (mean of the two central values
for even n). `latency-compare.sh` used upper-median `sorted[len//2]`; for
cold n=5 the two definitions coincide. Differences on even n here are
≪ trial spread. No number in this doc is a single run: every headline is a
pooled/median-of-N statistic with its spread shown.

## Raw results (authoritative run)

### 1. Local latency — 3 trials × 20 sequential pings per app

Still (`e2e-app`, pooled n=60): **median 6.317 ms**, min 5.549, max 45.906,
trial medians `[6.690, 6.232, 6.044]`.
JS (`bench-default`, pooled n=60): **median 9.323 ms**, min 7.670, max 11.534,
trial medians `[9.224, 9.422, 9.281]`.
Delta: Still − JS = **−3.006 ms**, ratio Still/JS = **0.6776**.

| App | Trial | Median ms | Min ms | Max ms | Spread ms | Raw samples ms (in order) |
|---|---|---:|---:|---:|---:|---|
| Still | 1 | 6.690 | 5.708 | 45.906 | 40.198 | 45.906, 6.736, 6.535, 7.349, 6.797, 6.060, 7.217, 6.740, 7.274, 6.791, 6.484, 6.746, 5.777, 5.708, 6.644, 5.830, 6.894, 6.101, 6.047, 6.527 |
| Still | 2 | 6.232 | 5.826 | 6.963 | 1.137 | 6.805, 6.062, 6.131, 5.991, 6.444, 6.330, 6.604, 6.963, 6.698, 5.896, 6.830, 5.826, 6.643, 6.550, 5.927, 6.046, 6.135, 6.119, 6.347, 6.105 |
| Still | 3 | 6.044 | 5.549 | 10.410 | 4.861 | 10.410, 6.090, 6.147, 5.549, 5.857, 6.004, 5.940, 5.973, 5.806, 6.576, 5.869, 6.010, 6.532, 6.793, 6.624, 6.305, 5.898, 6.079, 6.770, 5.845 |
| JS | 1 | 9.224 | 8.509 | 11.306 | 2.797 | 10.819, 10.348, 8.836, 10.716, 8.933, 9.869, 8.925, 9.586, 11.306, 9.908, 9.005, 9.773, 8.715, 8.509, 8.555, 9.595, 9.155, 9.293, 8.698, 8.552 |
| JS | 2 | 9.422 | 7.801 | 11.534 | 3.733 | 9.410, 9.776, 7.801, 9.968, 8.563, 8.376, 10.293, 10.472, 11.534, 10.820, 8.904, 8.514, 9.434, 9.479, 10.091, 8.862, 9.589, 8.429, 9.311, 9.259 |
| JS | 3 | 9.281 | 7.670 | 10.866 | 3.196 | 7.670, 9.335, 10.035, 9.671, 8.704, 9.711, 9.603, 10.866, 8.848, 9.135, 9.227, 8.449, 8.152, 8.804, 9.640, 9.094, 8.511, 10.254, 10.764, 9.837 |

### 2. Local cold first-ping — 5 boots each (via cold-bench.sh)

Still: **median 14.849 ms**, boot order `[14.302, 14.986, 14.849, 17.096, 14.322]`,
sorted `[14.302, 14.322, 14.849, 14.986, 17.096]`, spread 2.794 ms (18.8% of median).
JS: **median 12.177 ms**, boot order `[12.177, 11.647, 11.306, 12.525, 12.351]`,
sorted `[11.306, 11.647, 12.177, 12.351, 12.525]`, spread 1.219 ms (10.0% of median).
Delta: Still − JS = **+2.672 ms**, ratio **1.2194**. No suspect sub-1 ms samples.
Exact cold-bench lines: `phase3-still cold first-ping ms: [14.3, 14.3, 14.8, 15.0, 17.1] median=14.8ms`;
`phase3-js cold first-ping ms: [11.3, 11.6, 12.2, 12.4, 12.5] median=12.2ms`.

### 3. Bundle census — `wrangler deploy --dry-run`

| App | Exact line | Upload KiB | Gzip KiB |
|---|---|---:|---:|
| Still sentinel (full) | `Total Upload: 97.68 KiB / gzip: 23.89 KiB` | 97.68 | 23.89 |
| Still lite (`--no-ai --no-bindings`) | `Total Upload: 88.76 KiB / gzip: 21.50 KiB` | 88.76 | 21.50 |
| JS bench-default | `Total Upload: 1.71 KiB / gzip: 0.66 KiB` | 1.71 | 0.66 |
| JS bench-stream-js | `Total Upload: 1.22 KiB / gzip: 0.56 KiB` | 1.22 | 0.56 |

Bindings on sentinel dry-run: `env.HOME`, `env.INVOICE`, `env.HOME_AREA`
(Durable Objects) + `env.AI`. Lite drops `INVOICE` (single-actor e2e
program) but keeps `env.AI` in its wrangler config at 9c08b5b despite
`--no-ai` — recorded as-is, not editorialised. Note the size comparison is
**not feature-parity**: sentinel ships Home+Invoice+area-quorum+AI-binding
machinery; the JS benches are minimal single-actor ping/alarm handlers.
Sentinel − lite = 8.92 KiB upload / 2.39 KiB gzip is the only like-for-like
Still-vs-Still delta here.

### 4. Engine µs/op — perf2 --quick

Node-process numbers (`MemoryStore`), quick scale (ping 12,500 iters/run,
invalidation 5,000/run, median of 5 runs inside perf2):

| Bench | µs/op | ops/sec | runMs (raw, 5 runs) |
|---|---:|---:|---|
| `a_pingHandleEvent` (ping) | **0.361** | 2,772,611 | `[11.219, 4.585, 4.451, 4.508, 4.123]` |
| `b1_pingPlusInvalidationOnly` (ping+invalidation) | **0.436** | 2,293,210 | `[8.529, 3.937, 2.180, 2.110, 2.163]` |

(`derivedComputationsPerEvent: 0` on b1 confirms invalidation-only, no
recompute.) perf2's first timed run is inflated in both benches (11.219 /
8.529 ms vs ~4.5 / ~2.15 ms steady) despite its warmup — the median-of-5 is
doing real work; do not quote `runMs[0]`-style numbers from this harness.

## Trial-spread analysis and prior-claim verdicts

| Prior claim (to re-verify) | This run | Verdict |
|---|---|---|
| Local latency Still 6.06 ms vs JS 7.53 ms median | Still pooled 6.317 (+4.2% vs 6.06; prior value lies inside this run's trial-median range 6.044–6.690). JS pooled 9.323 (**+23.8%** vs 7.53; JS trial medians are tight, 9.224–9.422, so this is not within-session noise) | **Direction reproduces, absolutes only partly.** Still-faster-locally: yes (ratio 0.678 now vs 0.805 implied by the prior pair, −15.8% relative). The prior JS absolute does **not** reproduce within noise — cross-session rig drift dominates. Quote the ratio, not the old absolutes. |
| Local cold Still 14.2–14.8 ms vs JS 11.7 ms (5 boots) | Still median 14.849 (+4.6% vs 14.2, +0.3% vs 14.8); JS 12.177 (+4.1% vs 11.7); ratio 1.2194 vs prior-implied 1.214–1.265 | **Reproduces within noise**, including direction (Still slower cold locally). |
| Sentinel dry-run ~85–97 KiB upload | 97.68 KiB / 23.89 KiB gzip | **Reproduces** (0.7% above the top of the approximate prior range; lite 88.76 KiB also inside it). |
| Prod sustained 60 s interleaved Still 214.2 vs JS 214.3 req/s | — | **Not re-measured.** This harness deploys nothing and measures no production path; the claim stands or falls on the prod harness (`scripts/bench-prod-sustained.py`, commit ade84a5), untouched here. |
| Prod cold parity 67–81 vs 69–89 ms after redeploy | — | **Not re-measured**, same reason. Local cold (above) is a different regime and must not be substituted. |

Spread observations that matter for Phase 3 optimisation work:

- **Still latency drifts within a boot**: trial medians 6.690 → 6.232 → 6.044
  (−9.7% first-to-last), and trial 1's first sample is 45.906 ms (first ping
  after a GET-only readiness probe = DO spawn; the boot probe never touches
  the ping route). Medians absorb it, but any single-trial (20-ping) Still
  number carries ~±10% trial-selection noise. JS shows no such drift (2.1%).
- **Cold medians are robust, cold samples are not**: clean-run spreads were
  18.8%/10.0% of median, yet the discarded contaminated run produced boots
  at 58.551 ms (3.9× its median) and a fake 0.127 ms. Median-of-5 survived
  both; a single-boot cold number would not have. Never gate on one boot.
- **Bundle sizes are the most reproducible numbers here**: sentinel came
  out 97.68 KiB in three independent builds this session (probe, clean
  worktree; the 98.76 KiB outlier was the contaminated tree). Perf2 µs/op
  repeated within ~3% across the session's three runs (ping 0.358–0.37,
  invalidation 0.436–0.449).

## What local workerd numbers cannot prove about production

- Local loopback latency excludes WAN/edge routing, TLS, Cloudflare
  isolate placement (snapshots, reuse, eviction), real DO placement and
  SQLite storage latency, and production CPU limits/frequency. A local
  Still<JS latency edge does not imply a production latency edge — that is
  exactly why the prior prod result is *parity* (214.2 vs 214.3 req/s)
  while local shows a 32% median gap.
- Local cold first-ping measures `wrangler dev` + workerd isolate/DO spawn
  on this VM. Production cold includes deploy/placement/snapshot effects
  (prior prod: 67–89 ms both sides, startup reported 4–8 ms). Local cold
  ordering (Still > JS) must not be extrapolated to production ordering.
- Perf2 runs in Node on `MemoryStore` — a CPU floor. Perf2's
  serialized-byte/store-op accounting is the bridge to platform cost; µs/op
  alone is not a prod prediction.
- Bundle census proves upload/gzip size only — not startup time, memory,
  or request cost in production.

## Regression-gate proposal (for wiring into scripts/verify.sh later — not wired here)

Store the baseline JSON once from a clean tree
(`docs/phase3-baseline.json` — creating it is follow-up work outside this
task's two-file scope), then gate on *confirmed* regressions so one noisy
session cannot block:

```bash
node scripts/bench-phase3-baseline.mjs --out=/tmp/phase3-current.json >/dev/null
python3 - /tmp/phase3-current.json docs/phase3-baseline.json <<'PY'
import json,sys
cur=json.load(open(sys.argv[1])); base=json.load(open(sys.argv[2]))
def chk(name,curv,basev,lim):
    pct=(curv/basev-1)*100
    print(f"{'FAIL' if pct>lim else 'ok  '} {name}: {curv} vs base {basev} ({pct:+.1f}%, limit +{lim}%)")
    return pct>lim
fails=False
fails|=chk("latency pooled median Still ms", cur["results"]["latency"]["still"]["pooled"]["medianMs"], base["results"]["latency"]["still"]["pooled"]["medianMs"], 10)
fails|=chk("latency pooled ratio Still/JS", cur["results"]["latency"]["deltaPooled"]["ratioStillOverJs"], base["results"]["latency"]["deltaPooled"]["ratioStillOverJs"], 10)
fails|=chk("cold median Still ms", cur["results"]["cold"]["still"]["medianMs"], base["results"]["cold"]["still"]["medianMs"], 20)
fails|=chk("bundle sentinel upload KiB", cur["results"]["bundle"]["results"]["stillSentinelFull"]["uploadKiB"], base["results"]["bundle"]["results"]["stillSentinelFull"]["uploadKiB"], 5)
fails|=chk("bundle sentinel gzip KiB", cur["results"]["bundle"]["results"]["stillSentinelFull"]["gzipKiB"], base["results"]["bundle"]["results"]["stillSentinelFull"]["gzipKiB"], 5)
fails|=chk("bundle lite upload KiB", cur["results"]["bundle"]["results"]["stillLite"]["uploadKiB"], base["results"]["bundle"]["results"]["stillLite"]["uploadKiB"], 5)
fails|=chk("perf2 ping us/op", cur["results"]["enginePerf2Quick"]["ping"]["usPerOp"], base["results"]["enginePerf2Quick"]["ping"]["usPerOp"], 15)
fails|=chk("perf2 ping+invalidation us/op", cur["results"]["enginePerf2Quick"]["pingPlusInvalidation"]["usPerOp"], base["results"]["enginePerf2Quick"]["pingPlusInvalidation"]["usPerOp"], 15)
sys.exit(1 if fails else 0)
PY
```

Thresholds calibrated to this baseline (ceilings: latency pooled ≤ 6.949 ms,
ratio ≤ 0.7454, cold Still ≤ 17.819 ms, sentinel ≤ 102.56 KiB / 25.08 KiB gzip,
lite ≤ 93.20 KiB / 22.58 KiB gzip, perf2 ≤ 0.415 / 0.501 µs/op). Rationale:
latency 10% is the requested example threshold and Still reproduced the
prior absolute within 4.2%, but JS drifted +23.8% cross-session — so a
latency FAIL at exactly 10% requires **one confirmation rerun and fails only
if the two-run pooled median still exceeds +10%**; the Still/JS ratio check
cancels rig drift. Cold gets 20% (boot spread is ~19% of median; median-of-5
session drift observed ≤5%). Bundles get 5% (deterministic builds; any move
is real). Perf2 gets 15% (same-session repeats within ~3%, cross-session CPU
drift unknown).

The comparator above was exercised before writing this doc: clean-vs-clean
passes (exit 0), the discarded contaminated run also passes against the
clean baseline (all within limits — it was excluded for provenance, not for
failing numbers), and a synthetic +25% latency mutation fails with exit 1.

Run protocol / caveats for the gate: same rig class as the baseline
(hostname/CPU in JSON `rig`); ports 18791/18792/18811/18812 must be free
(hardcoded — parallel harness runs would collide); ~1 minute per run;
compare only the named fields (temp-dir paths in bundle `appDir` vary per
run); re-baseline deliberately (documented commit of a new baseline JSON),
never auto-update on failure. Revisit thresholds after three recorded
sessions — this calibration rests on one clean session plus one discarded
contaminated session, which is thin evidence for the latency/cold bands.

## Reproduction

```bash
npm run build   # harness also does this itself; harmless to pre-run
node scripts/bench-phase3-baseline.mjs --out=/tmp/phase3-baseline.json
# stdout: single JSON doc; stderr: progress; exit 0 iff all sections pass
```

Expected on this rig: ~50–80 s, exit 0. The harness rebuilds `dist/` and
`e2e-app/` (both gitignored), builds sentinel/lite apps under a temp dir
(removed afterwards), and boots workerd on the ports above. It does not
deploy anything and needs no credentials.
