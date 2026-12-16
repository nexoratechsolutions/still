# bench-equivalent-short — short-interval JS twin (Phase 5 P-1, benchmark-only)

Copy of bench-equivalent-home with cadence constants changed for the
short program (`expect ping every 1s else alert after 2s escalate
[owner]`): ALERT_AFTER_MS=2000, SUSPECT_AFTER_MS=2500 (unreachable —
alert branch evaluated first; _nextAlarm min picks the alert
deadline), REFIRE_MS=2000, ESCALATE_TO=["owner"]. All other
semantics (auth, body caps, budgets 1500/100000, journal rows,
webhook fire-and-forget) identical to the canonical twin.

Equivalence is gated by tests/equivalent-twin.test.ts (short
differential) against the generated per-shape class for the short
program. This variant exists only so production A/B can measure
alarm cycles at benchmark timescales. It is NOT deployed without
separate owner approval (Stage 5C).
