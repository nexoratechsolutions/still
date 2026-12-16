#!/usr/bin/env node
// Deterministic fuzz: mutate the reference program thousands of ways and
// assert the compiler only ever succeeds or fails with a clean diagnostic
// (never hangs, never crashes with internal errors).
import { readFileSync } from "node:fs";
import { analyze } from "../dist/src/checker.js";
import { compile } from "../dist/src/compiler.js";
import { parse } from "../dist/src/parser.js";

function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const base = readFileSync("examples/sentinel.still", "utf8");
const rand = mulberry32(0x5eed);
const fragments = ["actor", "Home", "{", "}", "->", "10m", "/*", '"', "\\", "((((", "state", "=", ";", "expect", "ping", "999999999999999999999", "\0", "é", ")", "parse-due", "derived"];

let ok = 0, cleanFail = 0;
const bad = [];
const N = 5000;
for (let i = 0; i < N; i++) {
  let s = base;
  const mutations = 1 + Math.floor(rand() * 4);
  for (let m = 0; m < mutations; m++) {
    const op = rand();
    const pos = Math.floor(rand() * (s.length + 1));
    if (op < 0.4) s = s.slice(0, pos) + fragments[Math.floor(rand() * fragments.length)] + s.slice(pos);
    else if (op < 0.7 && s.length > 2) s = s.slice(0, pos) + s.slice(pos + 1);
    else s = s.slice(0, pos) + String.fromCharCode(Math.floor(rand() * 0x2fff)) + s.slice(pos);
  }
  try {
    const program = parse(s);
    analyze(program);
    compile(program);
    ok++;
  } catch (e) {
    const name = e?.constructor?.name ?? "unknown";
    if (name === "ParseError" || name === "LexError") cleanFail++;
    else bad.push({ i, name, message: String(e?.message ?? e).slice(0, 160) });
  }
}
console.log(JSON.stringify({ iterations: N, compiled: ok, cleanDiagnosticFailures: cleanFail, internalErrors: bad.length, examples: bad.slice(0, 3) }, null, 2));
process.exit(bad.length ? 1 : 0);
