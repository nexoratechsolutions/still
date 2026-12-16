import assert from "node:assert/strict";
import { test } from "node:test";

import { collectStreamText, linesFromStream } from "../src/runtime/stream.js";

function streamOf(chunks: (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(typeof c === "string" ? enc.encode(c) : c);
      controller.close();
    },
  });
}

test("collectStreamText: joins chunks incl. split multi-byte chars", async () => {
  // 'é' (0xC3 0xA9) split across chunk boundary
  const bytes = new TextEncoder().encode("héllo");
  const s = streamOf([bytes.slice(0, 2), bytes.slice(2)]);
  assert.equal(await collectStreamText(s, 1024), "héllo");
});

test("collectStreamText: exceeding the cap throws RangeError", async () => {
  await assert.rejects(collectStreamText(streamOf(["a".repeat(100)]), 10), RangeError);
  // Exactly at cap is allowed.
  assert.equal((await collectStreamText(streamOf(["a".repeat(10)]), 10)).length, 10);
});

test("linesFromStream: CRLF, split lines, trailing partial line", async () => {
  const lines: string[] = [];
  for await (const line of linesFromStream(streamOf(["one\r\ntw", "o\nthree"]))) lines.push(line);
  assert.deepEqual(lines, ["one", "two", "three"]);
});

test("linesFromStream: empty stream yields nothing; blank lines preserved", async () => {
  const empty: string[] = [];
  for await (const l of linesFromStream(streamOf([]))) empty.push(l);
  assert.deepEqual(empty, []);
  const blanks: string[] = [];
  for await (const l of linesFromStream(streamOf(["a\n\n\nb\n"]))) blanks.push(l);
  assert.deepEqual(blanks, ["a", "", "", "b"]);
});
