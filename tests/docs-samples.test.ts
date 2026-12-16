/**
 * Documentation sample guard: every ```still fence that is a complete
 * program (starts with `actor `) in the reader-facing docs must parse and
 * check without errors. Fragment examples (a lone `expect` line, a member
 * sketch) and the deliberate failure repros in TESTING.md are out of scope.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { analyze } from "../src/checker.js";
import { parse } from "../src/parser.js";

const DOCS = [
  "README.md",
  "SPEC.md",
  "docs/GETTING_STARTED.md",
  "docs/LANGUAGE_REFERENCE.md",
  "docs/ARCHITECTURE.md",
  "docs/PROTO-AGGREGATE.md",
];

interface Sample {
  file: string;
  line: number;
  source: string;
}

function stillSamples(file: string): Sample[] {
  const text = readFileSync(join(process.cwd(), file), "utf8");
  const out: Sample[] = [];
  const fence = /^```still\n([\s\S]*?)^```/gm;
  let m: RegExpExecArray | null;
  while ((m = fence.exec(text)) !== null) {
    const source = m[1];
    if (!source.trimStart().startsWith("actor ")) continue;
    out.push({ file, line: text.slice(0, m.index).split("\n").length, source });
  }
  return out;
}

test("docs: every complete ```still sample parses and checks clean", () => {
  const samples = DOCS.flatMap(stillSamples);
  assert.ok(samples.length >= 5, `expected several complete samples, found ${samples.length}`);
  for (const s of samples) {
    const where = `${s.file}:${s.line}`;
    let program;
    try {
      program = parse(s.source);
    } catch (e) {
      assert.fail(`${where}: sample does not parse: ${(e as Error).message}`);
    }
    const errors = analyze(program).filter((d) => d.severity === "error");
    assert.deepEqual(
      errors.map((d) => d.message),
      [],
      `${where}: sample must check clean`,
    );
  }
});
