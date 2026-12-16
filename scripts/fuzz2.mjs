#!/usr/bin/env node
// fuzz2: expanded adversarial fuzzer + engine stress harness for Still.
//
// Source fuzz contract (same as scripts/fuzz.mjs, broader inputs):
//   parse -> analyze -> compile either succeeds or throws
//   ParseError/LexError. Any other throw is an internal error, recorded
//   with (masterSeed, caseIndex) and a saved input under --out-dir.
//   A compile that "succeeds" while accepting a non-finite numeric
//   literal/duration (which JSON.stringify would null out in generated
//   config) is counted separately as an integrity failure.
// Case RNGs are derived per-case from the master seed, so any single
// case is reproducible from (seed, index) alone.
//
// parseDueText fuzz: never throws; amount is undefined or finite >= 0;
// dueMs is undefined or a finite integer inside the reachable
// Date.UTC-normalisation envelope (see DUE_MIN/DUE_MAX below).
//
// Stress storm: deterministic engine event storm (default 100k
// handleEvent calls across Home/phi/Invoices/Calc/Bulk-slice/Queue
// engines sharing one fake clock). Hard invariants are counted as
// violations; invariants that cannot hold by design (past-due alarms
// before drain, buffered budget counters across wakes, advisory CPU
// budget, division-by-zero derived values, slice supersession) are
// measured in dedicated probes and reported as knownDeviations.
//
// Usage: npm run build && node scripts/fuzz2.mjs [--seed N]
//   [--cases N] [--parsedue N] [--stress-events N] [--out-dir DIR]
// Stdout is a single JSON document. Exit 1 iff internal errors,
// parseDue failures, integrity failures, truncated run, or hard
// stress violations were found.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------- args
function parseArgs(argv) {
  const opts = {
    seed: 20261212,
    cases: 12000,
    parsedue: 6000,
    stressEvents: 100000,
    outDir: "/tmp/still-fuzz2-failures",
    skipFuzz: false,
    skipStress: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const key = eq === -1 ? a : a.slice(0, eq);
    const val = eq === -1 ? argv[i + 1] : a.slice(eq + 1);
    const num = (k) => {
      const n = Number(val);
      if (!Number.isFinite(n) || n < 0) throw new Error(`--${k} needs a non-negative number, got '${val}'`);
      if (eq === -1) i++;
      return n;
    };
    if (key === "--seed") opts.seed = num("seed") >>> 0;
    else if (key === "--cases") opts.cases = Math.floor(num("cases"));
    else if (key === "--parsedue") opts.parsedue = Math.floor(num("parsedue"));
    else if (key === "--stress-events") opts.stressEvents = Math.floor(num("stress-events"));
    else if (key === "--out-dir") { opts.outDir = String(val); if (eq === -1) i++; }
    else if (key === "--skip-fuzz") opts.skipFuzz = true;
    else if (key === "--skip-stress") opts.skipStress = true;
    else if (key.startsWith("--")) throw new Error(`unknown option '${key}'`);
  }
  return opts;
}

let opts;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (e) {
  console.log(JSON.stringify({ error: String(e?.message ?? e), usage: "node scripts/fuzz2.mjs [--seed N] [--cases N] [--parsedue N] [--stress-events N] [--out-dir DIR] [--skip-fuzz] [--skip-stress]" }, null, 2));
  process.exit(2);
}

if (!existsSync(join(ROOT, "dist/src/parser.js"))) {
  console.log(JSON.stringify({ error: "dist/ not built", hint: "run: npm run build" }, null, 2));
  process.exit(2);
}

const { parse, ParseError } = await import("../dist/src/parser.js");
const { LexError } = await import("../dist/src/lexer.js");
const { analyze } = await import("../dist/src/checker.js");
const { compile, toActorConfig } = await import("../dist/src/compiler.js");
const { Engine: RawEngine, MemoryStore } = await import("../dist/src/runtime/engine.js");
const { parseDueText, applyParsedImpl } = await import("../dist/src/runtime/parseDue.js");
const { createDerivedImpl } = await import("../dist/src/runtime/derived.js");
const { createAggEngineImpl } = await import("../dist/src/runtime/aggregate.js");
const { phiAccrual, phiThresholds } = await import("../dist/src/runtime/phi.js");
const { createSliceImpl } = await import("../dist/src/runtime/slice.js");
class Engine extends RawEngine {
  constructor(config, store, opts = {}) {
    super(config, store, { phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl, ...opts });
  }
}

// ---------------------------------------------------------------- rng
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const deriveCaseSeed = (index, salt) => (opts.seed ^ Math.imul(index + 1, 0x9e3779b1) ^ salt) >>> 0;
const pick = (rand, arr) => arr[Math.floor(rand() * arr.length)];
const chance = (rand, p) => rand() < p;
const intBetween = (rand, lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
function shuffled(rand, arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
const finiteOrNull = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

// ------------------------------------------------------- failure saving
const startedAt = performance.now();
let savedTotal = 0;
const savedRecords = [];
const savedPerSignature = new Map();
const MAX_SAVED = 120, MAX_PER_SIG = 4;
function saveInput(kind, meta, input, ext) {
  const sig = meta.signature ?? kind;
  const perSig = savedPerSignature.get(sig) ?? 0;
  if (savedTotal >= MAX_SAVED || perSig >= MAX_PER_SIG) return null;
  mkdirSync(opts.outDir, { recursive: true });
  const slug = sig.replace(/[^A-Za-z0-9]+/g, "_").slice(0, 48);
  const file = `${kind}-${slug}-idx${meta.index}-seed${meta.seed}${ext}`;
  writeFileSync(join(opts.outDir, file), input);
  savedTotal++;
  savedPerSignature.set(sig, perSig + 1);
  savedRecords.push({ file, kind, index: meta.index, seed: meta.seed, signature: sig });
  return file;
}
function signatureFor(e) {
  const name = e?.constructor?.name ?? "Unknown";
  const msg = String(e?.message ?? e).replace(/\d+/g, "#").slice(0, 180);
  return `${name}: ${msg}`;
}

// ------------------------------------------------------------- corpus
const exampleFiles = readdirSync(join(ROOT, "examples")).filter((f) => f.endsWith(".still")).sort();
const exampleSources = exampleFiles.map((f) => ({ file: f, text: readFileSync(join(ROOT, "examples", f), "utf8") }));

const FRAGMENTS = [
  "actor", "Home", "Worker", "{", "}", "->", "-->", "10m", "0s", "1s", "3d", "/*", "*/", "//x\n",
  '"', "\\", "((((", "))))", "state", "derived", "budget", "cpu", "8ms", "writes", "requests",
  "neurons", "/day", "expect", "suspect", "phi", "1.0", "3.0", "every", "else", "alert", "after",
  "escalate", "[owner]", "remind", "[due-3d, due]", "until", "proof(receipt matches amount)",
  "ping", "email", "queue", "JOBS", "uses", "kv", "CACHE", "workflow", "slice", "via", "run processLine",
  "parse-due", "mark paid", "state.x = 1", "state.lastSeen = now()", "=", ";", ",", ":", ".",
  "999999999999999999999", "18446744073709551616", "9999999999", "\0", "é", "😀", "￿",
  "area", "quorum", "3", "true", "false", "now()", "Number", "Time", "Bool", "String", "Int",
];
const RANDOM_CHARS = ["a", "Z", "0", "9", "{", "}", '"', "\\", "/", "*", "-", ">", " ", "\n", "\0", "é", "€", "😀", "(", ")", "[", "]", ";", "=", "_"];

function mutateCorpus(rand, baseText) {
  let s = baseText;
  const mutations = 1 + Math.floor(rand() ** 1.5 * 6);
  for (let m = 0; m < mutations; m++) {
    if (chance(rand, 0.42) && s.length > 4) {
      // token-ish mutation: replace/delete/duplicate/insert around a non-space chunk
      const chunks = s.match(/"[^"\n]*"|\s+|\S+/g);
      if (chunks && chunks.length > 3) {
        let idx = Math.floor(rand() * chunks.length);
        for (let t = 0; t < 4 && /^\s+$/.test(chunks[idx]); t++) idx = Math.floor(rand() * chunks.length);
        const op = rand();
        if (op < 0.4) chunks[idx] = pick(rand, FRAGMENTS);
        else if (op < 0.65) chunks.splice(idx, 1);
        else if (op < 0.85) chunks.splice(idx, 0, chunks[idx]);
        else chunks.splice(idx, 0, pick(rand, FRAGMENTS));
        s = chunks.join("");
        continue;
      }
    }
    const pos = Math.floor(rand() * (s.length + 1));
    const op = rand();
    if (op < 0.34) s = s.slice(0, pos) + pick(rand, FRAGMENTS) + s.slice(pos);
    else if (op < 0.55 && s.length > 2) {
      const len = intBetween(rand, 1, Math.min(14, s.length));
      s = s.slice(0, pos) + s.slice(Math.min(s.length, pos + len));
    } else if (op < 0.72 && s.length > 2) {
      const len = intBetween(rand, 1, Math.min(20, s.length));
      const span = s.slice(pos, pos + len);
      const at = Math.floor(rand() * (s.length + 1));
      s = s.slice(0, at) + span + s.slice(at);
    } else if (op < 0.9) {
      s = s.slice(0, pos) + String.fromCharCode(Math.floor(rand() * 0x2fff)) + s.slice(pos);
    } else {
      s = s.slice(0, pos) + pick(rand, RANDOM_CHARS) + s.slice(pos + (s.length > pos ? 1 : 0));
    }
  }
  if (chance(rand, 0.03) && s.length > 8) s = s.slice(0, Math.floor(rand() * s.length));
  if (s.length > 90000) s = s.slice(0, 90000);
  return s;
}

// ------------------------------------------------------- structured gen
const IDENT_POOL = ["Alpha", "Beta", "Home", "Worker", "Bulk", "Probe", "x", "y", "jobs", "paid", "due", "amount", "lastSeen", "price", "qty", "other", "ping", "email", "tick", "owner", "neighbour", "JOBS", "CACHE", "MIGRATE", "FILES", "DB", "METRICS", "p1", "q2", "_u", "A0", "processLine", "probe", "ingest"];
const KEYWORD_POOL = ["actor", "state", "on", "expect", "budget", "derived", "slice", "uses", "area", "now", "true", "spite"];
function genIdent(rand) {
  if (chance(rand, 0.07)) return pick(rand, KEYWORD_POOL);
  return pick(rand, IDENT_POOL);
}
function genNumText(rand) {
  const r = rand();
  if (r < 0.55) return String(intBetween(rand, 0, 200));
  if (r < 0.65) return "0";
  if (r < 0.75) return String(intBetween(rand, 0, 100000));
  if (r < 0.85) return "999999999999999999999";
  if (r < 0.9) return "18446744073709551616";
  if (r < 0.93) return String(intBetween(rand, 0, 9));
  return "9".repeat(intBetween(rand, 320, 420)); // >309 digits: Number() -> Infinity
}
function genDurationText(rand) {
  const r = rand();
  if (r < 0.6) return pick(rand, ["1s", "2s", "10s", "1m", "3m", "10m", "1h", "1d", "3d", "7d", "30d"]);
  if (r < 0.68) return "0s";
  if (r < 0.8) return `${intBetween(rand, 0, 9999)}${pick(rand, ["s", "m", "h", "d"])}`;
  if (r < 0.9) return `${"9".repeat(intBetween(rand, 15, 25))}d`;
  if (r < 0.95) return `${intBetween(rand, 0, 100)}x`; // invalid suffix -> number + ident
  return `${"9".repeat(intBetween(rand, 320, 400))}s`; // duration overflows to Infinity ms
}
function genPrimary(rand, refs) {
  const r = rand();
  if (r < 0.42 && refs.length) return chance(rand, 0.8) ? pick(rand, refs) : genIdent(rand);
  if (r < 0.58) return chance(rand, 0.85) ? genNumText(rand) : `-${intBetween(rand, 0, 100)}`;
  if (r < 0.66) return chance(rand, 0.8) ? genDurationText(rand) : "1m";
  if (r < 0.73) return chance(rand, 0.85) ? "now()" : "now";
  if (r < 0.79) return chance(rand, 0.7) ? '"hi"' : pick(rand, ["true", "false"]);
  if (r < 0.86) return genIdent(rand);
  return String(intBetween(rand, 0, 5));
}
function genExpr(rand, refs, depth) {
  if (depth <= 0 || chance(rand, 0.4)) return genPrimary(rand, refs);
  const left = genExpr(rand, refs, depth - 1);
  const right = genExpr(rand, refs, depth - 1);
  const s = `${left} ${pick(rand, ["+", "-", "*", "/", "+-", ""])} ${right}`.replace(/\s\s+/g, " ");
  return chance(rand, 0.25) ? `(${s})` : s;
}
function genNumForBudget(rand, kind) {
  let n = genNumText(rand);
  if (chance(rand, 0.06)) n = n.replace(/\d+$/, "0");
  if (kind === "cpu") return chance(rand, 0.06) ? `cpu ${n}` : `cpu ${n}ms`;
  if (kind === "neurons") return `neurons ${n}`;
  return chance(rand, 0.06) ? `${kind} ${n}` : `${kind} ${n}/day`;
}
function genBudgetLine(rand) {
  const kinds = shuffled(rand, ["cpu", "writes", "requests", "neurons"]).filter(
    (k, i, a) => k === "cpu" ? chance(rand, 0.85) : chance(rand, 0.55),
  );
  const items = (kinds.length ? kinds : ["cpu"]).map((k) => genNumForBudget(rand, k));
  if (chance(rand, 0.1) && items.length) items.push(genNumForBudget(rand, pick(rand, kinds.length ? kinds : ["cpu"])));
  const sep = chance(rand, 0.06) ? " " : ", ";
  return `budget ${items.join(sep)}${chance(rand, 0.7) ? ";" : ""}`;
}
function genLiteral(rand, intendedType) {
  const byType = {
    Number: () => chance(rand, 0.15) ? `-${intBetween(rand, 0, 100)}` : chance(rand, 0.2) ? genDurationText(rand).replace(/[a-z]$/, "") : genNumText(rand),
    Time: () => chance(rand, 0.3) ? genDurationText(rand) : genNumText(rand),
    String: () => chance(rand, 0.1) ? '"unterminated' : pick(rand, ['""', '"abc"', '"a\\"b"', '"x y"']),
    Bool: () => pick(rand, ["true", "false", "true", "false", "1", '"yes"']),
  };
  if (chance(rand, 0.72)) return byType[intendedType]();
  const other = pick(rand, ["Number", "Time", "String", "Bool"].filter((t) => t !== intendedType));
  return byType[other]();
}
function genStateLine(rand, field) {
  const type = chance(rand, 0.88) ? field.type : pick(rand, ["Int", "string", "number", "Numberr", "BOOL", field.type.toLowerCase()]);
  const init = chance(rand, 0.18) ? "" : ` = ${genLiteral(rand, field.type)}`;
  const colon = chance(rand, 0.05) ? " " : ":";
  return `state ${field.name}${colon} ${type}${init}${chance(rand, 0.6) ? ";" : ""}`;
}
function genAction(rand, ctx) {
  const fields = ctx.states;
  const fld = () => (fields.length && chance(rand, 0.85) ? pick(rand, fields).name : genIdent(rand));
  const refs = ctx.numericRefs();
  const r = rand();
  if (r < 0.3) return `state.${fld()} = ${chance(rand, 0.75) ? genExpr(rand, refs, 2) : "now()"}`;
  if (r < 0.38) return `state.${fld()} = now()`;
  if (r < 0.46) return `mark ${fld()}`;
  if (r < 0.56) return chance(rand, 0.85) ? "parse-due" : pick(rand, ["parse - due", "parse-duee", "parseDue", "parse"]);
  if (r < 0.66) return chance(rand, 0.9) ? `alert ${chance(rand, 0.8) ? '"msg"' : ""}`.trim() : "alert 'x'";
  if (r < 0.74) return `log ${chance(rand, 0.85) ? '"note"' : "note"}`;
  if (r < 0.84) return `run ${genIdent(rand)}`;
  if (r < 0.95) {
    const chunk = chance(rand, 0.08) ? "0" : String(intBetween(rand, 1, 500));
    const via = chance(rand, 0.25) ? (chance(rand, 0.85) ? " via workflow" : " via junk") : "";
    return `slice ${chunk} run ${genIdent(rand)}${via}`;
  }
  return pick(rand, ["frobnicate", "state = 1", "ping", 'log "x"']);
}
function genHandler(rand, ctx, intended) {
  const trigger = chance(rand, 0.88) ? intended.trigger : genIdent(rand);
  let arg = "";
  if (intended.arg || chance(rand, 0.18)) arg = `(${intended.arg ?? pick(rand, ["e", "JOBS", "job1", genIdent(rand)])})`;
  if (chance(rand, 0.04)) arg = "()";
  if (chance(rand, 0.03)) arg = `(${intended.arg ?? "e"}`;
  const actions = intended.actions.map((a) => (chance(rand, 0.86) ? a : genAction(rand, ctx)));
  if (chance(rand, 0.1)) actions.push(genAction(rand, ctx));
  const arrow = chance(rand, 0.95) ? "->" : pick(rand, ["-->", "=>", ">"]);
  return `on ${trigger}${arg} ${arrow} ${actions.filter(Boolean).join("; ")}${chance(rand, 0.3) ? ";" : ""}`;
}
function genExpectInterval(rand, ctx) {
  const ev = ctx.fedTriggers.length && chance(rand, 0.85) ? pick(rand, ctx.fedTriggers) : genIdent(rand);
  const every = chance(rand, 0.85) ? pick(rand, ["1s", "1m", "10m", "1h"]) : genDurationText(rand);
  const esc = chance(rand, 0.75) ? ` escalate [${["owner", "neighbour", genIdent(rand)].slice(0, intBetween(rand, 1, 3)).join(", ")}]` : chance(rand, 0.4) ? " escalate []" : "";
  const form = rand();
  let tail;
  if (form < 0.5) tail = `alert after ${chance(rand, 0.85) ? pick(rand, ["2s", "10m", "1h"]) : genDurationText(rand)}`;
  else if (form < 0.72) tail = `suspect after ${genDurationText(rand)} alert after ${genDurationText(rand)}`;
  else {
    const dec = () => chance(rand, 0.8) ? pick(rand, ["1.0", "0.5", "3.0", "2.25", "0", "1", "99.99"]) : genNumText(rand);
    tail = `suspect phi ${dec()} alert phi ${dec()}`;
  }
  const elseKw = chance(rand, 0.95) ? "else" : "";
  return `expect ${ev} every ${every} ${elseKw} ${tail}${esc}${chance(rand, 0.5) ? ";" : ""}`;
}
function genExpectDeadline(rand, ctx) {
  const cond = ctx.states.some((s) => s.name === "paid") && chance(rand, 0.85) ? "paid" : chance(rand, 0.5) ? pick(rand, ctx.states.map((s) => s.name)) : genIdent(rand);
  const by = ctx.states.some((s) => s.name === "due") && chance(rand, 0.85) ? "due" : pick(rand, [...ctx.states.map((s) => s.name), genIdent(rand)]);
  const offs = ["due-3d", "due", "due+7d"].filter(() => chance(rand, 0.8));
  const list = (offs.length ? offs : ["due"]).map((o) => (chance(rand, 0.85) ? o : o.replace("due", pick(rand, ["due", by, "deadline", genIdent(rand)])))).join(", ");
  const proof = chance(rand, 0.6)
    ? ` until proof(${chance(rand, 0.85) ? "receipt matches amount" : pick(rand, ["", "x 1 $2", "a) b", "receipt matches amount"])})`
    : chance(rand, 0.1) ? " until proof(receipt matches amount" : "";
  return `expect ${cond} by ${by} else remind [${list}]${proof}${chance(rand, 0.5) ? ";" : ""}`;
}
function genUsesLine(rand, archetype) {
  let pairs = [];
  if (archetype === "queue") pairs = [["queue", "JOBS"]];
  else if (archetype === "bindings") pairs = [["kv", "CACHE"], ["r2", "FILES"], ["d1", "DB"], ["queue", "JOBS"], ["analytics", "METRICS"], ["vectorize", "INDEX"], ["hyperdrive", "PG"], ["workflow", "MIGRATE"]].filter(() => chance(rand, 0.6));
  if (!pairs.length) pairs = [["kv", "CACHE"], ["queue", "JOBS"]].filter(() => chance(rand, 0.7));
  if (!pairs.length) pairs = [["kv", "CACHE"]];
  const text = pairs.map(([k, n]) => {
    const kind = chance(rand, 0.9) ? k : pick(rand, [k.toUpperCase(), "s3", "KV", genIdent(rand)]);
    const name = chance(rand, 0.88) ? n : pick(rand, [n.toLowerCase(), "cache", genIdent(rand), n]);
    return `${kind} ${name}`;
  }).join(", ");
  return `uses ${text}${chance(rand, 0.7) ? ";" : ""}`;
}
function genActor(rand, usedNames) {
  const archetype = pick(rand, ["interval", "interval", "deadline", "derived", "slice", "queue", "bindings", "mixed", "mixed", "junk"]);
  const name = chance(rand, 0.75) && !usedNames.has("Home") ? "Home" : genIdent(rand);
  usedNames.add(name);
  const ctx = {
    states: [], derivedNames: [], fedTriggers: [],
    numericRefs() {
      return [...this.states.filter((s) => s.type === "Number" || s.type === "Time").map((s) => s.name), ...this.derivedNames];
    },
  };
  const addState = (n, t) => { if (!ctx.states.some((s) => s.name === n)) ctx.states.push({ name: n, type: t }); };
  if (archetype === "interval" || chance(rand, 0.5)) addState("lastSeen", "Time");
  if (archetype === "deadline") { addState("amount", "Number"); addState("due", "Time"); addState("paid", "Bool"); }
  if (archetype === "derived") { addState("price", "Number"); addState("qty", "Number"); addState("other", "Number"); }
  if (archetype === "queue") addState("jobs", "Number");
  if (archetype === "bindings") addState("seen", "Number");
  if (archetype === "slice") { /* Bulk has no state */ }
  if (chance(rand, 0.45)) addState("amount", "Number");
  if (chance(rand, 0.45)) addState("due", "Time");
  if (chance(rand, 0.45)) addState("paid", "Bool");
  for (let i = 0, n = intBetween(rand, 0, 3); i < n; i++) addState(pick(rand, IDENT_POOL), pick(rand, ["Number", "Time", "String", "Bool"]));
  if (archetype === "derived") { addState("price", "Number"); addState("qty", "Number"); }

  const lines = [`actor ${name} {`];
  if (chance(rand, 0.16)) lines.push(`area quorum ${chance(rand, 0.8) ? intBetween(rand, 1, 5) : pick(rand, ["0", "999999999999999999999"])}${chance(rand, 0.7) ? ";" : ""}`);
  if (chance(rand, 0.06)) lines.push(`area quorum 2;`);
  if (chance(rand, 0.92)) lines.push(genBudgetLine(rand));
  if (chance(rand, 0.05)) lines.push(genBudgetLine(rand));
  if (archetype === "queue" || archetype === "bindings" || chance(rand, 0.22)) lines.push(genUsesLine(rand, archetype));
  for (const s of ctx.states) lines.push(genStateLine(rand, s));
  if (chance(rand, 0.08) && ctx.states.length) lines.push(genStateLine(rand, pick(rand, ctx.states)));

  const nDerived = archetype === "derived" ? intBetween(rand, 1, 3) : chance(rand, 0.3) ? intBetween(rand, 1, 2) : 0;
  for (let i = 0; i < nDerived; i++) {
    const dname = chance(rand, 0.8) ? pick(rand, ["total", "grand", "score", `d${i}`, `derived${i}`]) : genIdent(rand);
    const refs = ctx.numericRefs();
    if (archetype === "derived" && i === 0) lines.push(`derived ${dname}: Number = price * qty + 1;`);
    else lines.push(`derived ${dname}: ${chance(rand, 0.92) ? "Number" : pick(rand, ["Int", "String"])} = ${genExpr(rand, refs, 3)};`);
    ctx.derivedNames.push(dname);
  }

  const handlers = [];
  const has = (n) => ctx.states.some((s) => s.name === n);
  if (has("lastSeen")) handlers.push({ trigger: "ping", arg: null, actions: ["state.lastSeen = now()"] });
  if (has("amount") && has("due")) handlers.push({ trigger: "email", arg: "e", actions: ["parse-due"] });
  if (archetype === "slice") handlers.push({ trigger: "email", arg: "e", actions: [`slice ${pick(rand, ["1", "100", "100"])} run processLine${chance(rand, 0.25) ? " via workflow" : ""}`] });
  if (archetype === "queue" && has("jobs")) handlers.push({ trigger: "queue", arg: "JOBS", actions: ["state.jobs = jobs + 1"] });
  if (has("price")) handlers.push({ trigger: "tick", arg: null, actions: [`state.price = ${intBetween(rand, 1, 50)}`] });
  if (has("paid")) handlers.push({ trigger: "receipt", arg: null, actions: ["mark paid"] });
  if (has("seen")) handlers.push({ trigger: "ping", arg: null, actions: ["state.seen = seen + 1"] });
  if (archetype === "bindings") handlers.push({ trigger: "email", arg: "e", actions: ["run ingest"] });
  if (!handlers.length) handlers.push({ trigger: pick(rand, ["ping", "tick", "fetch"]), arg: null, actions: [genAction(rand, ctx)] });
  const nHandlers = intBetween(rand, 1, Math.min(4, handlers.length + 1));
  const chosen = shuffled(rand, handlers).slice(0, Math.max(1, nHandlers));
  for (const h of chosen) { lines.push(genHandler(rand, ctx, h)); ctx.fedTriggers.push(h.trigger); }
  if (chance(rand, 0.12)) lines.push(genHandler(rand, ctx, { trigger: genIdent(rand), arg: null, actions: [genAction(rand, ctx)] }));

  const expects = [];
  if (ctx.fedTriggers.includes("ping")) expects.push(() => genExpectInterval(rand, ctx));
  if (has("paid") && has("due")) expects.push(() => genExpectDeadline(rand, ctx));
  if (!expects.length && chance(rand, 0.5)) expects.push(() => (chance(rand, 0.5) ? genExpectInterval(rand, ctx) : genExpectDeadline(rand, ctx)));
  for (const make of expects.filter(() => chance(rand, 0.9))) lines.push(make());
  if (chance(rand, 0.08)) lines.push(chance(rand, 0.5) ? genExpectInterval(rand, ctx) : genExpectDeadline(rand, ctx));

  if (!chance(rand, 0.04)) lines.push("}");
  if (chance(rand, 0.03)) lines.push("}");
  return lines.join("\n");
}
function genStructured(rand) {
  const special = rand();
  if (special < 0.012) {
    const terms = pick(rand, [200, 1000, 5000, 12000, 25000, 40000]);
    const expr = Array.from({ length: terms }, (_, i) => (i % 997 === 0 ? "x" : "1")).join("+");
    return `actor A {\n budget cpu 8ms;\n state x: Number = 1;\n derived y: Number = ${expr};\n on ping -> state.x = 1;\n}`;
  }
  if (special < 0.022) {
    const n = pick(rand, [100, 1000, 5000, 12000]);
    const lines = ["actor A {", " budget cpu 8ms;", " state x: Number = 1;"];
    for (let i = 0; i < n; i++) lines.push(` derived d${i}: Number = ${i === 0 ? "x" : `d${i - 1}`} + 1;`);
    lines.push(" on ping -> state.x = 1;", "}");
    return lines.join("\n");
  }
  if (special < 0.03) {
    const n = pick(rand, [20, 100, 500, 1200]);
    return Array.from({ length: n }, (_, i) => `actor A${chance(rand, 0.15) ? 0 : i} {\n budget cpu 8ms;\n state x: Number = 0;\n on ping -> state.x = 1;\n}`).join("\n");
  }
  if (special < 0.038) {
    const depth = pick(rand, [50, 199, 200, 201, 300]);
    return `actor A {\n budget cpu 8ms;\n state x: Number = 1;\n derived y: Number = ${"(".repeat(depth)}x + 1${")".repeat(depth)};\n on ping -> state.x = 1;\n}`;
  }
  if (special < 0.046) {
    // Targeted probe: string/bool literals inside a derived expression.
    // analyze() rejects these; compile()'s toRuntimeExpr throws a plain
    // Error for them (not ParseError/LexError).
    const expr = pick(rand, ['"hi"', "true", 'x + "hi"', '"hi" + x', "false", "x * true"]);
    return `actor A {\n budget cpu 8ms;\n state x: Number = 1;\n derived y: Number = ${expr};\n on ping -> state.x = 1;\n}`;
  }
  const nActors = rand() < 0.14 ? 2 : 1;
  const used = new Set();
  let s = Array.from({ length: nActors }, () => genActor(rand, used)).join("\n");
  if (chance(rand, 0.03)) s += "\n" + pick(rand, FRAGMENTS);
  if (chance(rand, 0.03)) s = "//lead comment\n" + s;
  return s;
}

// ------------------------------------------------- non-finite detector
function countNonFiniteProgram(program) {
  let count = 0;
  const num = (v) => { if (typeof v === "number" && !Number.isFinite(v)) count++; };
  const walkExpr = (expr) => {
    const stack = [expr];
    while (stack.length) {
      const e = stack.pop();
      if (!e) continue;
      if (e.kind === "number") num(e.value);
      else if (e.kind === "bin") stack.push(e.left, e.right);
    }
  };
  for (const actor of program.actors) {
    for (const v of Object.values(actor.budget)) num(v);
    num(actor.areaQuorum);
    for (const s of actor.states) num(s.initial);
    for (const d of actor.derived) walkExpr(d.expr);
    for (const h of actor.handlers) for (const a of h.actions) {
      if (a.kind === "slice") num(a.chunkSize);
      if (a.kind === "set") walkExpr(a.expr);
    }
    for (const e of actor.expectations) {
      if (e.kind === "interval") {
        num(e.everyMs); num(e.afterMs); num(e.suspectAfterMs);
        if (e.phi) { num(e.phi.suspectPhi); num(e.phi.alertPhi); }
      } else for (const r of e.reminders) num(r.offsetMs);
    }
  }
  return count;
}

// ---------------------------------------------------------- source fuzz
function blankAgg() {
  return { cases: 0, compiledClean: 0, compiledWithCheckerErrors: 0, cleanParseLexFailures: 0, lexErrors: 0, parseErrors: 0, internalErrors: 0, acceptedNonFinite: 0, checkerErrors: 0, checkerWarnings: 0, slowCasesOver1s: 0 };
}
function runSourceFuzz() {
  const requested = opts.skipFuzz ? 0 : opts.cases;
  const byMode = { corpus: blankAgg(), structured: blankAgg() };
  const bySource = {};
  for (const f of exampleFiles) bySource[f] = { cases: 0, compiledClean: 0, compiledWithCheckerErrors: 0, cleanParseLexFailures: 0, internalErrors: 0, acceptedNonFinite: 0 };
  const sigMap = new Map();
  const failingSeeds = [];
  let truncated = false;
  let slowest = { ms: 0, index: -1, mode: null };

  for (let i = 0; i < requested; i++) {
    if (i % 256 === 0 && performance.now() - startedAt > 45000) { truncated = true; break; }
    const seed = deriveCaseSeed(i, 0xc0ffee);
    const rand = mulberry32(seed);
    const mode = chance(rand, 0.58) ? "corpus" : "structured";
    let input, sourceFile = null;
    if (mode === "corpus") {
      const src = pick(rand, exampleSources);
      sourceFile = src.file;
      input = mutateCorpus(rand, src.text);
    } else {
      input = genStructured(rand);
    }
    const agg = byMode[mode];
    agg.cases++;
    const srcAgg = sourceFile ? bySource[sourceFile] : null;
    if (srcAgg) srcAgg.cases++;

    const t0 = performance.now();
    let program = null, diags = null, thrown = null, stage = "parse";
    try { program = parse(input); } catch (e) { thrown = e; }
    if (program && !thrown) {
      stage = "analyze";
      try { diags = analyze(program); } catch (e) { thrown = e; }
    }
    if (program && diags && !thrown) {
      stage = "compile";
      try { compile(program); } catch (e) { thrown = e; }
    }
    const ms = performance.now() - t0;
    if (ms > slowest.ms) slowest = { ms: Math.round(ms * 10) / 10, index: i, mode };
    if (ms > 1000) agg.slowCasesOver1s++;

    if (diags) {
      agg.checkerErrors += diags.filter((d) => d.severity === "error").length;
      agg.checkerWarnings += diags.filter((d) => d.severity === "warning").length;
    }

    if (!thrown) {
      const nonFinite = countNonFiniteProgram(program);
      const errCount = diags ? diags.filter((d) => d.severity === "error").length : 0;
      if (nonFinite > 0) {
        agg.acceptedNonFinite++;
        if (srcAgg) srcAgg.acceptedNonFinite++;
        const signature = `AcceptedNonFinite(${nonFinite} values in program)`;
        const saved = saveInput("nonfinite", { index: i, seed, signature }, input, ".still");
        failingSeeds.push({ index: i, seed, mode, sourceFile, stage: "compile-accepted", signature, nonFiniteValues: nonFinite, checkerErrors: errCount, savedFile: saved });
        const prev = sigMap.get(signature) ?? { signature, count: 0, firstIndex: i, firstSeed: seed, firstSavedFile: saved };
        prev.count++; sigMap.set(signature, prev);
      } else if (errCount > 0) {
        agg.compiledWithCheckerErrors++;
        if (srcAgg) srcAgg.compiledWithCheckerErrors++;
      } else {
        agg.compiledClean++;
        if (srcAgg) srcAgg.compiledClean++;
      }
    } else {
      const name = thrown?.constructor?.name ?? "Unknown";
      if (name === "ParseError" || name === "LexError") {
        agg.cleanParseLexFailures++;
        if (name === "LexError") agg.lexErrors++; else agg.parseErrors++;
        if (srcAgg) srcAgg.cleanParseLexFailures++;
      } else {
        agg.internalErrors++;
        if (srcAgg) srcAgg.internalErrors++;
        const signature = signatureFor(thrown);
        const meta = { index: i, seed, signature };
        const saved = saveInput("internal", meta, input, ".still");
        const rec = {
          index: i, seed, mode, sourceFile, stage,
          errorName: name, message: String(thrown?.message ?? thrown).slice(0, 180),
          signature, checkerErrorsAtCompile: stage === "compile" && diags ? diags.filter((d) => d.severity === "error").length : null,
          savedFile: saved,
        };
        if (failingSeeds.length < 200) failingSeeds.push(rec);
        const prev = sigMap.get(signature) ?? { signature, count: 0, firstIndex: i, firstSeed: seed, firstSavedFile: saved, example: rec };
        prev.count++; sigMap.set(signature, prev);
      }
    }
  }
  const totals = blankAgg();
  for (const m of Object.values(byMode)) for (const k of Object.keys(totals)) totals[k] += m[k];
  return {
    requested, truncated, totals, byMode, bySourceFile: bySource,
    internalBySignature: [...sigMap.values()].sort((a, b) => b.count - a.count),
    failingSeeds,
    slowestCase: slowest,
  };
}

// -------------------------------------------------------- parseDue fuzz
// Reachable envelope: Date.UTC maps years 0-99 to 1900-1999, while
// 100-9999 are literal, so the minimum reachable value comes from a
// literal year-100 date rolled back by month 00 / day 00.
const DUE_MIN = Date.UTC(100, -1, 0);
const DUE_MAX = Date.UTC(9999, 98, 99);
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const EDGE_STRINGS = [
  "", " ", "$0", "$0.00", "total 0", "USD 0.01 due 2026-01-01", "$999999999999999999999999999999999999999999",
  `$${"9".repeat(400)}.00`, `total ${"9".repeat(5000)}`, "a".repeat(21000) + " $5.00 2026-01-01",
  "9999-99-99", "0000-00-00", "2026-13-45", "2026-00-00", "99/99/9999", "00/00/0000", "31/04/2026",
  "January 99, 9999", "99 January 0000", "February 30, 2026", "1 Smarch 2026", "2026-2-3",
  "$1,2,3.45", "$,12.34", "€12.34 due 05 January 2027", "£0.5 due January 5, 2027",
  "\0$5.00\0 2026-01-01", "amount due: 42", "balance EUR 7,890.12", "Invoice total $100.00 due 2026-01-02",
  "Payment received $100.00", "$100.00$200.00 2026-01-01 2027-02-02", "due ".repeat(500) + "2026-01-01",
  "January ".repeat(300) + "5, 2027", "9".repeat(30000), "$" + "9".repeat(290) + ".99",
  "sum 12,34 due 12/31/2026", "total: $1,000,000.00 on 2026-12-31", "no amounts at all here",
  "2026-01-01", "31 December 9999", "December 31, 9999",
];
function genStructuredDue(rand) {
  const amt = () => {
    const r = rand();
    if (r < 0.5) return `${intBetween(rand, 0, 100000)}.${String(intBetween(rand, 0, 99)).padStart(2, "0")}`;
    if (r < 0.65) return `${intBetween(rand, 0, 999)},${String(intBetween(rand, 100, 999))}`;
    if (r < 0.75) return String(intBetween(rand, 0, 10 ** 9));
    if (r < 0.82) return "0.00";
    if (r < 0.9) return `${intBetween(rand, 0, 9)}${"9".repeat(intBetween(rand, 10, 60))}`;
    return "9".repeat(intBetween(rand, 300, 500));
  };
  const amountPiece = pick(rand, [`$${amt()}`, `€${amt()}`, `£${amt()}`, `USD ${amt()}`, `EUR ${amt()}`, `GBP ${amt()}`, `total $${amt()}`, `amount due ${amt()}`, `balance ${amt()}`, `${amt()}`]);
  const yr = () => pick(rand, ["2026", "2027", "1999", "0000", "9999", "0999", String(intBetween(rand, 0, 9999)).padStart(4, "0")]);
  const mo = () => pick(rand, ["01", "06", "12", "00", "13", "99", String(intBetween(rand, 0, 20)).padStart(2, "0")]);
  const dy = () => pick(rand, ["01", "15", "28", "31", "00", "32", "99", String(intBetween(rand, 0, 40)).padStart(2, "0")]);
  const datePiece = pick(rand, [
    `${yr()}-${mo()}-${dy()}`, `${dy()}/${mo()}/${yr()}`, `${intBetween(rand, 0, 99)} ${pick(rand, MONTHS)} ${yr()}`,
    `${pick(rand, MONTHS)} ${intBetween(rand, 0, 99)}, ${yr()}`, `${pick(rand, MONTHS)} ${intBetween(rand, 1, 28)} ${yr()}`,
  ]);
  const filler = pick(rand, ["Invoice", "Payment received", "please remit", "receipt", "Your bill:", ""]);
  const pieces = shuffled(rand, [filler, amountPiece, datePiece, pick(rand, ["thanks", "ref 42", "%%", ""])]);
  return pieces.filter(Boolean).join(pick(rand, [" ", " ", "\n", " | ", ": "]));
}
const DUE_BYTE_POOL = [..."abcXYZ0123456789.,/-$€£¥: \n\t\"'\\()[]\0", "USD", "EUR", "total", "due", "January", "2026", "amount", "é", "😀"];
function genRandomDueText(rand) {
  const r = rand();
  const len = r < 0.7 ? intBetween(rand, 0, 200) : r < 0.9 ? intBetween(rand, 201, 2000) : r < 0.98 ? intBetween(rand, 2001, 8000) : intBetween(rand, 8001, 26000);
  let s = "";
  while (s.length < len) s += pick(rand, DUE_BYTE_POOL);
  return s.slice(0, len);
}
function genParseDueCase(rand, idx) {
  if (idx < EDGE_STRINGS.length) return EDGE_STRINGS[idx];
  const r = rand();
  if (r < 0.45) return genStructuredDue(rand);
  if (r < 0.78) return genRandomDueText(rand);
  let s = genStructuredDue(rand);
  const muts = intBetween(rand, 1, 8);
  for (let m = 0; m < muts && s.length; m++) {
    const pos = Math.floor(rand() * (s.length + 1));
    const op = rand();
    if (op < 0.4) s = s.slice(0, pos) + pick(rand, DUE_BYTE_POOL) + s.slice(pos);
    else if (op < 0.7) s = s.slice(0, pos) + s.slice(pos + 1);
    else s = s.slice(0, pos) + pick(rand, RANDOM_CHARS) + s.slice(pos);
  }
  return s;
}
function runParseDueFuzz() {
  const requested = opts.skipFuzz ? 0 : opts.parsedue;
  const out = {
    requested, cases: 0, failures: 0, truncated: false,
    withAmount: 0, withDue: 0, withBoth: 0, withNeither: 0,
    amountZero: 0, amountOver1e12: 0, dueYearBeyond9999: 0, dueBeforeEpoch: 0,
    failureSeeds: [],
  };
  for (let i = 0; i < requested; i++) {
    if (i % 512 === 0 && i > 0 && performance.now() - startedAt > 45000) { out.truncated = true; break; }
    const seed = deriveCaseSeed(i, 0xd0e5);
    const rand = mulberry32(seed);
    const text = genParseDueCase(rand, i);
    out.cases++;
    let problems = [];
    let r;
    try { r = parseDueText(text); } catch (e) { problems = [`threw ${e?.constructor?.name}: ${String(e?.message ?? e).slice(0, 120)}`]; }
    if (!problems.length) {
      if (r === null || typeof r !== "object" || Array.isArray(r)) problems.push("result is not a plain object");
      else {
        for (const k of Object.keys(r)) if (k !== "amount" && k !== "dueMs") problems.push(`unexpected key '${k}'`);
        if (r.amount !== undefined) {
          out.withAmount++;
          if (typeof r.amount !== "number" || !Number.isFinite(r.amount) || r.amount < 0) problems.push(`amount out of sane range: ${String(r.amount)}`);
          else {
            if (r.amount === 0) out.amountZero++;
            if (r.amount > 1e12) out.amountOver1e12++;
          }
        }
        if (r.dueMs !== undefined) {
          out.withDue++;
          if (typeof r.dueMs !== "number" || !Number.isFinite(r.dueMs) || !Number.isInteger(r.dueMs) || r.dueMs < DUE_MIN || r.dueMs > DUE_MAX) problems.push(`dueMs out of sane range: ${String(r.dueMs)}`);
          else {
            const y = new Date(r.dueMs).getUTCFullYear();
            if (y > 9999) out.dueYearBeyond9999++;
            if (r.dueMs < 0) out.dueBeforeEpoch++;
          }
        }
        if (r.amount !== undefined && r.dueMs !== undefined) out.withBoth++;
        if (r.amount === undefined && r.dueMs === undefined) out.withNeither++;
      }
    }
    if (problems.length) {
      out.failures++;
      const signature = `ParseDueText: ${problems.join("; ")}`.replace(/\d+/g, "#").slice(0, 160);
      const saved = saveInput("parsedue", { index: i, seed, signature }, text, ".txt");
      if (out.failureSeeds.length < 50) out.failureSeeds.push({ index: i, seed, problems, savedFile: saved });
    }
  }
  return out;
}

// ---------------------------------------------------------------- stress
const DAY_MS = 86400000;
function snapshotState(state) {
  const out = {};
  for (const [k, v] of Object.entries(state)) out[k] = typeof v === "number" && !Number.isFinite(v) ? String(v) : v;
  return out;
}
function runStress() {
  const target = opts.stressEvents;
  const rand = mulberry32((opts.seed ^ 0x5eed57) >>> 0);
  const T0 = Date.UTC(2026, 0, 1);
  let now = T0;

  const readExample = (f) => readFileSync(join(ROOT, "examples", f), "utf8");
  const sentinel = parse(readExample("sentinel.still"));
  const calcProg = parse(readExample("calc.still"));
  const bulkProg = parse(readExample("bulk.still"));
  const queueProg = parse(readExample("queue.still"));
  const phiProg = parse(`actor PhiHome {
  budget cpu 8ms;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else suspect phi 1.0 alert phi 3.0 escalate [owner];
}`);

  let bulkProcessed = 0, bulkItemsSent = 0, bulkPayloads = 0, bulkCompleted = 0, bulkInFlight = false, bulkDeferred = 0;
  // Exact-once + in-order slice verification in O(1) memory: hook items
  // are "<payloadId>:<index>", sent sequentially with no supersession.
  let bulkCurrentPid = 0, bulkExpectedIdx = 0, bulkOrderViolations = 0;

  const wrappers = [];
  function makeWrapper(label, kind, cfg, { cap = 1000, customAction = undefined, invoice = null } = {}) {
    const engine = new Engine(cfg, new MemoryStore(), { now: () => now, customAction, maxNotifications: cap });
    engine.init();
    const w = {
      label, kind, engine, cap, invoice,
      events: 0, ok: 0, rejected: 0, alarmCalls: 0,
      notifByKind: {}, maxNotifObserved: 0,
      dayStats: new Map(), // day -> {attempts, ok, logicalWrites}
    };
    wrappers.push(w);
    return w;
  }
  const clone = (c) => JSON.parse(JSON.stringify(c));

  const homeCfg = toActorConfig(sentinel.actors.find((a) => a.name === "Home"));
  const homeW = makeWrapper("Home", "interval", homeCfg, { cap: 250 });

  const phiCfg = toActorConfig(phiProg.actors[0]);
  phiCfg.budget = { cpuMs: 8, writesPerDay: -1, requestsPerDay: -1, neuronsPerDay: -1 };
  const phiW = makeWrapper("PhiHome", "phi", phiCfg, { cap: 250 });

  const invBaseCfg = toActorConfig(sentinel.actors.find((a) => a.name === "Invoice"));
  const invoiceWrappers = [100, 200, 300].map((amount, i) =>
    makeWrapper(`Invoice${i}`, "invoice", clone(invBaseCfg), {
      cap: 150,
      invoice: { amount, dueDays: [1, 10, 30][i], dueMs: T0 + [1, 10, 30][i] * DAY_MS, paidObserved: false },
    }),
  );

  const calcW = makeWrapper("Calc", "derived", toActorConfig(calcProg.actors[0]), { cap: 100 });
  const bulkW = makeWrapper("Bulk", "slice", toActorConfig(bulkProg.actors[0]), {
    cap: 250,
    customAction: (name, item) => {
      bulkProcessed++;
      const sep = item.indexOf(":");
      const pid = Number(item.slice(0, sep));
      const idx = Number(item.slice(sep + 1));
      if (pid !== bulkCurrentPid) { bulkCurrentPid = pid; bulkExpectedIdx = 0; }
      if (idx !== bulkExpectedIdx) { bulkOrderViolations++; bulkExpectedIdx = idx + 1; }
      else bulkExpectedIdx++;
    },
  });
  const queueW = makeWrapper("Queue", "queue", toActorConfig(queueProg.actors[0]), { cap: 100 });

  let handleEvents = 0, alarmCallsTotal = 0, rejectedRequests = 0, rejectedWrites = 0, rejectedOther = 0;
  const notifGlobal = {};
  const hard = {
    stateNonFinite: 0, stateTypeMismatch: 0, notifCap: 0, alarmNonFinite: 0,
    alarmRefinedPostDrain: 0, budgetViolationDays: 0, remindersAfterPaid: 0,
  };
  const violatedBudgetKeys = new Set();
  const examples = { naivePastAlarm: [], refinedAlarm: [], stateNonFinite: [], notifCap: [], budget: [] };

  function observe(w, notifs) {
    for (const n of notifs ?? []) {
      w.notifByKind[n.kind] = (w.notifByKind[n.kind] ?? 0) + 1;
      notifGlobal[n.kind] = (notifGlobal[n.kind] ?? 0) + 1;
      if (w.label === "Bulk" && n.kind === "log" && typeof n.message === "string" && n.message.startsWith("slice processLine complete")) {
        bulkInFlight = false;
        bulkCompleted++;
      }
    }
  }
  function checkAlarmNaive() {
    for (const w of wrappers) {
      const t = w.engine.nextAlarmAt;
      if (t === null) continue;
      if (!Number.isFinite(t)) { hard.alarmNonFinite++; continue; }
      if (t < now) {
        w.naivePast = (w.naivePast ?? 0) + 1;
        if (examples.naivePastAlarm.length < 8) examples.naivePastAlarm.push({ label: w.label, deltaMs: Math.round(t - now), atIso: new Date(now).toISOString() });
      }
    }
  }
  function checkAlarmRefined() {
    for (const w of wrappers) {
      const t = w.engine.nextAlarmAt;
      if (t === null) continue;
      if (!Number.isFinite(t)) { hard.alarmNonFinite++; continue; }
      if (t < now) {
        hard.alarmRefinedPostDrain++;
        if (examples.refinedAlarm.length < 8) examples.refinedAlarm.push({ label: w.label, deltaMs: Math.round(t - now) });
      }
    }
  }
  function drainAlarms(maxIter = 25) {
    for (let iter = 0; iter < maxIter; iter++) {
      let progress = false;
      for (const w of wrappers) {
        if (w.engine.nextAlarmAt !== null && w.engine.nextAlarmAt <= now) {
          const wasPaid = w.invoice ? w.invoice.paidObserved : false;
          const fired = w.engine.alarm();
          w.alarmCalls++; alarmCallsTotal++; progress = true;
          observe(w, fired);
          if (wasPaid && fired.some((n) => n.kind === "remind")) hard.remindersAfterPaid++;
        }
      }
      if (!progress) break;
    }
  }
  function checkBudgets() {
    for (const w of wrappers) {
      const reqLimit = w.engine.config.budget.requestsPerDay;
      const writeLimit = w.engine.config.budget.writesPerDay;
      for (const [day, ds] of w.dayStats) {
        if (reqLimit >= 0 && ds.ok > reqLimit) {
          const k = `${w.label}:requests:${day}`;
          if (!violatedBudgetKeys.has(k)) {
            violatedBudgetKeys.add(k); hard.budgetViolationDays++;
            if (examples.budget.length < 8) examples.budget.push({ label: w.label, kind: "requests", day: new Date(day * DAY_MS).toISOString().slice(0, 10), observedOk: ds.ok, limit: reqLimit });
          }
        }
        if (writeLimit >= 0 && ds.logicalWrites > writeLimit) {
          const k = `${w.label}:writes:${day}`;
          if (!violatedBudgetKeys.has(k)) {
            violatedBudgetKeys.add(k); hard.budgetViolationDays++;
            if (examples.budget.length < 8) examples.budget.push({ label: w.label, kind: "writes", day: new Date(day * DAY_MS).toISOString().slice(0, 10), observedLogicalWrites: ds.logicalWrites, limit: writeLimit });
          }
        }
      }
    }
  }
  function checkStateCaps() {
    const typeByName = new Map();
    for (const w of wrappers) {
      for (const s of w.engine.config.states) typeByName.set(`${w.label}:${s.name}`, s.type);
      const state = w.engine.getState();
      for (const [name, v] of Object.entries(state)) {
        if (typeof v === "number" && !Number.isFinite(v)) {
          hard.stateNonFinite++;
          if (examples.stateNonFinite.length < 8) examples.stateNonFinite.push({ label: w.label, field: name, value: String(v) });
        }
        const declared = typeByName.get(`${w.label}:${name}`);
        if (declared) {
          const okType = declared === "Bool" ? typeof v === "boolean" : declared === "String" ? typeof v === "string" : typeof v === "number";
          if (!okType) hard.stateTypeMismatch++;
        }
      }
      const len = w.engine.listNotifications(w.cap + 1000).length;
      if (len > w.maxNotifObserved) w.maxNotifObserved = len;
      if (len > w.cap) {
        hard.notifCap++;
        if (examples.notifCap.length < 8) examples.notifCap.push({ label: w.label, len, cap: w.cap });
      }
      for (const v of Object.values(w.engine.stats)) if (!Number.isFinite(v)) hard.stateNonFinite++;
    }
    checkBudgets();
  }
  function doEvent(w, trigger, payload = "") {
    const day = Math.floor(now / DAY_MS);
    let ds = w.dayStats.get(day);
    if (!ds) { ds = { attempts: 0, ok: 0, logicalWrites: 0 }; w.dayStats.set(day, ds); }
    ds.attempts++;
    const writesBefore = w.engine.stats.logicalWrites;
    const result = w.engine.handleEvent(trigger, payload);
    handleEvents++; w.events++;
    ds.logicalWrites += w.engine.stats.logicalWrites - writesBefore;
    if (result.ok) { w.ok++; ds.ok++; }
    else {
      w.rejected++;
      const err = String(result.error ?? "");
      if (err.includes("requests budget")) rejectedRequests++;
      else if (err.includes("writes budget")) rejectedWrites++;
      else rejectedOther++;
    }
    observe(w, result.notifications);
    if (w.invoice && w.engine.getState().paid === true) w.invoice.paidObserved = true;
    checkAlarmNaive();
    drainAlarms();
    checkAlarmRefined();
    if (handleEvents % 5000 === 0) checkStateCaps();
    return result;
  }

  // seed the three invoice lifecycles
  for (const w of invoiceWrappers) {
    const dueIso = new Date(T0 + w.invoice.dueDays * DAY_MS).toISOString().slice(0, 10);
    doEvent(w, "email", `Invoice total $${w.invoice.amount}.00 due ${dueIso}`);
  }

  function advanceClock() {
    const r = rand();
    if (r < 0.8) now += Math.floor(rand() * 2000);
    else if (r < 0.94) now += 2000 + Math.floor(rand() * 13000);
    else if (r < 0.995) now += 15000 + Math.floor(rand() * 165000);
    else now += 180000 + Math.floor(rand() * 7020000);
  }

  const stormStart = performance.now();
  let truncated = false;
  let guard = 0;
  while (handleEvents < target && guard++ < target * 3 + 1000) {
    if (handleEvents % 5000 === 0 && handleEvents > 0 && performance.now() - startedAt > 55000) { truncated = true; break; }
    advanceClock();
    const r = rand();
    if (r < 0.26) {
      doEvent(homeW, "ping");
    } else if (r < 0.42) {
      doEvent(phiW, "ping");
    } else if (r < 0.56) {
      const w = pick(rand, invoiceWrappers);
      const sub = rand();
      let payload;
      if (sub < 0.45) payload = `gibberish ${handleEvents} zz`;
      else if (sub < 0.7) payload = "Payment received $999.00 due 2026-02-01";
      else if (sub < 0.9) payload = now >= w.invoice.dueMs ? `Payment received $${w.invoice.amount}.00` : "Payment received $999.00 due 2026-02-01";
      else payload = `Invoice total $${w.invoice.amount + 500}.00 due 2026-03-01`;
      doEvent(w, "email", payload);
    } else if (r < 0.68) {
      doEvent(calcW, chance(rand, 0.5) ? "ping" : "tick");
    } else if (r < 0.76) {
      if (bulkInFlight) { bulkDeferred++; doEvent(homeW, "ping"); }
      else {
        const lr = rand();
        const lines = lr < 0.03 ? 0 : lr < 0.33 ? intBetween(rand, 1, 20) : lr < 0.9 ? intBetween(rand, 50, 250) : intBetween(rand, 300, 800);
        const pid = ++bulkPayloads;
        bulkItemsSent += lines;
        bulkInFlight = lines > 0;
        const payload = Array.from({ length: lines }, (_, i) => `${pid}:${i}`).join("\n");
        doEvent(bulkW, "email", payload);
      }
    } else if (r < 0.84) {
      doEvent(queueW, "queue", JSON.stringify({ instance: "inbox", job: handleEvents }));
    } else {
      doEvent(pick(rand, [homeW, phiW, calcW]), pick(rand, ["nope", "", "PING", "ping "]));
    }
  }
  const stormMs = performance.now() - stormStart;

  // final drain: slices (alarm == now) and any due expectations
  for (let i = 0; i < 2000; i++) {
    if (!wrappers.some((w) => w.engine.nextAlarmAt !== null && w.engine.nextAlarmAt <= now)) break;
    drainAlarms(1);
  }
  checkStateCaps();
  checkAlarmRefined();

  const bulkExactOnce = bulkProcessed === bulkItemsSent && bulkOrderViolations === 0 && bulkCompleted === bulkPayloads && !bulkInFlight;
  const perActor = {};
  for (const w of wrappers) {
    let maxOkPerDay = 0, maxWritesPerDay = 0;
    for (const ds of w.dayStats.values()) { maxOkPerDay = Math.max(maxOkPerDay, ds.ok); maxWritesPerDay = Math.max(maxWritesPerDay, ds.logicalWrites); }
    perActor[w.label] = {
      kind: w.kind, events: w.events, ok: w.ok, rejected: w.rejected, alarmCalls: w.alarmCalls,
      budget: w.engine.config.budget, maxNotificationsObserved: w.maxNotifObserved, notificationCap: w.cap,
      notifByKind: w.notifByKind, maxOkPerDay, maxLogicalWritesPerDay: maxWritesPerDay,
      naivePastAlarmObservations: w.naivePast ?? 0,
      stats: { ...w.engine.stats },
      finalState: snapshotState(w.engine.getState()),
    };
  }
  const invoicesPaid = invoiceWrappers.filter((w) => w.invoice.paidObserved).length;

  // ---------------- dedicated probes (own clocks/engines) -------------
  function probeTightBudgets() {
    const fixed = Date.UTC(2026, 0, 1, 12);
    const mk = (budget) => {
      const cfg = clone(toActorConfig(calcProg.actors[0]));
      cfg.budget = { cpuMs: 8, neuronsPerDay: -1, ...budget };
      const e = new Engine(cfg, new MemoryStore(), { now: () => fixed });
      e.init();
      return e;
    };
    const reqE = mk({ requestsPerDay: 50, writesPerDay: -1 });
    let reqOk = 0;
    for (let i = 0; i < 500; i++) if (reqE.handleEvent("ping").ok) reqOk++;
    const writeE = mk({ requestsPerDay: -1, writesPerDay: 30 });
    let writeOk = 0;
    for (let i = 0; i < 200; i++) if (writeE.handleEvent("ping").ok) writeOk++;
    return {
      requests: { limitPerDay: 50, attempts: 500, accepted: reqOk, logicalWrites: reqE.stats.logicalWrites },
      writes: { limitPerDay: 30, attempts: 200, accepted: writeOk, logicalWrites: writeE.stats.logicalWrites },
      respected: reqOk <= 50 && writeE.stats.logicalWrites <= 30,
    };
  }
  function probeNeuronGate() {
    const src = `actor A { budget cpu 8ms, neurons 100; state amount: Number = 0; state due: Time = 0; state paid: Bool = false; on email(e) -> parse-due; }`;
    const cfg = toActorConfig(parse(src).actors[0]);
    const fixed = Date.UTC(2026, 0, 1, 12);
    let aiCalls = 0;
    const e = new Engine(cfg, new MemoryStore(), {
      now: () => fixed,
      aiParse: () => { aiCalls++; return { amount: 555 }; },
      neuronsEstimate: () => 37,
    });
    e.init();
    const results = [];
    for (let i = 0; i < 4; i++) {
      const r = e.handleEvent("email", `gibberish unique ${i}`);
      results.push({ ok: r.ok, error: r.error ?? null });
    }
    return {
      limitPerDay: 100, estimatePerCall: 37, aiCalls,
      neuronsSpent: e.neuronsSpentToday(),
      results, finalPaid: e.getState().paid === true,
      respected: e.neuronsSpentToday() <= 100,
    };
  }
  function probeHibernationBuffer(flush) {
    const cfg = clone(toActorConfig(sentinel.actors.find((a) => a.name === "Home")));
    cfg.budget = { cpuMs: 8, writesPerDay: 10, requestsPerDay: 5, neuronsPerDay: -1 };
    const store = new MemoryStore();
    const fixed = Date.UTC(2026, 0, 1, 12);
    let accepted = 0;
    for (let wake = 0; wake < 20; wake++) {
      const e = new Engine(cfg, store, { now: () => fixed });
      e.init();
      for (let i = 0; i < 20; i++) if (e.handleEvent("ping").ok) accepted++;
      if (flush) e.flushCounters();
      // else: simulate hibernation discarding the Engine without flushing
      // buffered budget counters (<100 bumps live only in memory).
    }
    return { wakes: 20, attemptsPerWake: 20, acceptedTotal: accepted, requestsLimitPerDay: 5, writesLimitPerDay: 10 };
  }
  function probeCpuAdvisory() {
    const src = `actor A { budget cpu 8ms; state x: Number = 0; on slow -> run hank; }`;
    const cfg = toActorConfig(parse(src).actors[0]);
    let localNow = 1000000;
    const e = new Engine(cfg, new MemoryStore(), { now: () => localNow, customAction: () => { localNow += 50; } });
    e.init();
    const r = e.handleEvent("slow");
    return { cpuBudgetMs: 8, simulatedElapsedMs: 50, acceptedOk: r.ok, notifications: r.notifications.map((n) => `${n.kind}: ${n.message}`), rejected: !r.ok };
  }
  function probeDivZero() {
    const src = `actor A { budget cpu 8ms; state x: Number = 0; state y: Number = 2; derived z: Number = x / y; on ping -> state.x = x + 1; on zero -> state.y = 0; on div -> state.x = 1 / y; }`;
    const cfg = toActorConfig(parse(src).actors[0]);
    let localNow = 1000000;
    const e = new Engine(cfg, new MemoryStore(), { now: () => localNow });
    e.init();
    const steps = [];
    e.handleEvent("zero"); steps.push({ after: "zero (y=0,x=0)", state: snapshotState(e.getState()) });
    e.handleEvent("ping"); steps.push({ after: "ping (x=1,y=0)", state: snapshotState(e.getState()) });
    e.handleEvent("div"); steps.push({ after: "div (x=1/y stored)", state: snapshotState(e.getState()) });
    return { steps, nanObserved: steps.some((s) => Object.values(s.state).includes("NaN")), infinityObserved: steps.some((s) => Object.values(s.state).some((v) => String(v).includes("Infinity"))) };
  }
  function probeSliceSupersede() {
    const src = `actor B { budget cpu 8ms; on email(e) -> slice 2 run proc; }`;
    const cfg = toActorConfig(parse(src).actors[0]);
    let localNow = 5000;
    const seen = [];
    const e = new Engine(cfg, new MemoryStore(), { now: () => localNow, customAction: (n, item) => seen.push(item) });
    e.init();
    const r1 = e.handleEvent("email", "a0\na1\na2\na3\na4");
    const r2 = e.handleEvent("email", "b0\nb1");
    const completions = [...r1.notifications, ...r2.notifications].filter((n) => String(n.message ?? "").startsWith("slice proc complete")).length;
    return { processedInOrder: seen, completionsObserved: completions, droppedFromFirstPayload: ["a2", "a3", "a4"].filter((x) => !seen.includes(x)) };
  }

  const tight = probeTightBudgets();
  const neurons = probeNeuronGate();
  const hibernationNoFlush = probeHibernationBuffer(false);
  const hibernationFlush = probeHibernationBuffer(true);
  const cpuProbe = probeCpuAdvisory();
  const divProbe = probeDivZero();
  const supersedeProbe = probeSliceSupersede();

  let hardViolations = hard.stateNonFinite + hard.stateTypeMismatch + hard.notifCap + hard.alarmNonFinite +
    hard.alarmRefinedPostDrain + hard.budgetViolationDays + hard.remindersAfterPaid;
  if (!tight.respected) hardViolations++;
  if (!neurons.respected) hardViolations++;
  if (hibernationFlush.acceptedTotal > hibernationFlush.requestsLimitPerDay) hardViolations++;
  if (!bulkExactOnce) hardViolations++;
  if (truncated) hardViolations++;

  const heapMb = Math.round(process.memoryUsage().heapUsed / 1048576);
  return {
    seed: (opts.seed ^ 0x5eed57) >>> 0,
    targetEvents: target, handleEventCalls: handleEvents, alarmCalls: alarmCallsTotal,
    operationsApprox: handleEvents + alarmCallsTotal,
    truncated, stormWallMs: Math.round(stormMs),
    simulatedDays: Math.round(((now - T0) / DAY_MS) * 100) / 100,
    startIso: new Date(T0).toISOString(), endIso: new Date(now).toISOString(),
    rejected: { requests: rejectedRequests, writes: rejectedWrites, other: rejectedOther, total: rejectedRequests + rejectedWrites + rejectedOther },
    notificationsByKind: notifGlobal,
    perActor,
    bulk: {
      payloadsSent: bulkPayloads, itemsSent: bulkItemsSent, itemsProcessed: bulkProcessed,
      orderViolations: bulkOrderViolations, completionsObserved: bulkCompleted,
      sendsDeferredWhileInFlight: bulkDeferred, exactOnceUnderNoSupersede: bulkExactOnce,
    },
    invoices: { engines: invoiceWrappers.length, paidObserved: invoicesPaid },
    invariants: {
      hardViolations,
      stateNonFiniteViolations: hard.stateNonFinite,
      stateTypeMismatchViolations: hard.stateTypeMismatch,
      notificationCapViolations: hard.notifCap,
      alarmNonFiniteViolations: hard.alarmNonFinite,
      alarmRefinedPostDrainViolations: hard.alarmRefinedPostDrain,
      budgetViolationDays: hard.budgetViolationDays,
      remindersAfterPaidViolations: hard.remindersAfterPaid,
      alarmNaivePastObservations: Object.values(perActor).reduce((a, p) => a + p.naivePastAlarmObservations, 0),
    },
    invariantExamples: examples,
    probes: {
      tightBudgetsSingleWake: tight,
      neuronGate: neurons,
      hibernationBufferedCounters: { withoutFlush: hibernationNoFlush, withFlushCountersPerWake: hibernationFlush },
      cpuBudgetAdvisory: cpuProbe,
      derivedDivisionByZero: divProbe,
      sliceSupersede: supersedeProbe,
    },
    heapUsedMb: heapMb,
  };
}

function knownDeviations(stress) {
  if (!stress) return [];
  const p = stress.probes;
  return [
    {
      id: "alarm-can-be-in-the-past-before-drain",
      measured: { naivePastObservations: stress.invariants.alarmNaivePastObservations, refinedPostDrainViolations: stress.invariants.alarmRefinedPostDrainViolations, examples: stress.invariantExamples.naivePastAlarm.slice(0, 3) },
      interpretation: "'nextAlarmAt >= last event time' cannot hold before alarm() drains: after a clock jump a pending deadline/silence alarm is legitimately in the past (fire ASAP). The enforceable invariant is the refined one: after alarm() drains due work, nextAlarmAt is null or >= now. Refined violations are counted as hard failures.",
    },
    {
      id: "budget-counters-buffered-across-wakes",
      measured: p.hibernationBufferedCounters,
      interpretation: "Budget counters persist only every 100 bumps or on flushCounters() (called by alarm()). Discarding an Engine without flushing loses <100 increments per kind per wake, so a hard daily limit can be exceeded across wakes (measured vs the same probe with flushCounters() per wake). Single-wake enforcement is exact (tightBudgetsSingleWake probe).",
    },
    {
      id: "cpu-budget-is-advisory",
      measured: p.cpuBudgetAdvisory,
      interpretation: "Exceeding cpuMs during an event (wall-clock approximation) returns ok:true plus a log notification; it never rejects the event. 'Budgets respected' therefore cannot include cpuMs as a hard gate.",
    },
    {
      id: "division-by-zero-derived-states",
      measured: p.derivedDivisionByZero,
      interpretation: "'No NaN/Infinity states' cannot hold for arbitrary programs: derived x/y yields NaN (0/0) / Infinity (1/0), and setExpr can store Infinity into a Number field. The 100k storm uses example programs with no division, where the invariant held with 0 violations.",
    },
    {
      id: "slice-payload-supersession-drops-remainder",
      measured: p.sliceSupersede,
      interpretation: "A new slice payload whose hash differs from the in-flight slice replaces it; the old payload's remaining items are dropped with no abandonment notification. Exact-once (storm bulk probe) therefore holds only under the no-supersede precondition the storm enforces.",
    },
  ];
}

// ------------------------------------------------------------------ main
const fuzz = opts.skipFuzz ? null : runSourceFuzz();
const parseDue = opts.skipStress && opts.skipFuzz ? null : runParseDueFuzz();
const stress = opts.skipStress ? null : runStress();

const internalErrors = fuzz?.totals.internalErrors ?? 0;
const integrityFailures = fuzz?.totals.acceptedNonFinite ?? 0;
const parseDueFailures = parseDue?.failures ?? 0;
const stressHardViolations = stress?.invariants.hardViolations ?? 0;
const truncatedAny = Boolean(fuzz?.truncated || parseDue?.truncated || stress?.truncated);
if (savedTotal > 0) {
  try { writeFileSync(join(opts.outDir, "index.json"), JSON.stringify({ records: savedRecords }, null, 2)); } catch { /* /tmp index is best-effort */ }
}
const failuresTotal = internalErrors + integrityFailures + parseDueFailures + stressHardViolations + (truncatedAny ? 1 : 0);

const summary = {
  schemaVersion: 1,
  tool: "scripts/fuzz2.mjs",
  seed: opts.seed,
  requested: { sourceCases: opts.skipFuzz ? 0 : opts.cases, parseDueCases: opts.skipFuzz ? 0 : opts.parsedue, stressEvents: opts.skipStress ? 0 : opts.stressEvents },
  runtimeSec: Math.round((performance.now() - startedAt) / 100) / 10,
  truncated: truncatedAny,
  // compatibility keys for scripts/verify.sh (fuzz.mjs-shaped fields)
  iterations: fuzz?.totals.cases ?? 0,
  compiled: (fuzz?.totals.compiledClean ?? 0) + (fuzz?.totals.compiledWithCheckerErrors ?? 0) + (fuzz?.totals.acceptedNonFinite ?? 0),
  cleanDiagnosticFailures: fuzz?.totals.cleanParseLexFailures ?? 0,
  internalErrors,
  parseDueFuzzBad: parseDueFailures,
  parseDueBad: parseDueFailures,
  // headline verdict
  integrityFailures,
  stressHardViolations,
  failuresTotal,
  verdict: failuresTotal === 0 ? "GREEN" : "FAIL",
  failuresDir: savedTotal > 0 ? opts.outDir : null,
  savedFailureFiles: savedTotal,
  fuzz,
  parseDue,
  stress,
  knownDeviations: knownDeviations(stress),
  notes: [
    "Source-fuzz contract: parse+analyze+compile succeeds or throws ParseError/LexError; other throws are internal errors (saved under failuresDir, reproducible by seed+index).",
    "acceptedNonFinite: compile succeeded but the parsed program contains a non-finite number/duration (Number('9'*320+) -> Infinity), which JSON-stringifies to null in generated actor config.",
    "compiledWithCheckerErrors: compile() succeeded despite analyze() errors (CLI build gates on hasErrors; CLI check calls compile() for its cost report).",
    "Stress hard invariants: no non-finite states, typed states, notification journal <= cap, budgets per UTC day (single wake), no reminders after proof, bulk slice exact-once under no-supersede, and refined post-drain nextAlarmAt >= now.",
  ],
};
console.log(JSON.stringify(summary, null, 2));
process.exit(failuresTotal ? 1 : 0);
