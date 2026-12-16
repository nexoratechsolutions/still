#!/usr/bin/env node
/**
 * Phase 5 Stage 4 production benchmark (interleaved ABBA, equivalent
 * semantics arms supplied by operator-deployed URLs).
 *
 * SAFETY: refuses non-localhost URLs unless --prod is passed, and
 * refuses --prod with localhost URLs. This script never deploys,
 * deletes, or mutates infrastructure; it only issues GET/POST
 * requests. Deployment of the arms is an explicit owner step
 * (see docs/PHASE5_STAGE4_REPORT.md runbook).
 *
 * Modes:
 *   (default) sustained+mixed interleaved rounds
 *   --cold    first-ping-to-fresh-instance trials (DO-cold; isolate
 *             cold requires a fresh deploy between trials — manual)
 * Args:
 *   --still-url <base> --js-url <base>   (both required)
 *   --actor-route <actor>/<instance>    (default home/kitchen)
 *   --duration=60 (sustained seconds per round) --rounds=6
 *   --concurrency=20 --out=file.json --max-per-arm-round=1200
 *       (per-round instance volume guard: keeps rounds under the
 *       program requests/day cap so measurements stay on the
 *       accept path; canonical Home cap is 1500/day/instance)
 *   --alert-wait-ms=20000 (alarm-cycle wait cap per arm per round)
 */
import { writeFileSync } from "node:fs";
import { coldInstanceName, consumed, loadLedger, recordRequest, roundDecision, roundInstanceName, saveLedger, validatePhaseId } from "./prod-bench-ledger.mjs";

const args = process.argv.slice(2);
const val = (name, def) => {
  const eq = args.find((a) => a.startsWith(name + "="));
  if (eq) return eq.slice(name.length + 1);
  const sp = args.indexOf(name);
  return sp >= 0 && args[sp + 1] && !args[sp + 1].startsWith("--") ? args[sp + 1] : def;
};
const has = (f) => args.includes(f);

const stillUrl = val("--still-url", "");
const jsUrl = val("--js-url", "");
if (!stillUrl || !jsUrl) {
  console.error("usage: prod-bench --still-url <base> --js-url <base> [--prod] [--cold] [options]");
  process.exit(2);
}
const isLocal = (u) => { try { return ["127.0.0.1", "localhost", "::1"].includes(new URL(u).hostname); } catch { return false; } };
const prod = has("--prod");
if ((!isLocal(stillUrl) || !isLocal(jsUrl)) && !prod) {
  console.error("REFUSING non-localhost URLs without --prod (deployment requires explicit owner approval; see PHASE5_STAGE4_REPORT runbook)");
  process.exit(2);
}
if (prod && (isLocal(stillUrl) || isLocal(jsUrl))) {
  console.error("REFUSING --prod with localhost URLs (label integrity: rehearsal results are LOCAL-WORKERD, not PROD)");
  process.exit(2);
}
const RIG = prod ? "PROD" : "LOCAL-WORKERD";
const route = val("--actor-route", "home/kitchen");
const ROUNDS = Number(val("--rounds", "6"));
const DURATION = Number(val("--duration", "60"));
const CONC = Number(val("--concurrency", "20"));
const ALERT_WAIT = Number(val("--alert-wait-ms", "20000"));
const COLD = has("--cold");

function pct(sorted, p) {
  const n = sorted.length;
  return sorted[Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1))];
}
function summarize(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return { n: s.length, p50: pct(s, 0.5), p95: pct(s, 0.95), p99: pct(s, 0.99), min: s[0], max: s[s.length - 1] };
}
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function paired(aVals, bVals) {
  const diffs = aVals.map((v, i) => v - bVals[i]);
  const signs = { aFaster: diffs.filter((d) => d < 0).length, bFaster: diffs.filter((d) => d > 0).length, ties: diffs.filter((d) => d === 0).length };
  const rand = mulberry32(1234);
  const boots = [];
  for (let r = 0; r < 2000; r++) {
    const sample = Array.from({ length: diffs.length }, () => diffs[Math.floor(rand() * diffs.length)]).sort((x, y) => x - y);
    boots.push(pct(sample, 0.5));
  }
  boots.sort((x, y) => x - y);
  return { diffs, medianDelta: pct([...diffs].sort((x, y) => x - y), 0.5), bootstrap95CI: [pct(boots, 0.025), pct(boots, 0.975)], signs };
}

const arms = { still: stillUrl.replace(/\/$/, ""), js: jsUrl.replace(/\/$/, "") };
function safeJsonList(text) {
  try { const j = JSON.parse(text); return Array.isArray(j.notifications) ? j.notifications : []; }
  catch { return null; }
}

async function timed(url, init) {
  const t0 = performance.now();
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
    const text = await res.text();
    return { ms: performance.now() - t0, status: res.status, text };
  } catch (e) {
    return { ms: performance.now() - t0, status: 0, text: String(e?.message ?? e) };
  }
}

// Preflight: health + one ping per arm (discarded, counted in output).
const preflight = {};
for (const [name, base] of Object.entries(arms)) {
  const h = await timed(`${base}/`);
  const p = await timed(`${base}/${route}/event/ping`, { method: "POST" });
  preflight[name] = { rootStatus: h.status, pingStatus: p.status };
  if (p.status !== 200) {
    console.error(`PREFLIGHT FAIL ${name}: ping status ${p.status} — aborting (see runbook abort criteria)`);
    process.exit(1);
  }
}
console.error(`preflight OK (${RIG})`);

// Lifetime accounting (Phase 5 Stage 6): every ping issued to a
// per-round instance is recorded in a persistent ledger keyed by
// phase-namespaced instance identity, so budget consumption from
// EARLIER invocations/phases on the same instances counts. A round
// is refused before it starts if alreadyConsumed + plannedMax would
// cross the instance budget cap. --phase-id is required: instance
// names embed it, so a new campaign can never silently reuse a
// consumed instance identity.
const PHASE_ID = val("--phase-id", "");
try { validatePhaseId(PHASE_ID); } catch (e) { console.error(e.message); process.exit(2); }
const LEDGER_PATH = val("--ledger-file", "results/prod-bench-ledger.json");
const BUDGET_CAP = Number(val("--instance-budget-cap", "1500"));
const MAX_PER_ARM_PER_ROUND = Number(val("--max-per-arm-round", "1200"));
let ledger;
try { ledger = loadLedger(LEDGER_PATH, PHASE_ID); } catch (e) { console.error(e.message); process.exit(2); }
const saveLedgerNow = () => saveLedger(LEDGER_PATH, ledger);
const baseInstance = route.split("/")[1];
const ledgerKey = (arm, instName) => `${arm}:${instName}`;

const out = {
  rig: RIG,
  env: { date: new Date().toISOString(), stillHost: new URL(stillUrl).host, jsHost: new URL(jsUrl).host, route, phaseId: PHASE_ID, ledgerFile: LEDGER_PATH, budgetCap: BUDGET_CAP },
  preflight, rounds: [],
};

if (COLD) {
  // DO-cold: first ping to a fresh instance per trial, alternating arms.
  const trials = [];
  const coldTrials = Number(val("--cold-trials", "7"));
  for (let i = 0; i < coldTrials; i++) {
    for (const name of i % 2 === 0 ? ["still", "js"] : ["js", "still"]) {
      const actor = route.split("/")[0];
      const instName = coldInstanceName(baseInstance, PHASE_ID, i);
      const key = ledgerKey(name, instName);
      const dec = roundDecision(ledger, key, 1, BUDGET_CAP);
      if (!dec.ok) {
        trials.push({ trial: i, arm: name, refused: true, decision: dec });
        continue;
      }
      recordRequest(ledger, key);
      const r = await timed(`${arms[name]}/${actor}/${instName}/event/ping`, { method: "POST" });
      trials.push({ trial: i, arm: name, instance: instName, ms: +r.ms.toFixed(3), status: r.status });
    }
  }
  saveLedgerNow();
  out.cold = {
    note: "DO-cold (fresh instance); isolate-cold requires fresh deploy between trials (manual step)",
    still: summarize(trials.filter((t) => t.arm === "still").map((t) => t.ms)),
    js: summarize(trials.filter((t) => t.arm === "js").map((t) => t.ms)),
    paired: paired(trials.filter((t) => t.arm === "still").map((t) => t.ms), trials.filter((t) => t.arm === "js").map((t) => t.ms)),
    raw: trials,
  };
} else {
  for (let round = 0; round < ROUNDS; round++) {
    const order = round % 2 === 0 ? ["still", "js"] : ["js", "still"];
    // Fresh instance per round: budget counters (e.g. 1500/day) and
    // journal start clean on both arms; without this the sustained
    // phase measures the 429 rejection path after the cap binds.
    const instName = roundInstanceName(baseInstance, PHASE_ID, round);
    const routeR = `${route.split("/")[0]}/${instName}`;
    const decisions = {
      still: roundDecision(ledger, ledgerKey("still", instName), MAX_PER_ARM_PER_ROUND, BUDGET_CAP),
      js: roundDecision(ledger, ledgerKey("js", instName), MAX_PER_ARM_PER_ROUND, BUDGET_CAP),
    };
    if (!decisions.still.ok || !decisions.js.ok) {
      out.rounds.push({ round, refused: true, decisions });
      saveLedgerNow();
      const done = out.rounds.filter((r) => r.still);
      if (done.length) {
        out.summary = {
          stillP50: summarize(done.map((r) => r.still.p50)),
          jsP50: summarize(done.map((r) => r.js.p50)),
          pairedRoundP50: paired(done.map((r) => r.still.p50), done.map((r) => r.js.p50)),
          stillReqPerSec: summarize(done.map((r) => r.still.reqPerSec)),
          jsReqPerSec: summarize(done.map((r) => r.js.reqPerSec)),
        };
      }
      const outPath0 = val("--out", "");
      if (outPath0) writeFileSync(outPath0, JSON.stringify(out, null, 2) + "\n");
      console.error(`ROUND REFUSED round ${round}: lifetime budget would cross cap ${BUDGET_CAP} (plannedMax ${MAX_PER_ARM_PER_ROUND}/arm): ${JSON.stringify(decisions)} — aborting campaign (no retry; choose a new --phase-id)`);
      process.exit(1);
    }
    const samples = { still: [], js: [] };
    const errors = { still: 0, js: 0 };
    const deadline = Date.now() + DURATION * 1000;
    let counter = 0;
    // Volume guard: per-round cap AND lifetime ledger ceiling. Every
    // issued ping is recorded BEFORE the request (conservative: failed
    // requests count too, so partial failures cannot reset accounting).
    let budgetAbort = false;
    const workers = Array.from({ length: CONC }, async () => {
      while (Date.now() < deadline && !budgetAbort) {
        const arm = counter++ % 2 === 0 ? order[0] : order[1];
        const key = ledgerKey(arm, instName);
        if (samples[arm].length >= MAX_PER_ARM_PER_ROUND || consumed(ledger, key) >= BUDGET_CAP) {
          if (consumed(ledger, key) >= BUDGET_CAP) budgetAbort = true;
          await new Promise((r) => setTimeout(r, 200));
          continue;
        }
        recordRequest(ledger, key);
        const r = await timed(`${arms[arm]}/${routeR}/event/ping`, { method: "POST" });
        samples[arm].push(+r.ms.toFixed(3));
        if (r.status !== 200) errors[arm]++;
      }
    });
    await Promise.all(workers);
    saveLedgerNow();
    if (budgetAbort) {
      out.rounds.push({ round, refused: true, budgetAbort: true, decisions });
      const outPath1 = val("--out", "");
      if (outPath1) writeFileSync(outPath1, JSON.stringify(out, null, 2) + "\n");
      console.error(`BUDGET ABORT round ${round}: lifetime cap ${BUDGET_CAP} reached mid-round — aborting campaign (no retry)`);
      process.exit(1);
    }
    // Mixed read cycle (10 iterations/arm sequential, alternating).
    const mixed = { still: [], js: [] };
    for (let i = 0; i < 10; i++) {
      for (const arm of order) {
        const t0 = performance.now();
        await timed(`${arms[arm]}/${routeR}/notifications?limit=10`);
        await timed(`${arms[arm]}/${routeR}/state`);
        mixed[arm].push(performance.now() - t0);
      }
    }
    // Alarm cycle: wait for journal to grow by >=1 on each arm (paired order).
    const alarmWait = {};
    for (const arm of order) {
      const beforeRes = await timed(`${arms[arm]}/${routeR}/notifications?limit=1`);
      const before = safeJsonList(beforeRes.text)?.length ?? 0;
      const t0 = performance.now();
      let grew = false;
      while (performance.now() - t0 < ALERT_WAIT) {
        const jRes = await timed(`${arms[arm]}/${routeR}/notifications?limit=1000`);
        const j = safeJsonList(jRes.text);
        if (j === null) { alarmWait[arm] = { ms: +(performance.now() - t0).toFixed(1), grew: false, before, parseErrorStatus: jRes.status }; break; }
        if (j.length > before) { grew = true; break; }
        await new Promise((r) => setTimeout(r, 250));
      }
      alarmWait[arm] = { ms: +(performance.now() - t0).toFixed(1), grew, before };
    }
    const rec = {
      round, order, decisions,
      ledgerConsumed: { still: consumed(ledger, ledgerKey("still", instName)), js: consumed(ledger, ledgerKey("js", instName)) },
      still: { ...summarize(samples.still), errors: errors.still, reqPerSec: +(samples.still.length / DURATION).toFixed(1) },
      js: { ...summarize(samples.js), errors: errors.js, reqPerSec: +(samples.js.length / DURATION).toFixed(1) },
      mixedReadMs: { still: summarize(mixed.still), js: summarize(mixed.js) },
      alarmWait,
      rawSamples: samples,
    };
    out.rounds.push(rec);
    console.error(`round ${round}: still p50=${rec.still.p50}ms/${rec.still.reqPerSec}rps js p50=${rec.js.p50}ms/${rec.js.reqPerSec}rps errors ${errors.still}/${errors.js}`);
  }
  out.summary = {
    stillP50: summarize(out.rounds.map((r) => r.still.p50)),
    jsP50: summarize(out.rounds.map((r) => r.js.p50)),
    pairedRoundP50: paired(out.rounds.map((r) => r.still.p50), out.rounds.map((r) => r.js.p50)),
    stillReqPerSec: summarize(out.rounds.map((r) => r.still.reqPerSec)),
    jsReqPerSec: summarize(out.rounds.map((r) => r.js.reqPerSec)),
  };
}

const outPath = val("--out", "");
if (outPath) writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify(out.summary ?? out.cold, null, 2));
