// Phase 5 Stage 6B: lifetime per-instance accounting tests for
// scripts/prod-bench-ledger.mjs (the Stage 5C repair). Covers:
// sequential phases sharing instance names, persistent budgets
// across ledger reloads, partial/failed request counting, guard
// refusal BEFORE exhaustion, concurrent multi-instance accounting,
// and phase-id mismatch refusal.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const ledgerUrl = pathToFileURL(join(process.cwd(), "scripts/prod-bench-ledger.mjs")).href;
const L: any = await import(ledgerUrl);

function tmpLedger(): string {
  return join(mkdtempSync(join(tmpdir(), "p5-ledger-")), "ledger.json");
}

test("ledger: sequential phases sharing an instance accumulate; refusal before crossing cap", () => {
  const path = tmpLedger();
  let ledger = L.loadLedger(path, "phase-a");
  const inst = L.roundInstanceName("kitchen", "phase-a", 0);
  // Phase 1 (canonical-style): 773 successful requests recorded.
  for (let i = 0; i < 773; i++) L.recordRequest(ledger, `still:${inst}`);
  L.saveLedger(path, ledger);
  // Phase 2 (short-style, same ledger file + same instance identity):
  ledger = L.loadLedger(path, "phase-a");
  assert.equal(L.consumed(ledger, `still:${inst}`), 773);
  const refuse = L.roundDecision(ledger, `still:${inst}`, 800, 1500);
  assert.equal(refuse.ok, false, "773 + 800 planned crosses 1500 -> refused BEFORE the round runs");
  const allow = L.roundDecision(ledger, `still:${inst}`, 727, 1500);
  assert.equal(allow.ok, true, "773 + 727 == 1500 exactly -> allowed (boundary)");
  // Record the allowed phase to the cap; next round on same instance refuses.
  for (let i = 0; i < 727; i++) L.recordRequest(ledger, `still:${inst}`);
  const after = L.roundDecision(ledger, `still:${inst}`, 1, 1500);
  assert.equal(after.ok, false, "at cap -> any further round refused");
});

test("ledger: failed/partial requests count (no reset on failure)", () => {
  const path = tmpLedger();
  const ledger = L.loadLedger(path, "phase-b");
  const inst = L.coldInstanceName("kitchen", "phase-b", 3);
  // Simulate issued requests regardless of outcome (script records before fetch).
  for (let i = 0; i < 5; i++) L.recordRequest(ledger, `js:${inst}`);
  L.saveLedger(path, ledger);
  const reloaded = L.loadLedger(path, "phase-b");
  assert.equal(L.consumed(reloaded, `js:${inst}`), 5);
  assert.equal(L.consumed(reloaded, `still:${inst}`), 0, "other arm's instance unaffected");
});

test("ledger: phase mismatch refuses to load (accounting cannot silently reset)", () => {
  const path = tmpLedger();
  const ledger = L.loadLedger(path, "phase-a");
  L.recordRequest(ledger, "still:kitchen-phase-a-p5r0");
  L.saveLedger(path, ledger);
  assert.throws(() => L.loadLedger(path, "phase-b"), /phase mismatch/);
  assert.throws(() => L.validatePhaseId(""), /invalid --phase-id/);
  assert.throws(() => L.validatePhaseId("Bad_Name"), /invalid --phase-id/);
});

test("ledger: instance naming is unique per phase/round/trial and stable per identity", () => {
  assert.equal(L.roundInstanceName("kitchen", "phase-a", 3), "kitchen-phase-a-p5r3");
  assert.notEqual(L.roundInstanceName("kitchen", "phase-a", 3), L.roundInstanceName("kitchen", "phase-b", 3));
  assert.notEqual(L.roundInstanceName("kitchen", "phase-a", 3), L.roundInstanceName("kitchen", "phase-a", 4));
  assert.equal(L.coldInstanceName("kitchen", "phase-a", 2), "kitchen-phase-a-cold2");
  // Persisted file round-trips byte-identical counts.
  const path = tmpLedger();
  const ledger = L.loadLedger(path, "phase-a");
  L.recordRequest(ledger, "still:kitchen-phase-a-p5r0");
  L.saveLedger(path, ledger);
  const raw = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(raw.phaseId, "phase-a");
  assert.equal(raw.instances["still:kitchen-phase-a-p5r0"].requests, 1);
});

test("ledger: concurrent multi-instance accounting stays independent", () => {
  const path = tmpLedger();
  const ledger = L.loadLedger(path, "phase-c");
  const a = `still:${L.roundInstanceName("kitchen", "phase-c", 0)}`;
  const b = `js:${L.roundInstanceName("kitchen", "phase-c", 0)}`;
  const c = `still:${L.roundInstanceName("kitchen", "phase-c", 1)}`;
  for (let i = 0; i < 100; i++) {
    L.recordRequest(ledger, a);
    L.recordRequest(ledger, b);
    L.recordRequest(ledger, b);
    L.recordRequest(ledger, c);
  }
  assert.equal(L.consumed(ledger, a), 100);
  assert.equal(L.consumed(ledger, b), 200);
  assert.equal(L.consumed(ledger, c), 100);
  assert.equal(L.roundDecision(ledger, a, 1401, 1500).ok, false);
  assert.equal(L.roundDecision(ledger, a, 1400, 1500).ok, true);
});
