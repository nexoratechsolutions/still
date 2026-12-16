#!/usr/bin/env node
/**
 * Full-backend vs hand-written JS twin benchmark (LOCAL-NODE).
 *
 * The Phase 4 E0 paired protocol compares the per-shape specialized backend
 * against bench-equivalent-home. This script applies the same idea to the
 * generic full backend (Engine + BlobKvStore + do-base adapter): identical
 * sentinel-Home program, identical fake clock schedule (+1ms per ping with a
 * UTC-day jump every 1400 pings so the 1500/day request cap never binds),
 * identical counting KV (structuredClone on get/put + JSON byte counting).
 *
 * A differential correctness gate runs first: both arms receive the same
 * event trace and must agree on state and the notification journal before
 * any timing is reported.
 *
 * Usage: node scripts/bench-full-vs-twin.mjs [--ops 20000] [--reps 5]
 * Output: JSON to stdout (progress to stderr).
 */
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { compile } from "../dist/src/compiler.js";
import { parse } from "../dist/src/parser.js";

const args = process.argv.slice(2);
const argVal = (name, def) => {
  const eq = args.find((a) => a.startsWith(name + "="));
  if (eq) return eq.slice(name.length + 1);
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : def;
};
const OPS = Number(argVal("--ops", "20000"));
const REPS = Number(argVal("--reps", "5"));
const WARM = 2000;

const SRC = `
actor Home {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else suspect after 3m alert after 10m escalate [owner, neighbour];
}`;

class CountingKv {
  constructor() {
    this.map = new Map();
    this.reset();
  }
  reset() {
    this.puts = 0;
    this.gets = 0;
    this.deletes = 0;
    this.putBytes = 0;
  }
  get(k) {
    this.gets++;
    const v = this.map.get(k);
    return v === undefined ? undefined : structuredClone(v);
  }
  put(k, v) {
    this.puts++;
    this.putBytes += JSON.stringify(v)?.length ?? 0;
    this.map.set(k, structuredClone(v));
  }
  delete(k) {
    this.deletes++;
    this.map.delete(k);
  }
  list(o) {
    return new Map(
      [...this.map.entries()]
        .filter(([k]) => k.startsWith(o.prefix))
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => [k, structuredClone(v)]),
    );
  }
}

async function loadClasses() {
  const compiled = compile(parse(SRC), {});
  const dir = mkdtempSync(join(tmpdir(), "still-full-vs-twin-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "runtime"), { recursive: true });
  const stub = join(dir, "stub.mjs");
  writeFileSync(stub, "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n");
  const stubUrl = JSON.stringify(new URL(`file://${stub}`).href);
  const runtimeSrc = join(process.cwd(), "dist/src/runtime");
  for (const f of readdirSync(runtimeSrc)) {
    if (!f.endsWith(".js")) continue;
    const code = readFileSync(join(runtimeSrc, f), "utf8").replace(/from\s+"cloudflare:workers"/g, `from ${stubUrl}`);
    writeFileSync(join(dir, "runtime", f), code);
  }
  let actors = ts.transpileModule(compiled.actorsTs, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  actors = actors.replace(/from\s+"\.\.\/runtime\/([^"]+)"/g, (_, p) => `from ${JSON.stringify(new URL(`file://${join(dir, "runtime", p)}`).href)}`);
  writeFileSync(join(dir, "src/actors.mjs"), actors);
  const twinSrc = readFileSync(join(process.cwd(), "bench-equivalent-home/index.js"), "utf8").replace(/from\s+"cloudflare:workers"/, `from ${stubUrl}`);
  writeFileSync(join(dir, "src/twin.mjs"), twinSrc);
  const Full = (await import(new URL(`file://${join(dir, "src/actors.mjs")}`).href)).Home;
  const Twin = (await import(new URL(`file://${join(dir, "src/twin.mjs")}`).href)).Home;
  return { Full, Twin, dir };
}

function makeArm(Cls, clockRef) {
  class Sub extends Cls {
    _now() {
      return clockRef.v;
    }
  }
  const kv = new CountingKv();
  const alarm = { at: null };
  const ctx = {
    id: { name: "kitchen" },
    storage: {
      kv,
      setAlarm: async (t) => {
        alarm.at = t;
      },
      getAlarm: async () => alarm.at,
      deleteAlarm: async () => {
        alarm.at = null;
      },
    },
  };
  const inst = new Sub(ctx, {});
  return { inst, kv, alarm };
}

function schedule(total) {
  const out = new Array(total);
  let t = 1700000000000;
  let sinceMidnight = 0;
  for (let i = 0; i < total; i++) {
    out[i] = t;
    t += 1;
    sinceMidnight++;
    if (sinceMidnight >= 1400) {
      t = (Math.floor(t / 86400000) + 1) * 86400000 + 1000;
      sinceMidnight = 0;
    }
  }
  return out;
}

function pct(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

async function main() {
  const { Full, Twin, dir } = await loadClasses();
  try {
    // Differential gate: identical trace, identical observable state/journal.
    {
      const clock = { v: 1700000000000 };
      const full = makeArm(Full, clock);
      const twin = makeArm(Twin, clock);
      Date.now = () => clock.v;
      for (let step = 0; step < 120; step++) {
        clock.v += step % 7 === 0 ? 250000 : 1500;
        const rF = await full.inst.handleStillEvent("ping", "");
        const rT = await twin.inst.handleStillEvent("ping", "");
        if (rF.ok !== rT.ok) throw new Error(`differential gate: ok mismatch at step ${step}`);
      }
      const stF = await (await full.inst.fetch(new Request("https://x/state"))).json();
      const stT = await (await twin.inst.fetch(new Request("https://x/state"))).json();
      if (JSON.stringify(stF.state) !== JSON.stringify(stT.state)) {
        throw new Error(`differential gate: state mismatch ${JSON.stringify(stF.state)} vs ${JSON.stringify(stT.state)}`);
      }
      const nF = await (await full.inst.fetch(new Request("https://x/notifications?limit=1000"))).json();
      const nT = await (await twin.inst.fetch(new Request("https://x/notifications?limit=1000"))).json();
      if (JSON.stringify(nF.notifications) !== JSON.stringify(nT.notifications)) {
        throw new Error("differential gate: notification journal mismatch");
      }
      process.stderr.write("differential gate PASS\n");
    }

    const total = WARM + OPS * REPS;
    const sched = schedule(total);
    const arms = [
      ["full", Full],
      ["twin", Twin],
    ].map(([label, Cls]) => {
      const clock = { v: sched[0] };
      return { label, clock, ...makeArm(Cls, clock), idx: 0 };
    });
    for (const arm of arms) {
      Date.now = () => arm.clock.v;
      for (let i = 0; i < WARM; i++) {
        arm.clock.v = sched[arm.idx++];
        await arm.inst.handleStillEvent("ping", "");
      }
      arm.kv.reset();
    }
    const samples = { full: [], twin: [] };
    const bytes = { full: 0, twin: 0 };
    const puts = { full: 0, twin: 0 };
    for (let round = 0; round < REPS; round++) {
      const order = round % 2 ? ["twin", "full"] : ["full", "twin"];
      for (const label of order) {
        const arm = arms.find((a) => a.label === label);
        Date.now = () => arm.clock.v;
        const t0 = performance.now();
        for (let i = 0; i < OPS; i++) {
          arm.clock.v = sched[arm.idx++ % total];
          await arm.inst.handleStillEvent("ping", "");
        }
        const ms = performance.now() - t0;
        samples[label].push(+(((ms * 1000) / OPS).toFixed(3)));
      }
      for (const arm of arms) {
        bytes[arm.label] += arm.kv.putBytes / Math.max(1, arm.kv.puts);
        puts[arm.label] += arm.kv.puts;
        arm.kv.reset();
      }
    }
    const out = {
      env: { rig: "LOCAL-NODE", node: process.version, platform: process.platform, arch: process.arch, date: new Date().toISOString() },
      mode: "full-vs-twin",
      ops: OPS,
      reps: REPS,
      warmupDiscardedPerArm: WARM,
      schedule: "+1ms/ping with UTC-day jump every 1400 pings (identical both arms); budgets non-binding by construction",
      arms: {},
      paired: null,
    };
    for (const [key, label] of [
      ["full", "full-backend"],
      ["twin", "twin-js"],
    ]) {
      const s = [...samples[key]].sort((a, b) => a - b);
      out.arms[label] = {
        usPerOp: {
          samples: samples[key],
          median: pct(s, 0.5),
          mean: +(samples[key].reduce((a, b) => a + b, 0) / samples[key].length).toFixed(3),
          min: s[0],
          max: s[s.length - 1],
        },
        putsPerOp: +(puts[key] / Math.max(1, OPS * REPS)).toFixed(3),
        avgPutBytes: +(bytes[key] / REPS).toFixed(1),
      };
    }
    const diffs = samples.full.map((v, i) => +(v - samples.twin[i]).toFixed(3));
    out.paired = {
      diffs,
      medianDeltaUs: pct([...diffs].sort((a, b) => a - b), 0.5),
      signs: {
        fullFaster: diffs.filter((d) => d < 0).length,
        twinFaster: diffs.filter((d) => d > 0).length,
        ties: diffs.filter((d) => d === 0).length,
      },
    };
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
