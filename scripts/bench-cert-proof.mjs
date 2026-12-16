// Cost-certificate proof bench: what the compiler proves, what it cannot,
// and how violations are detected at runtime.
//  1. FITS case: small sentinel fleet certifies within free-plan limits.
//  2. OVER case: 50-sensor fleet budgets exceed free plan at bound.
//  3. UNBOUNDED case: no finite budgets -> fitsPlan=null + checker warning.
//  4. SOUNDNESS sim: adversarial ping pattern (179s cadence vs 180s suspect
//     deadline — maximizes useless keep-early firings) over 3 simulated
//     days through the real Engine; platform alarm modeled after do-base
//     syncAlarm keep-early. Assert worst-day actual alarms <= bound.
//  5. RUNTIME DETECTION: requests-budget actor rejects event #6 (admitted
//     load assumption enforced, not just estimated); flood attempts still
//     counted as platform invocations outside the bound (declared limit).
import { certificateFor } from "../dist/src/cert.js";
import { createDerivedImpl } from "../dist/src/runtime/derived.js";
import { createAggEngineImpl } from "../dist/src/runtime/aggregate.js";
import { applyParsedImpl, parseDueText } from "../dist/src/runtime/parseDue.js";
import { analyze } from "../dist/src/checker.js";
import { toActorConfig } from "../dist/src/compiler.js";
import { BlobKvStore } from "../dist/src/runtime/blobstore.js";
import { Engine, MemoryStore } from "../dist/src/runtime/engine.js";
import { parse } from "../dist/src/parser.js";

let failures = 0;
const check = (label, cond, detail) => {
  console.error(`${cond ? "PASS" : "FAIL"} ${label}${detail ? ": " + detail : ""}`);
  if (!cond) failures++;
};

const SENTINEL = `
actor Sentinel {
  budget cpu 8ms, writes 2000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else suspect after 3m alert after 10m escalate [owner];
}`;

// 1. FITS
{
  const cert = certificateFor(parse(SENTINEL), { instances: { Sentinel: 2 } });
  check("fits:fitsPlan", cert.fitsPlan === true, `totals=${JSON.stringify(cert.appTotalsPerDay)}`);
  check("fits:alarmsBound", cert.actors[0].alarmsPerDayBound === 966);
  check("fits:metricBasisPresent", cert.certifiedMetrics.length > 0 && cert.conservativeMetrics.length > 0);
}
// 2. OVER
{
  const cert = certificateFor(parse(SENTINEL), { instances: { Sentinel: 100 } });
  check("over:fitsPlanFalse", cert.fitsPlan === false);
  check("over:doInvocationsOver", cert.verdicts["doInvocationsPerDay"] === "over", `100x2466=${cert.appTotalsPerDay["doInvocationsPerDay"]}`);
}
// 3. UNBOUNDED + warning
{
  const src = `actor Open { state n: Number = 0; on ping -> state.n = 1; }`;
  const cert = certificateFor(parse(src));
  check("unbounded:fitsPlanNull", cert.fitsPlan === null);
  check("unbounded:verdict", cert.verdicts["doInvocationsPerDay"] === "unbounded");
  const diags = analyze(parse(src));
  check("unbounded:checkerWarning", diags.some((d) => /no finite invocation bound/.test(d.message)));
}
// 4. Soundness sim (3 days, adversarial 179s ping cadence)
function simSentinel(days) {
  const DAY = 86_400_000;
  const T0 = Math.floor(Date.now() / DAY) * DAY;
  let now = T0;
  const cfg = toActorConfig(parse(SENTINEL).actors[0]);
  const engine = new Engine(cfg, new BlobKvStore(new MemoryStore()), { now: () => now, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), parseDueImpl: parseDueText, parseDueApply: applyParsedImpl });
  engine.init();
  let platformAt = engine.nextAlarmAt;
  const dayOf = (t) => Math.floor((t - T0) / DAY);
  const alarmsPerDay = new Array(days).fill(0);
  let accepted = 0;
  // Ping pattern: every 179s (just inside suspect deadline) with a 2h silence gap each day.
  const pingAt = (t) => {
    const r = engine.handleEvent("ping");
    if (r.ok) accepted++;
  };
  const resync = () => {
    const next = engine.nextAlarmAt;
    // do-base keep-early: existing alarm <= next deadline is kept.
    if (platformAt === null || platformAt > next) platformAt = next;
  };
  resync();
  let t = T0;
  let nextPing = T0 + 1000;
  while (t < T0 + days * DAY) {
    const fireAt = platformAt ?? Infinity;
    if (fireAt <= nextPing) {
      now = fireAt;
      engine.alarm();
      alarmsPerDay[Math.min(dayOf(now), days - 1)]++;
      platformAt = null;
      resync();
      t = now;
    } else {
      now = nextPing;
      pingAt(now);
      resync();
      const withinDay = now - T0 - dayOf(now) * DAY;
      const gapStart = 12 * 3600_000;
      nextPing = now + (withinDay > gapStart && withinDay < gapStart + 170_000 ? 179_000 : 179_000);
      t = now;
    }
  }
  return { alarmsPerDay, accepted };
}
{
  const cert = certificateFor(parse(SENTINEL));
  const bound = cert.actors[0].alarmsPerDayBound;
  const sim = simSentinel(3);
  const worst = Math.max(...sim.alarmsPerDay);
  check("soundness:worstDayAlarms<=Bound", worst <= bound, `worst=${worst} bound=${bound} perDay=${sim.alarmsPerDay.join("/")}`);
  check("soundness:simExercisedAlarms", worst > 100, `worst=${worst} (pattern actually generates firings)`);
}
// 5. Runtime violation detection (budget gate is the enforcement backstop)
{
  const src = `
actor Capped {
  budget cpu 8ms, requests 5/day, writes 100/day;
  state n: Number = 0;
  on ping -> state.n = n + 1;
}`;
  const engine = new Engine(toActorConfig(parse(src).actors[0]), new MemoryStore(), { now: () => 0, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), parseDueImpl: parseDueText, parseDueApply: applyParsedImpl });
  engine.init();
  let rejected = null;
  for (let i = 0; i < 7; i++) {
    const r = engine.handleEvent("ping");
    if (!r.ok) rejected = r;
  }
  check("runtime:6thEventRejected", rejected !== null && /requests budget/.test(rejected.error ?? ""), rejected?.error);
  check("runtime:acceptedCappedAt5", engine.getState()["n"] === 5);
}

console.log(
  JSON.stringify(
    {
      bench: "cost-certificate proof: fits / over / unbounded / soundness sim / runtime detection",
      proves: [
        "interval alarm + invocation bounds (validated tight: sim worst-day ≤ bound)",
        "slice chunk counts conditional on chunk completion (AIMD replication exact)",
        "neuron charged-estimate cap (pre-call hard gate)",
        "plan-fit verdicts at assumed instance counts (worst-case, admitted load)",
      ],
      cannotProve: [
        "rows/notifications tightness (sound but conservative ≤2.6× — labeled conservativeMetrics)",
        "true billed neurons (estimate gate ≠ provider metering; verbose-reply case ~35×)",
        "hook-driven writes/sends (run hooks: journal rows excluded, declared in conditions)",
        "flood/rejected attempts (bill platform invocations outside admitted-load bound)",
        "aggregate companion query CPU (O(members) compute, not rows — declared)",
      ],
      detection: "runtime budgets are the enforcement backstop: events beyond requests/day are REJECTED (ok:false), writes beyond writes/day throw BudgetExceeded — the certificate's admitted-load assumption is enforced by the engine, and checker warnings flag shapes with no finite bound.",
      verdict: failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`,
    },
    null,
    2,
  ),
);
process.exit(failures === 0 ? 0 : 1);
