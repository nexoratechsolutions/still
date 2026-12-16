import assert from "node:assert/strict";
import { test } from "node:test";

import { chunkItems, runSliceChunks, type StepDo } from "../src/runtime/workflowSlice.js";

test("chunkItems: boundaries, empty input, invalid size", () => {
  assert.deepEqual(chunkItems([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunkItems([], 10), []);
  assert.deepEqual(chunkItems([1, 2], 5), [[1, 2]]);
  assert.throws(() => chunkItems([1], 0), /chunkSize/);
});

test("runSliceChunks: one step per chunk, every item processed once, counts returned", async () => {
  const stepNames: string[] = [];
  const seen: number[] = [];
  const stepDo: StepDo = async (name, fn) => {
    stepNames.push(name);
    return fn();
  };
  const out = await runSliceChunks([1, 2, 3, 4, 5], 2, stepDo, (x) => seen.push(x));
  assert.deepEqual(stepNames, ["chunk-0", "chunk-1", "chunk-2"]);
  assert.deepEqual(seen, [1, 2, 3, 4, 5]);
  assert.deepEqual(out, { processed: 5, chunks: 3 });
});

test("runSliceChunks: memoized steps are not re-run on resume (workflow replay semantics)", async () => {
  const done = new Map<string, number>();
  const seen: number[] = [];
  let failChunk1 = true;
  const stepDo: StepDo = async (name, fn) => {
    if (done.has(name)) return done.get(name) as never;
    if (name === "chunk-1" && failChunk1) throw new Error("step failed");
    const r = await fn();
    done.set(name, r as number);
    return r;
  };
  const processItem = (x: number) => {
    seen.push(x);
  };
  await assert.rejects(runSliceChunks([1, 2, 3, 4], 2, stepDo, processItem), /step failed/);
  failChunk1 = false;
  const out = await runSliceChunks([1, 2, 3, 4], 2, stepDo, processItem);
  assert.deepEqual(out, { processed: 4, chunks: 2 });
  // chunk-0 items (1,2) processed exactly once: replay uses persisted step result.
  assert.deepEqual(seen, [1, 2, 3, 4]);
  assert.equal(done.size, 2);
});
