#!/usr/bin/env node
/**
 * Phase 5 Stage 3 mixed-workload validation [LOCAL-WORKERD]:
 * per-shape vs generalized-spec backends for the same two-actor
 * short-interval program (A alert 2s [owner], B alert 3s [team]).
 * ABBA rounds: concurrent ping bursts (50 parallel fetches, mixed
 * actors) + sequential ping latency + alarm-cycle notification
 * checks (isolation: targets/seqs per actor). Differential gate is
 * the caller's responsibility (run tests/equivalent-twin + specialize
 * first; see PHASE5_STAGE3_REPORT).
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SRC = `
actor A {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1s else alert after 2s escalate [owner];
}
actor B {
  budget cpu 8ms, writes 100000/day, requests 900/day;
  state seenAt: Time = 0;
  on ping -> state.seenAt = now();
  expect ping every 1s else alert after 3s escalate [team];
}`;

function pct(sorted, p) {
  const n = sorted.length;
  return sorted[Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1))];
}
function summarize(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return { n: s.length, p50: pct(s, 0.5), p95: pct(s, 0.95), p99: pct(s, 0.99), min: s[0], max: s[s.length - 1] };
}

function buildApp(extra, label) {
  const tmp = mkdtempSync(join(tmpdir(), `p5mixed-${label}-`));
  const srcPath = join(tmp, "app.still");
  writeFileSync(srcPath, SRC);
  const outDir = join(tmp, "app");
  execFileSync("node", ["dist/src/cli.js", "build", srcPath, "-o", outDir, ...extra], {
    cwd: process.cwd(), encoding: "utf8",
  });
  return { tmp, outDir };
}

function bootWorkerd(appDir, port) {
  const child = spawn("npx", ["wrangler", "dev", "--local", "--port", String(port), "--ip", "127.0.0.1"],
    { cwd: appDir, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let buf = "";
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`workerd ${port} not ready: ${buf.slice(-600)}`)), 120000);
    const on = (d) => { buf += d.toString(); if (buf.includes("Ready on")) { clearTimeout(timer); resolve(); } };
    child.stdout.on("data", on);
    child.stderr.on("data", on);
  });
  return {
    ready,
    async stop() {
      try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
      await new Promise((r) => setTimeout(r, 1200));
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
    },
  };
}

async function timedFetch(url, init) {
  const t0 = performance.now();
  const res = await fetch(url, init);
  const text = await res.text();
  return { ms: performance.now() - t0, status: res.status, text };
}

const shapeApp = buildApp(["--specialize", "--specialize-shape"], "shape");
const specApp = buildApp(["--specialize"], "spec");
const ports = { shape: 8991, spec: 8992 };
// Stagger spawns: two wrangler processes racing for aux sockets can
// collide ("Address already in use (socket direct:1:default)").
const workers = {};
workers.shape = bootWorkerd(shapeApp.outDir, ports.shape);

try {
  await workers.shape.ready;
  workers.spec = bootWorkerd(specApp.outDir, ports.spec);
  await workers.spec.ready;
  const url = (arm, path) => `http://127.0.0.1:${ports[arm]}/${path}`;
  for (const arm of ["shape", "spec"]) {
    await fetch(url(arm, "")).catch(() => {});
    for (const a of ["a", "b"]) await timedFetch(url(arm, `${a}/warm/event/ping`), { method: "POST" });
  }
  const rounds = [];
  const ROUNDS = 4;
  for (let round = 0; round < ROUNDS; round++) {
    const order = round % 2 === 0 ? ["shape", "spec"] : ["spec", "shape"];
    for (const arm of order) {
      // Burst: 50 concurrent pings alternating actors.
      const burstStart = performance.now();
      const jobs = [];
      for (let i = 0; i < 50; i++) {
        const actor = i % 2 === 0 ? "a" : "b";
        jobs.push(timedFetch(url(arm, `${actor}/burst${round}/event/ping`), { method: "POST" }));
      }
      const results = await Promise.all(jobs);
      const burstWallMs = performance.now() - burstStart;
      const burstMs = results.map((r) => r.ms);
      const statuses = [...new Set(results.map((r) => r.status))];
      // Sequential latency sample.
      const seqMs = [];
      for (let i = 0; i < 10; i++) {
        const s = await timedFetch(url(arm, `a/seq${round}/event/ping`), { method: "POST" });
        seqMs.push(s.ms);
      }
      rounds.push({
        round, arm, burstWallMs: +burstWallMs.toFixed(1),
        burstReqPerSec: +(50000 / burstWallMs).toFixed(1),
        burstPerRequest: summarize(burstMs),
        seqPing: summarize(seqMs),
        burstStatuses: statuses,
      });
      console.error(`round ${round} ${arm}: burst ${burstWallMs.toFixed(0)}ms (${(50000 / burstWallMs).toFixed(0)} req/s) seqP50=${summarize(seqMs).p50.toFixed(2)}ms`);
    }
    // Alarm cycle: let both actors go silent >3s, then read journals.
    await new Promise((r) => setTimeout(r, 3600));
    for (const arm of ["shape", "spec"]) {
      for (const actor of ["a", "b"]) {
        const res = await timedFetch(url(arm, `${actor}/burst${round}/notifications?limit=1000`), {});
        const list = JSON.parse(res.text).notifications;
        const expectedTarget = actor === "a" ? "owner" : "team";
        const isolated = list.every((n) => (n.targets ?? []).every((t) => t === expectedTarget));
        const seqs = list.map((n) => n.seq);
        const contiguous = seqs.every((s, i) => i === 0 || s === seqs[i - 1] + 1);
        rounds.push({ round, arm, actor, journalLen: list.length, isolated, contiguous, headSeq: seqs[0] ?? null, tailSeq: seqs[seqs.length - 1] ?? null });
      }
    }
  }
  const byArm = {};
  for (const arm of ["shape", "spec"]) {
    const burstRounds = rounds.filter((r) => r.arm === arm && r.burstWallMs !== undefined);
    byArm[arm] = {
      burstWallMs: summarize(burstRounds.map((r) => r.burstWallMs)),
      burstReqPerSec: summarize(burstRounds.map((r) => r.burstReqPerSec)),
      seqPingP50: summarize(burstRounds.map((r) => r.seqPing.p50)),
      journalChecks: rounds.filter((r) => r.arm === arm && r.journalLen !== undefined),
    };
  }
  console.log(JSON.stringify({
    rig: "[LOCAL-WORKERD] shape vs spec, same .still program (A alert 2s [owner], B alert 3s [team]); ABBA rounds; burst=50 concurrent pings alternating actors; alarm wait 3.6s/round",
    env: { node: process.version, date: new Date().toISOString() },
    rounds, byArm,
  }, null, 2));
} finally {
  await workers.shape.stop();
  if (workers.spec) await workers.spec.stop();
  rmSync(shapeApp.tmp, { recursive: true, force: true });
  rmSync(specApp.tmp, { recursive: true, force: true });
}
