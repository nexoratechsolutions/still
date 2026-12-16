#!/usr/bin/env node
/**
 * Read-only journal health probe (Phase 5 Stage 4 preparation).
 * Uses only existing public routes (GET /notifications, GET /state);
 * never mutates. Checks per actor/instance: HTTP 200s, seq contiguity
 * (strict +1 ascending — detects gaps/duplicates visible via API),
 * timestamp monotonicity, optional target allowlist.
 * Migration-state detection limit: rows-based (post-Stage-2) and
 * legacy in-row journals serve identical API shapes; distinguishing
 * them requires DO storage reads (not exposed via routes). The
 * reliable migration signal is deployment inventory (which build
 * is deployed), documented in PHASE5_STAGE4_REPORT.md runbook.
 * Usage: node scripts/probe-journal-health.mjs --url <base> --actors a:owner,b:team [--instance kitchen]
 * Exit 0 = healthy, 1 = anomalies found.
 */
const args = process.argv.slice(2);
const val = (name, def) => {
  const eq = args.find((a) => a.startsWith(name + "="));
  if (eq) return eq.slice(name.length + 1);
  const sp = args.indexOf(name);
  return sp >= 0 && args[sp + 1] && !args[sp + 1].startsWith("--") ? args[sp + 1] : def;
};
const base = val("--url", "").replace(/\/$/, "");
const actorsArg = val("--actors", "");
const instance = val("--instance", "kitchen");
if (!base || !actorsArg) {
  console.error("usage: probe-journal-health --url <base> --actors a:owner,b:team [--instance kitchen]");
  process.exit(2);
}
const actors = actorsArg.split(",").map((s) => {
  const [name, target] = s.split(":");
  return { name: name.trim(), target: (target ?? "").trim() || null };
});

let failures = 0;
const report = { base, instance, actors: [] };
for (const { name, target } of actors) {
  const entry = { actor: name, checks: {} };
  const nRes = await fetch(`${base}/${name}/${instance}/notifications?limit=1000`);
  entry.checks.notificationsStatus = nRes.status;
  if (nRes.status !== 200) failures++;
  const list = nRes.status === 200 ? ((await nRes.json()).notifications ?? []) : [];
  entry.count = list.length;
  entry.headSeq = list[0]?.seq ?? null;
  entry.tailSeq = list[list.length - 1]?.seq ?? null;
  const seqs = list.map((n) => n.seq);
  const contiguous = seqs.every((s, i) => i === 0 || s === seqs[i - 1] + 1);
  const tsMono = list.every((n, i) => i === 0 || n.ts >= list[i - 1].ts);
  entry.checks.seqContiguous = contiguous;
  entry.checks.tsMonotonic = tsMono;
  if (!contiguous || !tsMono) failures++;
  if (target) {
    entry.checks.targetsOnlyExpected = list.every((n) => (n.targets ?? []).every((t) => t === target));
    if (!entry.checks.targetsOnlyExpected) failures++;
  }
  const sRes = await fetch(`${base}/${name}/${instance}/state`);
  entry.checks.stateStatus = sRes.status;
  if (sRes.status !== 200) failures++;
  report.actors.push(entry);
}
console.log(JSON.stringify(report, null, 2));
console.error(failures === 0 ? "journal health: OK" : `journal health: ${failures} anomaly check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
