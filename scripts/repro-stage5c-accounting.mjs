#!/usr/bin/env node
/**
 * Phase 5 Stage 6A: reconstruct Stage 5C per-instance budget accounting
 * from the preserved raw results. Proves/disproves the root-cause claim:
 * canonical-phase successes + short-phase successes per instance name
 * sum to exactly the 1500/day requests cap in every round.
 * Read-only over results/p5-stage5/. Writes JSON report to stdout.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const can = JSON.parse(readFileSync(join(ROOT, "results/p5-stage5/prod-ab-canonical.json"), "utf8"));
const short = JSON.parse(readFileSync(join(ROOT, "results/p5-stage5/prod-ab-short.json"), "utf8"));

const rows = can.rounds.map((cr, i) => {
  const sr = short.rounds[i];
  const canonStillSucc = cr.still.n - cr.still.errors;
  const shortStillSucc = sr.still.n - sr.still.errors;
  const canonJsSucc = cr.js.n - cr.js.errors;
  const shortJsSucc = sr.js.n - sr.js.errors;
  return {
    round: i,
    instance: `kitchen-p5r${i}`,
    stillCanonicalSuccesses: canonStillSucc,
    stillShortSuccesses: shortStillSucc,
    stillTotalSuccesses: canonStillSucc + shortStillSucc,
    stillShortErrors: sr.still.errors,
    jsTotalSuccessesAcrossWorkers: canonJsSucc + shortJsSucc,
    jsShortErrors: sr.js.errors,
  };
});
const allAtCap = rows.every((r) => r.stillTotalSuccesses === 1500);
console.log(JSON.stringify({
  claim: "per-instance successes across canonical+short phases sum to the 1500/day cap in every round (instance names kitchen-p5r{round} reused across phases on still-p5-canary; JS arms were on separate fresh workers)",
  rows,
  allRoundsExactlyAtCap: allAtCap,
  canonicalStillErrorsTotal: can.rounds.reduce((a, r) => a + r.still.errors, 0),
  shortStillErrorsTotal: short.rounds.reduce((a, r) => a + r.still.errors, 0),
  shortJsErrorsTotal: short.rounds.reduce((a, r) => a + r.js.errors, 0),
  verdict: allAtCap
    ? "ROOT CAUSE CONFIRMED: budget exhaustion from cross-phase instance reuse; canonical results (completed pre-exhaustion per instance) remain valid; short-arm latency/alarm data invalid as recorded in Stage 5C execution report"
    : "NOT CONFIRMED: sums differ from cap — investigate further",
}, null, 2));
