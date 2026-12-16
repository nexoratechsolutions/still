#!/usr/bin/env node
/**
 * Phase 5 canary-incident local reproduction: reused-state scenarios for
 * the per-shape Home class (Stage 5B artifact, byte-identical to the
 * failed Stage 5C deployment). Seeds FakeKv with Stage-5B-final-like
 * state (alerted, journal rows 1-4, alarmNext in the past) and drives
 * ctor/ping/alarm/fetch routes. Any throw is reported per scenario.
 * Local only — no production calls.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const appDir = process.argv[2] ?? "/tmp/s7-still";
const src = readFileSync(join(appDir, "src/actors.ts"), "utf8");
const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const dir = mkdtempSync(join(tmpdir(), "p5-incident-node-"));
writeFileSync(join(dir, "stub.mjs"), "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n");
const streamUrl = pathToFileURL(join(process.cwd(), "dist/src/runtime/stream.js")).href;
writeFileSync(join(dir, "actors.mjs"), js
  .replace(/from\s+"cloudflare:workers"/g, `from ${JSON.stringify(pathToFileURL(join(dir, "stub.mjs")).href)}`)
  .replace(/from\s+"[^"]*stream\.js"/g, `from ${JSON.stringify(streamUrl)}`));
const mod = await import(pathToFileURL(join(dir, "actors.mjs")).href);

class FakeKv {
  constructor() { this.map = new Map(); }
  get(k) { const v = this.map.get(k); return v === undefined ? undefined : structuredClone(v); }
  put(k, v) { this.map.set(k, structuredClone(v)); }
  delete(k) { this.map.delete(k); }
  list(opts) {
    const entries = [...this.map.entries()].filter(([k]) => k.startsWith(opts.prefix)).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => [k, structuredClone(v)]);
    return entries;
  }
}
function ctxFor(kv) {
  const st = { at: null };
  return { st, ctx: { id: { name: "kitchen" }, storage: { kv, setAlarm: async (t) => { st.at = t; }, getAlarm: async () => st.at, deleteAlarm: async () => { st.at = null; } } } };
}

const T0 = 1797173176637; // Stage 5B ping ts (from execution report)
function stage5bFinalState() {
  const entry = (seq, kind, ts) => ({
    ts, kind, expectation: "ping",
    message: kind === "alert" ? "silence: no 'ping' for 2000ms" : "still silent: no 'ping'",
    targets: ["owner"], alertCount: kind === "alert" ? 1 : Math.ceil(seq / 2), seq,
  });
  const kv = new FakeKv();
  kv.put("main", {
    v: 1, lastSeen: T0, notifSeq: 4,
    createdAt: T0, lastAt: T0, alerted: true, alertCount: 3, lastFiredAt: T0 + 6000,
    suspectFired: true, alarmNext: T0 + 8000, dayIdx: Math.floor(T0 / 86400000), req: 1, writes: 1,
  });
  kv.put("notif:00000001", entry(1, "alert", T0 + 2000));
  kv.put("notif:00000002", entry(2, "escalate", T0 + 2000));
  kv.put("notif:00000003", entry(3, "alert", T0 + 4000));
  kv.put("notif:00000004", entry(4, "alert", T0 + 6000));
  return kv;
}

const outcomes = [];
async function scenario(label, seedFn, now) {
  try {
    const kv = seedFn ? seedFn() : new FakeKv();
    const { ctx, st } = ctxFor(kv);
    class Sub extends mod.Home { _now() { return now; } }
    const inst = new Sub(ctx, {});
    await inst._syncAlarm?.();
    const pingRes = await inst.handleStillEvent("ping", "");
    await inst.alarm();
    const notifRes = await inst.fetch(new Request("https://x/notifications?limit=1000"));
    const list = (await notifRes.json()).notifications;
    const stateRes = await inst.fetch(new Request("https://x/state"));
    const state = await stateRes.json();
    outcomes.push({ scenario: label, ok: true, pingOk: pingRes.ok, notifStatus: notifRes.status, stateStatus: stateRes.status, journalLen: list.length, tailSeq: list[list.length - 1]?.seq ?? null, platformAlarm: st.at });
  } catch (e) {
    outcomes.push({ scenario: label, ok: false, error: String(e?.stack ?? e).split("\n").slice(0, 3).join(" | ") });
  }
}

await scenario("fresh-empty-storage", null, T0);
await scenario("stage5b-final-state, now=T0+8s (alarm just due)", stage5bFinalState, T0 + 8000);
await scenario("stage5b-final-state, now=T0+2h (alarm long overdue)", stage5bFinalState, T0 + 7200000);
await scenario("stage5b-final-state, now=T0+30d (day rollover + overdue)", stage5bFinalState, T0 + 30 * 86400000);

console.log(JSON.stringify({ appDir, outcomes }, null, 2));
const failed = outcomes.filter((o) => !o.ok);
console.log(failed.length === 0 ? "ALL SCENARIOS PASS" : `FAILURES: ${JSON.stringify(failed)}`);
process.exit(failed.length === 0 ? 0 : 1);
