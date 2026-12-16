// Performance regression gate (Phase 3): deterministic bundle-size and
// in-process CPU assertions with tolerances from docs/PROTO-OPT-BENCH.md.
// Latency/cold are intentionally WARN-only here (cross-session drift
// documented: JS latency absolute moved +24% between sessions while the
// Still/JS ratio stayed stable) — the hard gate covers what builds
// deterministically: bundle bytes and engine µs/op.
//
// Baselines (post-Phase-3-optimizations incl. minify:true in generated config):
//   sentinel upload 48.79 KiB / gzip 14.95 KiB   (gate +5%; refreshed 2026-12-16 #3: JSON-text
//                                                  blob + fragment serializer + single-key budgets +
//                                                  sync fast path; was 45.07/13.96)
//   minimal  upload 40.23 KiB / gzip 12.18 KiB   (gate +5%; same refresh #3; was 36.79/11.25)
//   specialized minimal 6.46 KiB / gzip 2.63 KiB (gate +5%; no nodejs_compat -> no unenv polyfills;
//                                                  JSON-text blob + single-key budgets trimmed ~70B)
//   per-shape minimal 4.17 KiB / gzip 1.90 KiB   (gate +5%; --specialize-shape, inlined auth,
//                                                  flattened handleStillEvent, no sourcemap upload;
//                                                  P5S2 journal rows +286B, measured x2)
//   per-shape Home-shape 6.25 KiB / gzip 2.57 KiB (gate +5%; same program as the JS twin,
//                                                  apples-to-apples; upload +2.0% vs twin,
//                                                  gzip +0.4% — legacy journal migration
//                                                  accounts for ~150B of the delta)
//   equivalent JS twin 6.15 KiB / gzip 2.58 KiB  (gate +5%; Phase 4 E0 control —
//                                                  deterministic x2 verified; guards control drift)
//   perf2 ping    0.361 µs/op                    (gate +15%)
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = {
  sentinel: { uploadKiB: 48.79, gzipKiB: 14.95 },
  minimal: { uploadKiB: 40.23, gzipKiB: 12.18 },
  specializedMinimal: { uploadKiB: 6.46, gzipKiB: 2.63 },
  shapeMinimal: { uploadKiB: 4.17, gzipKiB: 1.9 },
  shapeHome: { uploadKiB: 6.25, gzipKiB: 2.57 },
  twinEquivalent: { uploadKiB: 6.15, gzipKiB: 2.58 },
  pingUsPerOp: 0.361,
};
const TOL = { bundle: 1.05, perf2: 1.15 };

let failures = 0;
function check(label, actual, max, fmt = (v) => v) {
  const ok = actual <= max;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}: ${fmt(actual)} (gate ≤ ${fmt(max)})`);
}

function dryRunTotal(appDir) {
  const out = execFileSync("npx", ["wrangler", "deploy", "--dry-run"], { cwd: appDir, encoding: "utf8", timeout: 300_000 });
  const m = out.match(/Total Upload:\s*([\d.]+) KiB \/ gzip:\s*([\d.]+) KiB/);
  if (!m) throw new Error(`no Total Upload line in dry-run output for ${appDir}`);
  return { uploadKiB: Number(m[1]), gzipKiB: Number(m[2]) };
}

const MINIMAL_SRC = "actor P {\n  budget cpu 8ms;\n  state n: Number = 0;\n  on ping -> state.n = n + 1;\n}\n";
// Same semantics as bench-equivalent-home (the Phase 4 E0 JS twin):
// budgets 8ms / 100000 writes / 1500 requests per day, lastSeen on ping,
// suspect 3m / alert 10m / escalate [owner, neighbour].
const SHAPE_HOME_SRC = `actor Home {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else suspect after 3m alert after 10m escalate [owner, neighbour];
}
`;
const tmp = mkdtempSync(join(tmpdir(), "still-perf-gate-"));
try {
  const measured = {};
  for (const [name, src, base, extra, inlineSrc] of [
    ["sentinel", "examples/sentinel.still", BASE.sentinel, [], null],
    ["minimal", null, BASE.minimal, [], MINIMAL_SRC],
    ["specializedMinimal", null, BASE.specializedMinimal, ["--specialize"], MINIMAL_SRC],
    ["shapeMinimal", null, BASE.shapeMinimal, ["--specialize", "--specialize-shape"], MINIMAL_SRC],
    ["shapeHome", null, BASE.shapeHome, ["--specialize", "--specialize-shape"], SHAPE_HOME_SRC],
    // Phase 4 E0: equivalent-semantics JS twin is a checked-in bench app
    // (no build step); its bundle is gated so the control cannot silently
    // shrink by dropping semantics (differential gate covers behavior).
    ["twinEquivalent", "bench-equivalent-home", BASE.twinEquivalent, null, null],
  ]) {
    if (extra === null) {
      const t = dryRunTotal(src);
      measured[name] = t;
      check(`${name} upload KiB`, t.uploadKiB, base.uploadKiB * TOL.bundle, (v) => v.toFixed(2));
      check(`${name} gzip KiB`, t.gzipKiB, base.gzipKiB * TOL.bundle, (v) => v.toFixed(2));
      continue;
    }
    const dir = join(tmp, name);
    const file = src ?? join(tmp, `${name}.still`);
    if (!src) writeFileSync(file, inlineSrc);
    execFileSync("node", ["dist/src/cli.js", "build", file, "-o", dir, ...extra], { encoding: "utf8" });
    const t = dryRunTotal(dir);
    measured[name] = t;
    check(`${name} upload KiB`, t.uploadKiB, base.uploadKiB * TOL.bundle, (v) => v.toFixed(2));
    check(`${name} gzip KiB`, t.gzipKiB, base.gzipKiB * TOL.bundle, (v) => v.toFixed(2));
  }
  // Apples-to-apples comparison against the hand-written JS twin (same program
  // semantics). Informational: per-shape upload is within ~2% of the twin and
  // gzip is slightly smaller; the remaining delta is the legacy journal
  // migration that the frozen twin does not carry.
  if (measured.shapeHome && measured.twinEquivalent) {
    const upd = ((measured.shapeHome.uploadKiB / measured.twinEquivalent.uploadKiB - 1) * 100).toFixed(1);
    const gzd = ((measured.shapeHome.gzipKiB / measured.twinEquivalent.gzipKiB - 1) * 100).toFixed(1);
    console.log(
      `INFO shapeHome vs twinEquivalent: upload ${upd >= 0 ? "+" : ""}${upd}% (${measured.shapeHome.uploadKiB.toFixed(2)} vs ${measured.twinEquivalent.uploadKiB.toFixed(2)} KiB), ` +
      `gzip ${gzd >= 0 ? "+" : ""}${gzd}% (${measured.shapeHome.gzipKiB.toFixed(2)} vs ${measured.twinEquivalent.gzipKiB.toFixed(2)} KiB)`,
    );
  }
  const perf2 = JSON.parse(execFileSync("node", ["scripts/perf2.mjs", "--quick", "--no-cpu-prof"], { encoding: "utf8" }));
  const ping = perf2.benches?.a_pingHandleEvent?.usPerOp;
  if (typeof ping !== "number") throw new Error("perf2 ping usPerOp missing");
  check("perf2 ping µs/op", ping, BASE.pingUsPerOp * TOL.perf2, (v) => v.toFixed(3));
  // Phase 4 E2 gate: DurableFx steady-at-cap send must stay ≤200µs
  // (measured 35µs median post-E2 vs ~1140µs pre-E2 replica control;
  // threshold is the E2 acceptance target, ~5.7x headroom).
  const fxBench = JSON.parse(execFileSync("node", ["--expose-gc", "scripts/bench-fx-send.mjs", "--reps=3", "--ops=100"], { encoding: "utf8", timeout: 600000 }));
  const fxSend = fxBench.arms?.current?.usPerSend?.p50;
  if (typeof fxSend !== "number") throw new Error("bench-fx-send current usPerSend missing");
  check("fx send at cap µs/op", fxSend, 200, (v) => v.toFixed(1));
} catch (e) {
  console.error(`FAIL perf-gate harness error: ${e instanceof Error ? e.message : String(e)}`);
  failures++;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures === 0 ? "PERF GATE PASS" : `PERF GATE FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
