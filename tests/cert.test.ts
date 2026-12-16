// Cost-certificate tests. Bound values pinned here were validated sound
// (bound ≥ worst actual) and tight on timer counts against 30-day
// adversarial Engine simulation in scripts/proto-cert.mjs (see
// docs/PROTO-CERT.md) — these tests pin the shipped analyzer to those
// validated numbers so regressions in the port cannot silently loosen them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { aimdChunks, certificateFor } from "../src/cert.js";
import { analyze, hasErrors } from "../src/checker.js";
import { parse } from "../src/parser.js";

const SENTINEL_SRC = `
actor Sentinel {
  budget cpu 8ms, writes 2000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else suspect after 3m alert after 10m escalate [owner];
}`;

test("cert: sentinel-style interval actor bounds match validated simulation numbers", () => {
  const cert = certificateFor(parse(SENTINEL_SRC));
  const a = cert.actors[0];
  assert.equal(a.acceptedEventsPerDayBound, 1500);
  assert.equal(a.alarmsPerDayBound, 966); // sim: worst-day actual 958 (1.0084x)
  assert.equal(a.doInvocationsPerDayBound, 2466); // sim actual 2160 (1.1417x)
  assert.equal(a.rowsWrittenPerDayBound, 7290); // sound, conservative (2.53x observed)
  assert.equal(cert.fitsPlan, true);
});

test("cert: AIMD slice chunk replication matches engine (10k items, chunk 100 -> 29)", () => {
  assert.equal(aimdChunks(10_000, 100), 29);
  assert.equal(aimdChunks(0, 100), 1);
  assert.equal(aimdChunks(100, 100), 1);
  assert.equal(aimdChunks(101, 100), 2);
  const cert = certificateFor(
    parse(`actor Slicer { budget cpu 8ms, requests 100/day, writes 100000/day; on bulk(e) -> slice 100 run processLine; }`),
  );
  const slice = (cert.actors[0].boundsDetail["slice"] as { chunksPerJobAimdBound: number }[])[0];
  assert.equal(slice.chunksPerJobAimdBound, 29);
  assert.equal(cert.actors[0].alarmsPerDayBound, 2802); // 100 jobs * 28 continuations + 2 slack (sim exact)
});

test("cert: no finite budgets -> unbounded verdict, fitsPlan null (cannot prove fit)", () => {
  const cert = certificateFor(parse(`actor Open { state n: Number = 0; on ping -> state.n = 1; }`));
  assert.equal(cert.actors[0].acceptedEventsPerDayBound, null);
  assert.equal(cert.actors[0].doInvocationsPerDayBound, null);
  assert.equal(cert.verdicts["doInvocationsPerDay"], "unbounded");
  assert.equal(cert.fitsPlan, null);
});

test("cert: instances scale app totals; over-plan verdict flips correctly", () => {
  const cert = certificateFor(parse(SENTINEL_SRC), { instances: { Sentinel: 100 } });
  assert.equal(cert.appTotalsPerDay["doInvocationsPerDay"], 2466 * 100);
  assert.equal(cert.verdicts["doInvocationsPerDay"], "over"); // 246,600 > 100,000 free DO requests
  assert.equal(cert.fitsPlan, false);
});

test("cert: neuron bound is the declared budget (hard pre-call gate)", () => {
  const src = `
actor Invoice {
  budget cpu 8ms, neurons 200, writes 60/day, requests 100/day;
  state amount: Number = 0;
  state due: Time = 0;
  state paid: Bool = false;
  on email(e) -> parse-due;
  expect paid by due else remind [due-3d, due, due+7d] until proof(receipt matches amount);
}`;
  const cert = certificateFor(parse(src));
  assert.equal(cert.actors[0].neuronsPerDayBound, 200);
  assert.equal(cert.actors[0].alarmsPerDayBound, 8); // deadline R+3=6 plus +2 boundary slack (sim: bound 8 vs actual 1, loose; see PROTO-CERT)
  assert.ok(cert.actors[0].conditions.some((c) => c.includes("ESTIMATED charge")), "AI estimate condition declared");
});

test("cert: aggregate companion traffic is modeled (pushes + companion rows in totals)", () => {
  const src = `
actor Climate {
  budget cpu 8ms, writes 100000/day;
  state tempC: Number = 200;
  on reading -> state.tempC = tempC + 1;
  aggregate avgTemp: Number = mean(state.tempC) over area;
}`;
  const cert = certificateFor(parse(src));
  const a = cert.actors[0];
  assert.equal(a.acceptedEventsPerDayBound, 100000); // writes budget / 1 guaranteed write
  assert.equal(a.alarmsPerDayBound, 2); // no expectations: boundary slack only
  assert.equal(a.aggregatePushesPerDayBound, 100004); // units(100002) * 1 field + 2 slack
  assert.equal(a.rowsWrittenPerDayBound, 200010); // blob 100002 + setAlarm 4 + companion puts 100004
  assert.equal(cert.appTotalsPerDay["doInvocationsPerDay"], 200006); // units + pushes
  assert.ok(a.conditions.some((c) => c.includes("aggregate companion pushes/rows bounded")));
});

test("cert: queue actors declare the durable-effect journal exclusion", () => {
  const src = `
actor W {
  budget cpu 8ms, requests 1000/day, writes 1000/day;
  uses queue JOBS;
  state jobs: Number = 0;
  on queue(JOBS) -> state.jobs = jobs + 1;
  on ping -> run enqueue;
}`;
  const cert = certificateFor(parse(src));
  assert.ok(cert.actors[0].conditions.some((c) => c.includes("durable-effect journal rows")), "fx exclusion declared");
  assert.deepEqual(cert.certifiedMetrics.length > 0, true);
  assert.ok(cert.conservativeMetrics.some((m) => m.includes("rowsWrittenPerDayBound")));
});

test("cert: slice+aggregate actor keeps finite push bound (drain coalescing)", () => {
  const src = `
actor M {
  budget cpu 8ms, requests 100/day, writes 100000/day;
  state tempC: Number = 200;
  on reading -> state.tempC = tempC + 1;
  on bulk(e) -> slice 10 run processLine;
  aggregate avg: Number = mean(state.tempC) over area;
}`;
  const cert = certificateFor(parse(src));
  const a = cert.actors[0];
  assert.equal(a.acceptedEventsPerDayBound, 100);
  assert.ok(a.aggregatePushesPerDayBound !== null && a.aggregatePushesPerDayBound > 0, "pushes bounded via units");
  assert.ok((a.rowsWrittenPerDayBound ?? 0) > (a.aggregatePushesPerDayBound ?? 0), "rows include companion puts");
});

test("checker: certificate condition warnings fire (slice / neurons / unbounded / phi)", () => {
  const sliceDiags = analyze(parse(`actor S { budget requests 10/day; on bulk(e) -> slice 10 run hook; }`));
  assert.ok(sliceDiags.some((d) => d.severity === "warning" && /conditional on every chunk/.test(d.message)));
  assert.equal(hasErrors(sliceDiags), false);

  const aiDiags = analyze(
    parse(`actor I { budget requests 10/day; state amount: Number = 0; on email(e) -> parse-due; }`),
  );
  assert.ok(aiDiags.some((d) => /neurons budget/.test(d.message) && d.severity === "warning"));

  const openDiags = analyze(parse(`actor O { state n: Number = 0; on ping -> state.n = 1; }`));
  assert.ok(openDiags.some((d) => /no finite invocation bound/.test(d.message)));

  const phiDiags = analyze(
    parse(`actor P { budget requests 10/day; state lastSeen: Time = 0; on ping -> state.lastSeen = now(); expect ping every 1m else suspect phi 2.0 alert phi 4.0 escalate [owner]; }`),
  );
  assert.ok(phiDiags.some((d) => /per-base rule only/.test(d.message)));
});
