#!/usr/bin/env node
/**
 * Cold-start attribution (Phase 6, LOCAL-WORKERD rig).
 *
 * Arms, all with equivalent Home semantics (see bench-equivalent-home):
 *   still-full   generated default backend from the Home program below
 *   still-shape  same program with --specialize --specialize-shape
 *   twin-js      bench-equivalent-home as checked in (entry index.js)
 *   twin-ts      identical twin code with entry renamed to index.ts
 *                (isolates the TypeScript-entry transpile confound)
 *
 * Per trial a fresh `wrangler dev` process is booted. Timings separate:
 *   bootReadyMs  process spawn -> "Ready on" in the wrangler log
 *   rootMs       GET /__health (worker isolate init + eval)
 *   firstPingMs  POST /home/kitchen/event/ping (DO spawn + ctor + event)
 *   stateMs      GET /home/kitchen/state (carries cold trace for Still arms)
 *   warmPingMs   second POST ping (warm isolate)
 * Build times for the Still arms and dry-run upload sizes are measured
 * separately and never conflated with runtime startup.
 *
 * Order alternates per round (forward / reversed). Every sample is kept
 * in results/p6-cold/raw.jsonl. Usage: node scripts/bench-cold-attribution.mjs [rounds]
 */
import { spawn, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER = join(ROOT, "node_modules", ".bin", "wrangler");
const CLI = join(ROOT, "dist", "src", "cli.js");
const PORT = 8899;
const ROUNDS = Number(process.argv[2] ?? 8);
const WORK = "/tmp/still-cold-attribution";
const OUT = join(ROOT, process.env.OUT_DIR ?? "results/p6-cold");
const FRESH_STATE = process.env.FRESH_STATE === "1";

const HOME_PROGRAM = `actor Home {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else suspect after 3m alert after 10m escalate [owner, neighbour];
}
`;

const ARMS = ["still-full", "still-shape", "twin-js", "twin-ts"];

function buildArms() {
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  const src = join(WORK, "home.still");
  writeFileSync(src, HOME_PROGRAM);
  const buildMs = {};
  for (const [arm, flags] of [["still-full", []], ["still-shape", ["--specialize", "--specialize-shape"]]]) {
    const times = [];
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      execFileSync("node", [CLI, "build", src, "-o", join(WORK, `${arm}-t${i}`), ...flags], { stdio: "pipe" });
      times.push(performance.now() - t0);
    }
    buildMs[arm] = times;
    execFileSync("node", [CLI, "build", src, "-o", join(WORK, arm), ...flags], { stdio: "pipe" });
  }
  // JS twin as checked in.
  cpSync(join(ROOT, "bench-equivalent-home"), join(WORK, "twin-js"), { recursive: true });
  // Identical twin code, TypeScript entry (confound isolation arm).
  const tsDir = join(WORK, "twin-ts");
  mkdirSync(tsDir, { recursive: true });
  cpSync(join(ROOT, "bench-equivalent-home", "index.js"), join(tsDir, "index.ts"));
  const cfg = JSON.parse(readFileSync(join(ROOT, "bench-equivalent-home", "wrangler.jsonc"), "utf8"));
  cfg.main = "index.ts";
  cfg.name = "bench-equivalent-home-ts";
  writeFileSync(join(tsDir, "wrangler.jsonc"), JSON.stringify(cfg, null, 2));
  // Symlink node_modules so wrangler/types resolve like the in-repo apps.
  for (const arm of ARMS) {
    const link = join(WORK, arm, "node_modules");
    if (!existsSync(link)) execFileSync("ln", ["-s", join(ROOT, "node_modules"), link]);
  }
  return buildMs;
}

function dryRunSize(arm) {
  const out = execFileSync(WRANGLER, ["deploy", "--dry-run"], { cwd: join(WORK, arm), encoding: "utf8", timeout: 180000 });
  const m = out.match(/Total Upload:\s*([\d.]+) KiB \/ gzip:\s*([\d.]+) KiB/);
  return m ? { uploadKiB: Number(m[1]), gzipKiB: Number(m[2]) } : null;
}

async function timedFetch(url, init) {
  const t0 = performance.now();
  try {
    const res = await fetch(url, { ...init, headers: { connection: "close", ...(init?.headers ?? {}) } });
    const text = await res.text();
    return { ms: performance.now() - t0, status: res.status, body: text.slice(0, 400) };
  } catch (e) {
    return { ms: performance.now() - t0, status: 0, body: String(e?.cause?.code ?? e) };
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function oneTrial(arm, round) {
  const dir = join(WORK, arm);
  if (FRESH_STATE) rmSync(join(dir, ".wrangler"), { recursive: true, force: true });
  const child = spawn(WRANGLER, ["dev", "--local", "--port", String(PORT), "--ip", "127.0.0.1", "--var", "STILL_COLD_TRACE:1"],
    { cwd: dir, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  const tSpawn = performance.now();
  let readyMs = null;
  const onData = (d) => {
    log += d.toString();
    if (readyMs === null && /Ready on/.test(log)) readyMs = performance.now() - tSpawn;
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  const rec = { arm, round, bootReadyMs: null, rootMs: null, firstPingMs: null, firstPingStatus: null, stateMs: null, trace: null, warmPingMs: null };
  try {
    for (let i = 0; i < 120 && readyMs === null; i++) await sleep(250);
    rec.bootReadyMs = readyMs === null ? -1 : Math.round(readyMs * 10) / 10;
    const base = `http://127.0.0.1:${PORT}`;
    const root = await timedFetch(`${base}/__health`);
    rec.rootMs = Math.round(root.ms * 10) / 10;
    const ping = await timedFetch(`${base}/home/kitchen/event/ping`, { method: "POST" });
    rec.firstPingMs = Math.round(ping.ms * 10) / 10;
    rec.firstPingStatus = ping.status;
    const state = await timedFetch(`${base}/home/kitchen/state`);
    rec.stateMs = Math.round(state.ms * 10) / 10;
    try { rec.trace = JSON.parse(state.body)?.trace ?? null; } catch { rec.trace = null; }
    const warm = await timedFetch(`${base}/home/kitchen/event/ping`, { method: "POST" });
    rec.warmPingMs = Math.round(warm.ms * 10) / 10;
  } catch (e) {
    rec.error = String(e);
  } finally {
    try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
    await sleep(1500);
  }
  return rec;
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
}
const r1 = (x) => (x === null ? null : Math.round(x * 10) / 10);

async function main() {
  mkdirSync(OUT, { recursive: true });
  const buildMs = buildArms();
  const sizes = {};
  for (const arm of ARMS) {
    try { sizes[arm] = dryRunSize(arm); } catch (e) { sizes[arm] = { error: String(e).slice(0, 200) }; }
  }
  console.log("dry-run sizes:", JSON.stringify(sizes));
  console.log("still build ms (3 reps):", JSON.stringify(buildMs));
  const raw = [];
  for (let round = 1; round <= ROUNDS; round++) {
    const order = round % 2 === 1 ? ARMS : [...ARMS].reverse();
    for (const arm of order) {
      const rec = await oneTrial(arm, round);
      raw.push(rec);
      console.log(`round ${round} ${arm}: boot=${rec.bootReadyMs}ms root=${rec.rootMs}ms firstPing=${rec.firstPingMs}ms(${rec.firstPingStatus}) warm=${rec.warmPingMs}ms`);
    }
  }
  writeFileSync(join(OUT, "raw.jsonl"), raw.map((x) => JSON.stringify(x)).join("\n") + "\n");
  const summary = { rig: "[LOCAL-WORKERD]", rounds: ROUNDS, buildMs, sizes, arms: {} };
  for (const arm of ARMS) {
    const rows = raw.filter((x) => x.arm === arm);
    summary.arms[arm] = {
      n: rows.length,
      bootReadyMs: median(rows.map((x) => x.bootReadyMs).filter((x) => x > 0)),
      rootMs: median(rows.map((x) => x.rootMs)),
      firstPingMs: median(rows.map((x) => x.firstPingMs)),
      firstPingAll: rows.map((x) => x.firstPingMs),
      warmPingMs: median(rows.map((x) => x.warmPingMs)),
      trace: rows.map((x) => x.trace).filter(Boolean),
    };
  }
  const paired = (a, b, key = "firstPingMs") => {
    const ds = [];
    for (let round = 1; round <= ROUNDS; round++) {
      const ra = raw.find((x) => x.arm === a && x.round === round);
      const rb = raw.find((x) => x.arm === b && x.round === round);
      if (ra && rb) ds.push(Math.round((ra[key] - rb[key]) * 10) / 10);
    }
    return { medianDeltaMs: median(ds), deltas: ds, stillSlowerRounds: ds.filter((d) => d > 0).length, rounds: ds.length };
  };
  summary.pairedFirstPing = {
    fullVsTwinJs: paired("still-full", "twin-js"),
    shapeVsTwinJs: paired("still-shape", "twin-js"),
    twinTsVsTwinJs: paired("twin-ts", "twin-js"),
    fullVsShape: paired("still-full", "still-shape"),
  };
  summary.pairedRoot = {
    fullVsTwinJs: paired("still-full", "twin-js", "rootMs"),
    shapeVsTwinJs: paired("still-shape", "twin-js", "rootMs"),
    twinTsVsTwinJs: paired("twin-ts", "twin-js", "rootMs"),
  };
  writeFileSync(join(OUT, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

main();
