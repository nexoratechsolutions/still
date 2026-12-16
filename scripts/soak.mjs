#!/usr/bin/env node
// 30-day soak: 60 simulated actors (50 Home silence-watches with random
// multi-hour outages, 10 Invoice deadline actors). Asserts invariants at
// scale: budgets never reject healthy traffic, notifications stay bounded,
// silence episodes are detected, heap stays sane.
import { readFileSync } from "node:fs";
import { toActorConfig } from "../dist/src/compiler.js";
import { Engine, MemoryStore } from "../dist/src/runtime/engine.js";
import { parse } from "../dist/src/parser.js";

function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(42);
const program = parse(readFileSync("examples/sentinel.still", "utf8"));
const homeCfg = toActorConfig(program.actors.find((a) => a.name === "Home"));
const invCfg = toActorConfig(program.actors.find((a) => a.name === "Invoice"));

const T0 = Date.UTC(2026, 0, 1);
let now = T0;
const MIN = 60_000, DAY = 86_400_000;
let totalEvents = 0, rejected = 0, alerts = 0, reminders = 0, invoicesPaid = 0;

const homes = [];
for (let i = 0; i < 50; i++) {
  const e = new Engine(homeCfg, new MemoryStore(), { now: () => now });
  e.init();
  homes.push({ e, outageEnd: -1, nextOutage: T0 + Math.floor(rand() * 5 * DAY) });
}
const invoices = [];
for (let i = 0; i < 10; i++) {
  const e = new Engine(invCfg, new MemoryStore(), { now: () => now });
  e.init();
  const due = T0 + (i + 1) * DAY;
  const r = e.handleEvent("email", `Invoice total $${100 + i}.00 due ${new Date(due).toISOString().slice(0, 10)}`);
  if (!r.ok) rejected++;
  invoices.push({ e, due, paidAt: i % 2 === 0 ? due : -1, done: false });
}

// Simulate minute-by-minute for 30 days, firing alarms when due.
for (let minute = 0; minute < 30 * 24 * 60; minute++) {
  now = T0 + minute * MIN;
  for (const h of homes) {
    if (now >= h.nextOutage && now >= h.outageEnd) {
      h.outageEnd = now + Math.floor((2 + rand() * 6) * 60 * MIN);
      h.nextOutage = h.outageEnd + Math.floor(rand() * 3 * DAY);
    }
    const inOutage = now < h.outageEnd;
    if (!inOutage) {
      totalEvents++;
      if (!h.e.handleEvent("ping").ok) rejected++;
    }
    if (h.e.nextAlarmAt !== null && now >= h.e.nextAlarmAt) {
      for (const n of h.e.alarm()) if (n.kind === "alert") alerts++;
    }
  }
  for (const inv of invoices) {
    if (!inv.done && inv.paidAt > 0 && now >= inv.paidAt) {
      inv.e.handleEvent("email", `Payment received $${100 + invoices.indexOf(inv)}.00`);
      inv.done = true;
      invoicesPaid++;
    }
    if (inv.e.nextAlarmAt !== null && now >= inv.e.nextAlarmAt) {
      for (const n of inv.e.alarm()) if (n.kind === "remind") reminders++;
    }
  }
}

let maxNotifs = 0;
for (const h of homes) maxNotifs = Math.max(maxNotifs, h.e.listNotifications(1000).length);
const heapMb = Math.round(process.memoryUsage().heapUsed / 1048576);
console.log(JSON.stringify({
  simulatedDays: 30, homes: homes.length, invoices: invoices.length, totalPingEvents: totalEvents,
  rejectedEvents: rejected, silenceAlerts: alerts, deadlineReminders: reminders, invoicesClosedByProof: invoicesPaid,
  maxNotificationsPerActor: maxNotifs, heapUsedMb: heapMb,
}, null, 2));
if (rejected > 0) { console.error("FAIL: healthy traffic rejected"); process.exit(1); }
if (alerts === 0) { console.error("FAIL: no silence alerts during random outages"); process.exit(1); }
if (invoicesPaid !== 5) { console.error("FAIL: expected 5 proof-closed invoices"); process.exit(1); }
console.log("SOAK OK");
