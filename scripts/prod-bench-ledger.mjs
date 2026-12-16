/**
 * Lifetime per-instance request accounting for prod-bench (Phase 5 Stage 6).
 *
 * Root cause repaired here: Stage 5C reused per-round instance names
 * across two benchmark phases on the same worker; the second phase
 * exhausted the 1500/day requests budget mid-round (successes across
 * phases summed to exactly 1500 in all 10 rounds — see
 * scripts/repro-stage5c-accounting.mjs). The per-run volume guard
 * could not see prior-phase consumption.
 *
 * Design:
 * - Instance identity includes a campaign phase-id:
 *   `<base>-<phaseId>-p5r<round>` (sustained) / `-cold<trial>` (cold),
 *   so a new campaign can never collide with a consumed instance.
 * - A JSON ledger file records every issued ping per instance across
 *   invocations. Counts are conservative: every issued request counts
 *   (accepted or not), so accounting never under-counts consumption.
 * - A round is REFUSED before it starts if
 *   alreadyConsumed + plannedMax > budgetCap. Mid-round, issuance
 *   stops at the same lifetime ceiling. Retries/partial failures
 *   cannot reset counts: counts only ever increase, ledger saves are
 *   atomic (tmp + rename), and a phase-id mismatch refuses to load.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export function validatePhaseId(phaseId) {
  if (!/^[a-z0-9][a-z0-9-]{2,30}$/.test(phaseId ?? "")) {
    throw new Error(`invalid --phase-id "${phaseId}" (expected /^[a-z0-9][a-z0-9-]{2,30}$/)`);
  }
  return phaseId;
}

export function roundInstanceName(baseInstance, phaseId, round) {
  return `${baseInstance}-${phaseId}-p5r${round}`;
}

export function coldInstanceName(baseInstance, phaseId, trial) {
  return `${baseInstance}-${phaseId}-cold${trial}`;
}

export function loadLedger(path, phaseId) {
  validatePhaseId(phaseId);
  if (!existsSync(path)) return { phaseId, instances: {} };
  const raw = JSON.parse(readFileSync(path, "utf8"));
  if (raw.phaseId !== phaseId) {
    throw new Error(`ledger phase mismatch: file ${path} is for phase "${raw.phaseId}", refusing to reuse for "${phaseId}" (accounting must never reset silently)`);
  }
  if (!raw.instances || typeof raw.instances !== "object") raw.instances = {};
  return raw;
}

export function saveLedger(path, ledger) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(ledger, null, 2) + "\n");
  renameSync(tmp, path);
}

export function recordRequest(ledger, instanceName) {
  const cur = ledger.instances[instanceName] ?? { requests: 0 };
  cur.requests++;
  ledger.instances[instanceName] = cur;
  return cur.requests;
}

export function consumed(ledger, instanceName) {
  return ledger.instances[instanceName]?.requests ?? 0;
}

/**
 * Round-start decision: refuse if already-consumed + plannedMax would
 * cross the instance budget cap. `plannedMax` is the maximum requests
 * this round may issue to the instance (the per-arm round guard).
 */
export function roundDecision(ledger, instanceName, plannedMax, budgetCap) {
  const already = consumed(ledger, instanceName);
  return {
    ok: already + plannedMax <= budgetCap,
    alreadyConsumed: already,
    plannedMax,
    budgetCap,
    headroom: budgetCap - already,
  };
}
