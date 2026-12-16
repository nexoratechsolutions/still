# Phase 5 Stage 3 — Mixed-workload validation (2026-12-13)

Validation only: no source/compiler/runtime changes (verified zero
`src/` diff), no production deployment. Differential gate passed
before comparative benchmarks (twin 5/5 + specialize suites).
Raw data: `results/p5-stage3/` (mixed-node, mixed-workerd).
Scripts: `scripts/bench-mixed-workload.mjs`,
`scripts/bench-mixed-workerd.mjs`, failure-injection tests in
`tests/specialize.test.ts` (+3).

## Evidence table

| # | Claim | Evidence (this session) | Class |
|---|---|---|---|
| 1 | Mixed sustained parity (shape vs twin) | 30k seeded steps (ping/alarm/burst phases): shape ping 3.386 vs twin 3.291 µs/op medians, alarm 7.116 vs 7.143 µs/op; journals **byte-identical across shape/spec/twin** after workload (1000-cap) | **PROVEN** `[LOCAL-NODE]` |
| 2 | Journal scaling bounded (shape) | Ping cost at journal 0/100/1000: 3.243→3.407 µs/op (+5%, twin slope similar 3.258→3.503); putBytes/op 226→241 B. Pre-fix shape alarm-class cost was 1,058 µs/op at cap (Stage 1) | **PROVEN** `[LOCAL-NODE]` |
| 3 | Multi-actor isolation + ordering | Node interleaved 4000-step run (shape+spec): targets owner-only/team-only, seqs contiguous per actor, state keys disjoint. Workerd: same checks all 4 ABBA rounds both backends | **PROVEN** `[LOCAL-NODE]`+`[LOCAL-WORKERD]` |
| 4 | Crash-window semantics (Stage 2 design) | Injection tests: (a) crash after notif-row put before main flush → seq reuse overwrites orphan, journal contiguous after recovery; (b) crash mid-migration → idempotent re-migration, no duplicates; (c) notif-put failure → no phantom, clean refire | **PROVEN** (documented Engine-parity window pinned by test) |
| 5 | Storage ops quantified | Sustained mixed: shape and twin identical op counts (44,594 puts / 13,593 deletes / 9,463,502 putBytes — same ops sequence). Spec identical op counts (putBytes counting invalid for its Map-blob representation — disclosed artifact, ops valid) | **PROVEN** `[LOCAL-NODE]` counting-KV |
| 6 | Workerd concurrent burst parity (shape vs spec) | 50-parallel-ping bursts ×4 ABBA rounds: shape 276 vs spec ~260–276 req/s median wall; sequential ping p50 7.91 vs 8.11 ms | **PROVEN parity** `[LOCAL-WORKERD]` (rig noise ±10%) |
| 7 | CPU advantage over twin | Paired node-cpu residual Δ+0.056 µs/op CI[0.009,0.118] signs 0/7 post-fix (Stage 2); mixed sustained Δ≈+0.1 µs median. Still ~2–3% slower in-process, not faster | **FAILED** (advantage claim); residual disadvantage **PARTIALLY PROVEN** small |
| 8 | Alarm/notify path parity | Alarm rep0-class measurements: shape 6.603 vs twin 6.623 µs/op `[LOCAL-NODE]` (Stage 2); mixed alarm medians 7.116 vs 7.143 | **PROVEN parity** |
| 9 | Memory/allocation advantage | Retained-heap proxies only (inconsistent across rigs); GC events 0 in-loop (E2 pattern); no allocation-rate rig exists | **UNPROVEN** |
| 10 | Production readiness/effect | No prod deployment (by instruction). Local workerd e2e + migration logic only | **PARTIALLY PROVEN** (see §2) |

## 1. Mixed-workload details

Sustained phase (30,000 seeded steps, alarm-when-due else ping,
day rollovers included): shape ping 3.386 / alarm 7.116 µs/op;
spec ping 4.550 / alarm 8.050 (spec template carries per-event
loadCaches/store overhead in this rig — measured, not theorized);
twin ping 3.291 / alarm 7.143. Burst phase (3,000 rapid pings):
shape 2.678 vs twin 2.671 µs/ping approx — parity.
Final journals after sustained phase are **identical across all
three arms** (content-equal, capped at 1000) — the strongest
equivalence evidence in this stage.

Journal scaling (steady ping at fixed journal sizes, day-jump
schedule): shape putBytes/op 226→241 B from journal 0→1000
(slope = notifSeq digits only); ping cost flat. Pre-fix shape
design would have serialized the journal on every persist
(Stage-1 alarm measurement: 113 KB/op at cap). Producer churn is
exercised by the 1000-cap tests (FIFO eviction with contiguous
retained seqs, Stage 2 test retained in suite).

Storage-efficiency accounting (sustained mixed, `[LOCAL-NODE]`):
shape ≡ twin op-for-op (puts 44,594; deletes 13,593; putBytes
9,463,502 both). The Stage-2 trade is precise: notify events now
cost 2 puts (+1 delete at cap) instead of 1 large put — op count
per notify +1, bytes per notify −99% at cap, ping-event cost
unchanged (1 put). No bottleneck: notify puts are ~150 B rows;
counting-rig workerd put+get at that size ≈ 5 µs/op class.

## 2. Production-readiness assessment (no deployment performed)

- **Deploy compatibility:** only recompiled `--specialize-shape`
  apps change format. On first wake after deploy, each actor
  migrates its in-row journal to rows synchronously in the
  constructor (idempotent, crash-safe per injection tests above);
  no downtime or data loss in the migration path itself.
- **Rollback limitation (explicit):** pre-fix shape code reading
  migrated state faults on notify (`m.notifications` undefined).
  Rollback of a migrated shape deployment requires a forward-fix,
  not a revert. Spec/full backends are unaffected by Stage 2.
- **Crash-window semantics:** seq-reuse overwrite window now
  equals the canonical Engine's (documented in Stage 2 report,
  pinned by injection test §4a). Pre-fix shape was stronger here
  (atomic seq+journal); this was the accepted trade for bounded
  per-event serialization. Monitorable via journal seq
  contiguity (any gap/overwrite is visible in `/notifications`).
- **Observability gap:** no metrics exist for notify rates,
  journal sizes, or migration events. Before any production
  rollout of recompiled shape apps, seq-contiguity spot-checks
  via `/notifications` are the available probe.
- **Residual risks:** (i) residual +0.056 µs/op CPU gap
  unattributed at this rig's sensitivity; (ii) alarm-workload
  rep design in attribution script (reps 1–4 degenerate — rep0
  and the fixed-schedule spec/shape script are the valid alarm
  measurements); (iii) cold-start disparity remains
  rig-confounded (Stage 1 §4); (iv) spec putBytes via counting-KV
  is a Map-serialization artifact — spec byte costs should be
  taken from the workerd counting rig, not `[LOCAL-NODE]`.

## 3. Verification record

- Differential gate before benchmarks: twin 5/5 + specialize suites PASS.
- New failure-injection tests: 3/3 PASS (crash-after-row, mid-migration
  crash, notif-put failure).
- Full verify rc=0: **184/184 tests** (181 + 3 injection), PERF GATE PASS
  (baselines unchanged by this stage), fx boundaries held.
- Zero `src/` diff; Phase 3 report untouched; Hyperdrive untouched.

**Next:** owner review. No Stage 4 begun.
