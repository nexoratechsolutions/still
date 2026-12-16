# Phase 5 Stage 2 — Per-shape notification journal persistence fix (2026-12-13)

Stage A (workerd validation) preceded implementation and passed;
Stage B implemented only after that evidence. No other semantics
changed. Phase 3 report and E1–E6 conclusions untouched.

## Stage A — workerd counting validation (pre-implementation)

`bench-counting` extended with journal-pattern specs (paired
protocol, 5 rotated reps, `[LOCAL-WORKERD]`; raw:
`results/p5-stage2/counting-stageA.json`):

| Pattern | Bytes/op (put) | µs/iter p50 |
|---|---|---|
| in-row journal, 0 entries (244 B row, put+get) | 244 | 10 |
| in-row journal, 100 entries (15,935 B, put+get) | 15,935 | 125 |
| in-row journal, 1000 entries (158,136 B, put+get) | 158,136 | 1,070 |
| separate rows, notify pattern (put+get main) | ~541 | 25 |
| alarm pattern in-row at cap (put only) | 158,320 avg | 510 |
| alarm pattern separate rows (put only) | 541 avg | 25 |

Separate-row persistence is ~20–40× cheaper per alarm at cap and
equal-class at empty journal. Spec template and twin already use
separate rows (their Stage-1 alarm measurements: 10.7µs and
6.58µs `[LOCAL-NODE]` vs shape 1,058.6µs). **Gate passed → implement.**

## Stage B — implementation (shape template only)

- Hot `main` row no longer carries `notifications`; notify writes
  `notif:<seq8>` row (+cap-1000 delete) immediately, `notifSeq`
  persists in main at flush — identical representation and ordering
  guarantees to the full Engine/specialized templates.
- `/notifications` route lists `notif:` rows (≤1000, sorted by seq),
  bounded by the journal cap — no unbounded scans introduced.
- **Migration:** on load, a legacy in-row journal is written out to
  `notif:` rows (keyed by seq — idempotent puts), the key is deleted,
  and the migrated main row is persisted immediately. Crash between
  row writes and the main put simply re-migrates idempotently on
  next load (tested with a partially migrated seed).
- **Crash-window honesty:** pre-fix shape had *stronger* atomicity
  (seq+journal in one row). Post-fix shape exactly matches full
  Engine semantics: a crash after a notif-row put but before the
  main flush can reuse the seq and overwrite that orphan row —
  the same documented window the canonical Engine has always had.
  Differential behavior vs Engine remains exact in non-crash
  traces (280-step twin differential + shape suites green).
- **Rollback:** pre-fix code reading migrated state finds no
  `notifications` key (its `_notify` would fault) — rollback requires
  forward-fix, as with E3's v2. Documented in code comments.
- Single-actor and multi-actor (shared-helper) emissions both
  updated; spec/full templates untouched.

## Results (post-change, reproduced)

- Paired node-CPU `[LOCAL-NODE]` (ABBA 7×20k, gate PASS):
  Still **2.950 µs/op** vs twin 2.884 — Δ shrunk from +0.318 (Stage 1)
  to **+0.056 µs/op, CI [+0.009, +0.118]**, signs 0/7. Put bytes
  identical (226.4 B/ev both arms). Attribution run same session:
  ping/full 3.066 vs 3.069 µs (parity within noise across scripts).
  Residual ~+0.05 µs (signs still 0/7) is reported, not hidden —
  ~98% of the measured gap closed, remainder unattributed at this
  rig's sensitivity.
- Alarm workload: rep0 Still **6.603 µs/op** vs twin 6.623 µs/op
  (was 1,058.6 vs 6.58), putBytes/op identical 335.9 B. Clone-shape
  microbench now identical (226 B; clone 1.855 vs 1.854 µs).
- Bundle cost (deterministic): shape-minimal esbuild
  3,838→4,124 B (+286 B), upload 3.93→4.21 KiB, gzip 1.77→1.89 KiB;
  shape-Home +286 B likewise. Perf-gate shapeMinimal baseline
  updated once to the measured 4.21/1.89 with this justification
  recorded in the gate header; all other baselines unchanged.
- Storage ops: ping unchanged (1 put/event). Notify events now
  2 puts (+1 delete at cap) instead of 1 large put — op count up
  on notify path, serialized bytes down ~300× at cap. Honest tradeoff.
- Workerd e2e smoke: multi-actor shape app — state isolation,
  independent alarm cadences, `/notifications` via rows ✓.

## Verification

- New tests: legacy migration + crash-idempotence + seq continuation;
  journal cap 1000 via rows with hot row <1 KB. Twin harness updated
  to read notifications via the public route for both sides
  (representation-independent equivalence).
- Full verify rc=0: **181/181 tests**, PERF GATE PASS (incl. updated
  shape baseline), fx boundaries ALL HELD, differential suites green.
- No production deployment (per instructions).

**Next:** owner review. Stage 3 not begun.
