import assert from "node:assert/strict";
import { test } from "node:test";

import { aiParseDue, estimateNeuronsDefault, type AiParseDeps } from "../src/runtime/ai.js";

interface FakeState {
  spends: number[];
  prompts: string[];
  modelCalls: number;
  cache: Map<string, { amount?: number; dueMs?: number }>;
  deps: AiParseDeps;
}

function makeFake(
  runModelImpl: (prompt: string) => string | Promise<string>,
  opts: { spendThrows?: boolean; estimateNeurons?: (text: string) => number } = {},
): FakeState {
  const state: FakeState = {
    spends: [],
    prompts: [],
    modelCalls: 0,
    cache: new Map(),
    deps: {
      runModel: async (prompt: string) => {
        state.modelCalls++;
        state.prompts.push(prompt);
        return runModelImpl(prompt);
      },
      spendNeurons: (n: number) => {
        if (opts.spendThrows) throw new Error("neurons budget exceeded");
        state.spends.push(n);
      },
      estimateNeurons: opts.estimateNeurons,
      getCached: (key: string) => state.cache.get(key),
      putCached: (key: string, v: { amount?: number; dueMs?: number }) => {
        state.cache.set(key, v);
      },
    },
  };
  return state;
}

const TEXT = "Please remit the balance for services rendered whenever convenient, thanks!";

test("aiParseDue: parses clean JSON, spends once, caches", async () => {
  const fake = makeFake(async () => '{"amount": 42.5, "due": "2026-01-20"}');

  const result = await aiParseDue(TEXT, fake.deps);

  assert.deepEqual(result, { amount: 42.5, dueMs: Date.UTC(2026, 0, 20) });
  assert.equal(fake.modelCalls, 1);
  assert.deepEqual(fake.spends, [estimateNeuronsDefault(TEXT)]);
  assert.ok(fake.spends[0] > 0);
  // Prompt asks for ONLY the strict JSON shape and carries the source text.
  assert.match(fake.prompts[0], /ONLY JSON/);
  assert.ok(fake.prompts[0].includes('{"amount":number,"due":"YYYY-MM-DD"}'));
  assert.ok(fake.prompts[0].includes(TEXT));
  // Successful result is cached.
  assert.equal(fake.cache.size, 1);
  assert.deepEqual([...fake.cache.values()][0], result);
});

test("aiParseDue: second identical call uses cache (no spend, no model call)", async () => {
  const fake = makeFake(async () => '{"amount": 42.5, "due": "2026-01-20"}');

  const first = await aiParseDue(TEXT, fake.deps);
  const second = await aiParseDue(TEXT, fake.deps);

  assert.deepEqual(second, first);
  assert.equal(fake.modelCalls, 1);
  assert.equal(fake.spends.length, 1);
});

test("aiParseDue: spend throws -> model never called, error propagates", async () => {
  const fake = makeFake(async () => '{"amount": 1, "due": "2026-01-20"}', { spendThrows: true });

  await assert.rejects(aiParseDue(TEXT, fake.deps), /neurons budget exceeded/);
  assert.equal(fake.modelCalls, 0);
  assert.equal(fake.cache.size, 0);
});

test("aiParseDue: prose-wrapped / fenced JSON is extracted", async () => {
  const fake = makeFake(
    async () =>
      "Sure! Here is the parsed invoice:\n```json\n{\"amount\": 1250.50, \"due\": \"2026-02-01\"}\n```\nLet me know if you need anything else.",
  );

  const result = await aiParseDue(TEXT, fake.deps);

  assert.deepEqual(result, { amount: 1250.5, dueMs: Date.UTC(2026, 1, 1) });
  assert.equal(fake.spends.length, 1);
  assert.equal(fake.cache.size, 1);
});

test("aiParseDue: garbage response -> {} but neurons were spent, nothing cached", async () => {
  const fake = makeFake(async () => "I cannot find any amount or date in that text.");

  const result = await aiParseDue(TEXT, fake.deps);

  assert.deepEqual(result, {});
  assert.equal(fake.modelCalls, 1);
  assert.equal(fake.spends.length, 1);
  assert.equal(fake.cache.size, 0);
});

test("aiParseDue: invalid JSON fields are dropped (present-but-invalid is not refilled)", async () => {
  const fake = makeFake(async () => '{"amount": -10, "due": "not-a-date"}');

  const result = await aiParseDue(TEXT, fake.deps);

  assert.deepEqual(result, {});
  assert.equal(fake.spends.length, 1);
  assert.equal(fake.cache.size, 0);
});

test("aiParseDue: non-JSON prose reply falls back to the deterministic parser", async () => {
  const fake = makeFake(async () => "Total $99.99 due 2026-03-04");

  const result = await aiParseDue(TEXT, fake.deps);

  assert.deepEqual(result, { amount: 99.99, dueMs: Date.UTC(2026, 2, 4) });
  assert.equal(fake.cache.size, 1);
});

test("aiParseDue: custom estimateNeurons is what gets spent", async () => {
  const fake = makeFake(async () => '{"amount": 7, "due": "2026-01-01"}', {
    estimateNeurons: () => 33,
  });

  await aiParseDue(TEXT, fake.deps);

  assert.deepEqual(fake.spends, [33]);
});

test("estimateNeuronsDefault: exact formula and monotonic in length", () => {
  // tokens = ceil(len/4 + 80); neurons = max(10, ceil(tokens/10))
  assert.equal(estimateNeuronsDefault(""), 2); // ceil(80*4119/1e6 + 30*34868/1e6)
  assert.equal(estimateNeuronsDefault("x".repeat(400)), 2);
  assert.equal(estimateNeuronsDefault("x".repeat(4000)), 6);

  const lengths = [0, 1, 40, 400, 4_000, 40_000];
  const estimates = lengths.map((n) => estimateNeuronsDefault("x".repeat(n)));
  for (let i = 1; i < estimates.length; i++) {
    assert.ok(
      estimates[i] >= estimates[i - 1],
      `estimate must be non-decreasing: len ${lengths[i]} gave ${estimates[i]} < ${estimates[i - 1]}`,
    );
  }
  assert.ok(estimates[estimates.length - 1] > estimates[0]);
});
