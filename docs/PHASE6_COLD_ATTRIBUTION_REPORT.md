# Phase 6 Priority 1: cold-start attribution (2026-12-14)

Question: why did earlier cold-start measurements repeatedly lag the
equivalent JavaScript twin (Phase 4 E0 paired median +20.3 ms, classified
PARTIALLY PROVEN with rig confounds)? This experiment separates the stages
that earlier rigs conflated.

## Method

Rig: `[LOCAL-WORKERD]` only (wrangler dev / miniflare, loopback). No
production measurements. Harness: `scripts/bench-cold-attribution.mjs`.
Raw data: `results/p6-cold/raw.jsonl` (reused state, 8 rounds) and
`results/p6-cold-fresh/raw.jsonl` (state deleted before every boot,
6 rounds). All samples preserved, including first-round warm-up outliers.

Arms, all with equivalent Home semantics (the `bench-equivalent-home`
shape: budgets 8 ms / 100,000 writes / 1,500 requests per day, `lastSeen`
on ping, suspect 3m / alert 10m / escalate [owner, neighbour]):

| Arm | Entry | Upload |
|---|---|---:|
| still-full | generated default backend | 28.79 KiB (9.33 gzip) |
| still-shape | `--specialize --specialize-shape` | 6.25 KiB (2.55 gzip) |
| twin-js | checked-in twin, `index.js` | 6.13 KiB (2.56 gzip) |
| twin-ts | identical twin code, `index.ts` entry | 6.13 KiB (2.56 gzip) |

The twin-ts arm isolates the TypeScript-entry confound from earlier rigs.
Per trial a fresh wrangler process boots; order alternates forward and
reversed per round. Stages measured separately:

- `bootReadyMs`: process spawn to "Ready on" in the wrangler log
- `rootMs`: `GET /__health` (worker isolate initialization)
- `firstPingMs`: first `POST /home/kitchen/event/ping` (DO spawn, ctor, event)
- `stateMs` plus the in-DO cold trace (`STILL_COLD_TRACE=1`, Still arms)
- `warmPingMs`: second ping on the warm isolate

Compiler build time is measured separately: 50 ms per `still build`
(3 reps, both Still arms; the twin has no build step). It is not runtime
startup and is never counted in the stage timings.

## Results, reused state (8 rounds, medians)

| Arm | Boot ready | Root | First ping | Warm ping |
|---|---:|---:|---:|---:|
| still-full | 1190.2 ms | 9.9 ms | 14.0 ms | 9.3 ms |
| still-shape | 1186.5 ms | 10.0 ms | 12.7 ms | 9.0 ms |
| twin-js | 1188.4 ms | 9.9 ms | 12.7 ms | 9.0 ms |
| twin-ts | 1188.7 ms | 9.8 ms | 12.9 ms | 9.4 ms |

Paired first-ping deltas (same round): full vs twin-js median +1.9 ms
(8/8 rounds slower, range +0.1 to +5.2); shape vs twin-js median 0.0 ms
(3/8 slower); twin-ts vs twin-js median +0.4 ms; full vs shape +1.5 ms
(8/8). Root deltas are within ±0.3 ms median for every pairing.

In-DO trace for still-full: `ctorToInitMs` median about 1 ms,
`initToSyncMs` 0 to 1 ms, `firstEventMs` 0 to 1 ms across trials. The
per-shape backend returns `trace: null` (it has no cold trace).

## Results, fresh state per boot (6 rounds, medians)

Deleting `.wrangler` state before every boot adds roughly 12 ms to the
first ping and roughly 10 ms to root for every arm (storage provisioning
is platform work, identical across arms).

| Arm | Boot ready | Root | First ping | Warm ping |
|---|---:|---:|---:|---:|
| still-full | 1261.4 ms | 21.6 ms | 27.7 ms | 9.3 ms |
| still-shape | 1263.6 ms | 19.5 ms | 24.9 ms | 9.3 ms |
| twin-js | 1252.6 ms | 20.6 ms | 24.7 ms | 9.5 ms |
| twin-ts | 1259.6 ms | 19.8 ms | 26.2 ms | 10.1 ms |

Paired first-ping deltas: full vs twin-js median +3.1 ms (5/6 slower);
shape vs twin-js median -0.6 ms (2/6 slower); full vs shape +3.5 ms (6/6).

## Attribution

1. **Wrangler process startup dominates local cold experience** (about
   1.19 s reused state, 1.26 s fresh) and is identical across arms. It is
   local tooling startup, not language runtime cost.
2. **Worker isolate initialization shows no arm difference.** Root
   (`/__health`) medians are 9.8 to 10.0 ms reused and 19.5 to 21.6 ms
   fresh for every arm. The TypeScript-entry confound is measured at
   +0.4 ms (reused) and +0.9 ms (fresh) median for twin-ts vs twin-js,
   inside the noise of the rig. Bundle size (28.79 vs 6.2 KiB) does not
   charge the root stage measurably under miniflare.
3. **The remaining difference is Durable Object first-wake initialization
   in the full backend only:** +1.9 ms median first ping reused-state and
   +3.1 ms fresh-state versus both the twin and the per-shape backend,
   with warm-ping parity. The in-DO trace attributes roughly 1 to 2 ms of
   it to constructor plus engine initialization (index construction over
   the actor config, blob load). The per-shape backend, at twin bundle
   size with direct field access, is at parity in both modes.
4. **The historical +20 ms paired gap does not reproduce** under this
   stage-separated, alternating, entry-language-controlled rig in either
   state mode. Earlier rigs conflated stages and carried the confounds
   already recorded in Phase 4 (entry language, app directory/tooling
   caches, first-boot effects). The Phase 3 and Phase 4 reports stand as
   historical records; this report supersedes their cold-start claim for
   local workerd. Production snapshot startup remains historical Phase 3
   parity evidence, unrefreshed, and is not claimed by this local rig.

## Optimization decision

No code optimization is justified by this evidence. The full-backend
penalty is 1.5 to 3.5 ms on the first ping after a fresh process boot
only, warm performance is at parity, and the in-DO trace shows no single
hotspot large enough to shave safely (constructor-to-init is about 1 ms).
The existing remedy is already documented: qualifying programs can use
the specialized and per-shape backends, which measure at parity here.
Guessing at engine-init micro-optimizations for a sub-2 ms reused-state
effect would trade correctness risk for unmeasurable gain. If a future
profiled workload shows larger configs (many actors, large state blobs),
the trace stages in this harness are the attribution tool to rerun.

## Limitations

- `[LOCAL-WORKERD]` miniflare only. Miniflare may load module parts
  lazily in ways production snapshots do not; production startup claims
  are neither made nor refuted by this rig.
- One program shape (Home). Larger configs may scale the full-backend
  init cost; the harness accepts the same program per arm by construction.
- Boot-ready timing reads the wrangler log line, which is the standard
  local signal but includes wrangler's own startup work (identical across
  arms by paired design).

Reproduce: `node scripts/bench-cold-attribution.mjs 8` and
`FRESH_STATE=1 OUT_DIR=results/p6-cold-fresh node scripts/bench-cold-attribution.mjs 6`.
