#!/usr/bin/env node
// Phi-accrual soak: identical ping timeline (60s nominal, N(60,10s) jitter
// clamped [30,120]s, ~20 injected 15-minute outages over 30 simulated days)
// fed to three detectors: fixed 10m timeout, phi(1,3), phi(2,4).
// Metrics per arm: alert episodes not caused by an outage (false positives),
// mean detection delay after outage start, missed outages, suspect count.
import { toActorConfig } from "../dist/src/compiler.js";
import { Engine, MemoryStore } from "../dist/src/runtime/engine.js";
import { parse } from "../dist/src/parser.js";
import { phiAccrual, phiThresholds } from "../dist/src/runtime/phi.js";

function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261212);
let spare = null;
function normal() {
  if (spare !== null) { const v = spare; spare = null; return v; }
  let u = 0, v = 0;
  while (!u) u = rand();
  v = rand();
  const r = Math.sqrt(-2 * Math.log(u));
  spare = r * Math.sin(2 * Math.PI * v);
  return r * Math.cos(2 * Math.PI * v);
}
const T0 = Date.UTC(2026, 0, 1);
const DAY = 86_400_000;
const END = T0 + 30 * DAY;

// Build shared ping timeline + outage windows.
const pings = [T0];
const outages = [];
let t = T0;
let nextOutage = T0 + (0.5 + rand()) * DAY;
while (t < END) {
  const gap = Math.min(120, Math.max(30, 60 + normal() * 10)) * 1000;
  let nt = t + gap;
  if (nt >= nextOutage) {
    const oStart = nextOutage;
    const oEnd = oStart + 900_000;
    outages.push([oStart, oEnd]);
    nt = oEnd + gap;
    nextOutage = oEnd + (1 + rand()) * DAY;
  }
  t = nt;
  if (t >= END) break;
  pings.push(t);
}

const ARMS = {
  fixed10m: `actor H { state t: Time = 0; on ping -> state.t = now(); expect ping every 1m else alert after 10m escalate [owner]; }`,
  phi1_3: `actor H { state t: Time = 0; on ping -> state.t = now(); expect ping every 1m else suspect phi 1.0 alert phi 3.0 escalate [owner]; }`,
  phi2_4: `actor H { state t: Time = 0; on ping -> state.t = now(); expect ping every 1m else suspect phi 2.0 alert phi 4.0 escalate [owner]; }`,
};

function runArm(src) {
  const cfg = toActorConfig(parse(src).actors[0]);
  let now = T0;
  const engine = new Engine(cfg, new MemoryStore(), { now: () => now, phiImpl: { phiAccrual, phiThresholds } });
  engine.init();
  const alerts = []; // {t, episodeStart}
  const suspects = [];
  const record = (fired) => {
    for (const n of fired) {
      if (n.kind === "alert") alerts.push(now);
      if (n.kind === "suspect") suspects.push(now);
    }
  };
  for (const pt of pings) {
    let guard = 0;
    while (engine.nextAlarmAt !== null && engine.nextAlarmAt < pt && guard++ < 10000) {
      now = engine.nextAlarmAt;
      record(engine.alarm());
    }
    now = pt;
    engine.handleEvent("ping");
  }
  // Drain alarms only up to END (a +1day drain would refire alerts every
  // timeout and pollute the false-positive count with post-window refires).
  let guard = 0;
  while (engine.nextAlarmAt !== null && engine.nextAlarmAt < END && guard++ < 10000) {
    now = engine.nextAlarmAt;
    record(engine.alarm());
  }
  // Episodes: alerts grouped by gaps >20min without an alert between pings reset.
  // Simpler: first alert in each outage window = detection; alerts outside all
  // [start, end+10m] windows = false positives (counted individually).
  let falseAlerts = 0;
  const delays = [];
  const detected = new Set();
  for (const at of alerts) {
    const oi = outages.findIndex(([s, e]) => at >= s && at <= e + 600_000);
    if (oi === -1) falseAlerts++;
    else if (!detected.has(oi)) {
      detected.add(oi);
      delays.push((at - outages[oi][0]) / 1000);
    }
  }
  return {
    alertEvents: alerts.length,
    falseAlertEvents: falseAlerts,
    suspectEvents: suspects.length,
    outagesDetected: detected.size,
    outagesMissed: outages.length - detected.size,
    meanDetectionDelayS: delays.length ? Math.round(delays.reduce((a, b) => a + b, 0) / delays.length) : null,
  };
}

const results = { simulatedDays: 30, pings: pings.length, outages: outages.length, arms: {} };
for (const [name, src] of Object.entries(ARMS)) results.arms[name] = runArm(src);
console.log(JSON.stringify(results, null, 2));
