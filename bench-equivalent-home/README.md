# bench-equivalent-home — equivalent-semantics JS twin (Phase 4 E0)

Hand-written JavaScript control matching the generated per-shape Still
backend for the sentinel-Home shape, feature for feature:

- budgets `cpu 8ms, writes 100000/day, requests 1500/day` (UTC-day rollover)
- `on ping -> lastSeen = now()`; interval suspect 3m / alert 10m /
  escalate [owner, neighbour] / refire cadence, keep-early alarm sync
- auth gate (`x-still-token` > Bearer, constant-time-ish compare, 401)
- body limits (Content-Length pre-read 413, 8MiB capped collect,
  >256KiB stream-through)
- sequenced notification journal capped at 1000
- webhook fire-and-forget dispatch on notify (per-shape semantics;
  performance rigs run with `STILL_WEBHOOK_URL` unset on both arms)

Behavioral equivalence is gated by `tests/equivalent-twin.test.ts`
(300-step seeded differential vs the generated per-shape class over
identical fake storage/clock). Storage representation differs
intentionally (coalesced `blob:main` + `notif:<seq8>` rows, mirroring
the full-engine journal); op/byte differences are measured by the
counting rig, not hidden.

This twin replaces `bench-default` for any Phase 4 comparative claim.
`bench-default` remains only as a labeled non-equivalent reference.
