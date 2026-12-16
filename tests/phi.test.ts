import assert from "node:assert/strict";
import { test } from "node:test";

import { meanStd, normInv, normalCdf, phiAccrual, phiThresholdMs, phiThresholds } from "../src/runtime/phi.js";

const IV = [55_000, 65_000, 60_000, 58_000, 62_000];

test("meanStd: known values and 5% floor", () => {
  const { mean, std } = meanStd(IV);
  assert.equal(mean, 60_000);
  assert.ok(Math.abs(std - Math.sqrt(11.6e6)) < 1, `std=${std}`);
  const flat = meanStd([60_000, 60_000, 60_000]);
  assert.equal(flat.std, 3_000, "std floored at 5% of mean");
});

test("normalCdf/normInv: known points and round-trip", () => {
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-6);
  assert.ok(Math.abs(normalCdf(1.2815516) - 0.9) < 1e-4);
  assert.ok(Math.abs(normInv(0.5)) < 1e-9);
  assert.ok(Math.abs(normInv(0.9) - 1.2815516) < 1e-3);
  assert.ok(Math.abs(normInv(0.99) - 2.3263479) < 1e-3);
  assert.ok(Math.abs(normInv(0.999) - 3.0902323) < 1e-3);
  for (const p of [0.1, 0.5, 0.9, 0.99]) {
    assert.ok(Math.abs(normalCdf(normInv(p)) - p) < 1e-4, `round-trip p=${p}`);
  }
});

test("phiAccrual: at-mean is ~0.301, grows with elapsed, floored-std still detects", () => {
  assert.ok(Math.abs(phiAccrual(60_000, IV) - 0.30103) < 0.01);
  assert.ok(phiAccrual(70_000, IV) > phiAccrual(65_000, IV));
  assert.ok(phiAccrual(30_000, IV) < 0.1);
  // Perfectly periodic pings: std floor prevents hypersensitivity but a
  // real 10s-late gap (16% late) still crosses phi 3.
  assert.ok(phiAccrual(70_000, [60_000, 60_000, 60_000, 60_000]) > 3);
  assert.equal(phiAccrual(100, []), 0);
});

test("phiThresholds: pair matches individual thresholds exactly", () => {
  const both = phiThresholds(IV, 1, 3);
  assert.equal(both.suspectMs, phiThresholdMs(IV, 1));
  assert.equal(both.alertMs, phiThresholdMs(IV, 3));
});

test("phiThresholdMs: inverse-consistent with phiAccrual", () => {
  for (const phi of [1, 2, 3]) {
    const t = phiThresholdMs(IV, phi);
    assert.ok(Math.abs(phiAccrual(t, IV) - phi) < 0.05, `phi=${phi} t=${t} got ${phiAccrual(t, IV)}`);
  }
  assert.ok(phiThresholdMs(IV, 2) > phiThresholdMs(IV, 1));
});
