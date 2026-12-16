#!/usr/bin/env node
// A/B: DO-alarm slicer vs Workflows-step slicer, same slice semantics.
// Local simulation: workflow step.do is a counting fake (no workerd step
// persistence overhead — see e2e-slice-workflow.sh for the real thing).
import { readFileSync } from "node:fs";
import { toActorConfig } from "../dist/src/compiler.js";
import { Engine, MemoryStore } from "../dist/src/runtime/engine.js";
import { createSliceImpl } from "../dist/src/runtime/slice.js";
import { runSliceChunks } from "../dist/src/runtime/workflowSlice.js";
import { parse } from "../dist/src/parser.js";

const N = 10_000;
const CHUNK = 100;
const items = Array.from({ length: N }, (_, i) => `line-${i}`);

// DO backend: handleEvent + alarm continuations.
let now = Date.UTC(2026, 0, 1);
const doCfg = toActorConfig(
  parse(`actor Bulk { on email(e) -> slice ${CHUNK} run processLine; }`).actors[0],
);
const engine = new Engine(doCfg, new MemoryStore(), { now: () => now, customAction: () => {}, sliceImplFactory: createSliceImpl });
engine.init();
let doInvocations = 0;
let t0 = performance.now();
engine.handleEvent("email", items.join("\n"));
doInvocations++;
while (engine.nextAlarmAt !== null) {
  now = engine.nextAlarmAt;
  engine.alarm();
  doInvocations++;
  if (doInvocations > 100000) throw new Error("DO slicer did not terminate");
}
const doMs = performance.now() - t0;

// Workflows backend: one step.do per chunk.
let steps = 0;
const stepDo = async (_name, fn) => {
  steps++;
  return fn();
};
t0 = performance.now();
const wfOut = await runSliceChunks(items, CHUNK, stepDo, () => {});
const wfMs = performance.now() - t0;

console.log(JSON.stringify({
  items: N,
  chunkSize: CHUNK,
  doAlarmBackend: { invocations: doInvocations, timeMs: +doMs.toFixed(2), slicesCompleted: engine.stats.slicesCompleted },
  workflowBackend: { steps, timeMs: +wfMs.toFixed(2), processed: wfOut.processed, chunks: wfOut.chunks },
  note: "Local fake step.do excludes workerd step-persistence overhead; DO time is in-process engine time. Invocation/step counts are exact.",
}, null, 2));
