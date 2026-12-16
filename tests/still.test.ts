import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { analyze, formatDiagnostics, hasErrors } from "../src/checker.js";
import { compile, specializeQualification, toActorConfig } from "../src/compiler.js";
import { certificateFor } from "../src/cert.js";
import { DurableFx, fxEnvelope, fxExtract, fxSeenAdd, fxSeenHas, fxSeenLoad } from "../src/runtime/effects.js";
import { phiAccrual, phiThresholds } from "../src/runtime/phi.js";
import { createSliceImpl } from "../src/runtime/slice.js";
import { BlobKvStore } from "../src/runtime/blobstore.js";
import { Engine, MemoryStore, Slicer, WriteBatcher } from "../src/runtime/engine.js";
import { applyParsedImpl, parseDueText } from "../src/runtime/parseDue.js";
import { createDerivedImpl } from "../src/runtime/derived.js";
import { createAggEngineImpl } from "../src/runtime/aggregate.js";
import { tokenize } from "../src/lexer.js";
import { parse } from "../src/parser.js";

const HOME_SRC = `
actor Home {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else alert after 10m escalate [owner, neighbour];
}`;

const INVOICE_SRC = `
actor Invoice {
  budget cpu 8ms, neurons 200, writes 60/day;
  state amount: Number = 0;
  state due: Time = 0;
  state paid: Bool = false;
  on email(e) -> parse-due;
  expect paid by due else remind [due-3d, due, due+7d] until proof(receipt matches amount);
}`;

const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);

function makeEngine(src: string, actorName: string, start = T0) {
  let now = start;
  const program = parse(src);
  const actor = program.actors.find((a) => a.name === actorName);
  assert.ok(actor, `actor ${actorName} exists`);
  const engine = new Engine(toActorConfig(actor), new MemoryStore(), { now: () => now, phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl });
  engine.init();
  return { engine, setNow: (v: number) => (now = v), getNow: () => now };
}

// ---------- lexer / parser ----------

test("lexer: durations, comments, arrow", () => {
  const toks = tokenize(`// hi\n10m 3d 8ms -> /* x */ end`);
  const kinds = toks.map((t) => t.type);
  assert.deepEqual(kinds.slice(0, 5), ["duration", "duration", "number", "ident", "arrow"]);
  assert.equal(toks[0].value, 600_000);
  assert.equal(toks[1].value, 259_200_000);
  assert.equal(toks[2].value, 8);
  assert.equal(toks[3].text, "ms");
});

test("parser: home actor shape", () => {
  const p = parse(HOME_SRC);
  assert.equal(p.actors.length, 1);
  const a = p.actors[0];
  assert.equal(a.budget.cpuMs, 8);
  assert.equal(a.budget.requestsPerDay, 1500);
  assert.equal(a.states[0].name, "lastSeen");
  assert.equal(a.handlers[0].trigger, "ping");
  const e = a.expectations[0];
  assert.equal(e.kind, "interval");
  if (e.kind === "interval") {
    assert.equal(e.everyMs, 60_000);
    assert.equal(e.afterMs, 600_000);
    assert.deepEqual(e.escalateTo, ["owner", "neighbour"]);
  }
});

test("parser: invoice deadline expectation + proof", () => {
  const p = parse(INVOICE_SRC);
  const e = p.actors[0].expectations[0];
  assert.equal(e.kind, "deadline");
  if (e.kind === "deadline") {
    assert.equal(e.conditionField, "paid");
    assert.equal(e.byField, "due");
    assert.deepEqual(e.reminders.map((r) => r.offsetMs), [-259_200_000, 0, 604_800_000]);
    assert.equal(e.proof, "receipt matches amount");
  }
});

test("parser: syntax error carries line/col", () => {
  assert.throws(() => parse(`actor {}`), /line 1/);
  assert.throws(() => parse(`actor A { state x: Number = ; }`), /expected literal|line/);
});

test("parser: expectation-kind mixups get targeted guidance", () => {
  assert.throws(
    () => parse(`actor A { budget cpu 8ms; state due: Time = 0; state paid: Bool = false; expect paid by due else alert after 5m; }`),
    /deadline expectations use 'else remind \[offsets\]'/,
  );
  assert.throws(
    () => parse(`actor A { budget cpu 8ms; expect ping every 1m else remind [due-3d]; }`),
    /silence expectations use 'else alert after <duration>'/,
  );
  assert.throws(
    () => parse(`actor A { budget cpu 8ms; expect ping every 1m else alert after 5m escalate []; }`),
    /escalate \[\] has no targets/,
  );
});

test("parser: day budgets accept both spellings", () => {
  const budget = (decl: string) => parse(`actor A { budget ${decl}; on ping -> state.x = 1; }`).actors[0].budget;
  assert.deepEqual(budget("requests 1500"), { requestsPerDay: 1500 });
  assert.deepEqual(budget("requests 1500/day"), { requestsPerDay: 1500 });
  assert.deepEqual(budget("writes 10"), { writesPerDay: 10 });
  assert.deepEqual(budget("writes 10/day"), { writesPerDay: 10 });
  assert.deepEqual(budget("neurons 200"), { neuronsPerDay: 200 });
  assert.deepEqual(budget("neurons 200/day"), { neuronsPerDay: 200 });
  assert.deepEqual(budget("cpu 8ms, requests 1500/day, writes 10, neurons 200"), {
    cpuMs: 8,
    requestsPerDay: 1500,
    writesPerDay: 10,
    neuronsPerDay: 200,
  });
  assert.throws(() => parse(`actor A { budget requests 1, requests 2; }`), /duplicate budget item 'requests'/);
});

test("parser: compound assignment desugars to a binary state set", () => {
  const prog = parse(`actor A { state n: Number = 0; on up -> state.n += 2; on down -> state.n -= 1; }`);
  const [up, down] = prog.actors[0].handlers;
  assert.deepEqual(up.actions[0], {
    kind: "set",
    field: "n",
    expr: { kind: "bin", op: "+", left: { kind: "ref", name: "n" }, right: { kind: "number", value: 2 } },
  });
  assert.deepEqual(down.actions[0], {
    kind: "set",
    field: "n",
    expr: { kind: "bin", op: "-", left: { kind: "ref", name: "n" }, right: { kind: "number", value: 1 } },
  });
  // Type rules still apply: compound assignment to a String field is an error.
  assert.ok(hasErrors(analyze(parse(`actor B { state s: String = ""; on up -> state.s += 1; }`))));
});

test("parser: several state actions in one handler", () => {
  const prog = parse(`actor A { state a: Number = 0; state b: Number = 0; on ping -> state.a = 1; state.b = 2; }`);
  assert.deepEqual(prog.actors[0].handlers[0].actions.map((x) => x.kind), ["set", "set"]);
  // The declaration form still terminates a handler.
  const decl = parse(`actor A { state a: Number = 0; on ping -> state.a = 1; state b: Number = 2; }`);
  assert.equal(decl.actors[0].states.length, 2);
  assert.equal(decl.actors[0].handlers[0].actions.length, 1);
});

test("parser: now() arithmetic is an ordinary set expression", () => {
  const prog = parse(`actor A { state due: Time = 0; on ping -> state.due = now() + 1h; }`);
  const act = prog.actors[0].handlers[0].actions[0];
  assert.equal(act.kind, "set");
  assert.equal((act as { expr: { kind: string } }).expr.kind, "bin");
  assert.equal(hasErrors(analyze(prog)), false);
});

test("parser: state.field inside a value expression points at the fix", () => {
  assert.throws(
    () => parse(`actor A { state n: Number = 0; on ping -> state.n = state.n + 1; }`),
    /write state fields bare in expressions \(use 'field', not 'state\.field'\)/,
  );
});

test("parser: alert with a bracket list explains escalate", () => {
  assert.throws(
    () => parse(`actor A { on ping -> alert [ops]; }`),
    /declare targets with 'expect \.\.\. escalate \[targets\]'/,
  );
});

test("parser: unknown binding kind error lists all binding kinds", () => {
  assert.throws(
    () => parse(`actor A { uses bogus X; }`),
    /unknown binding kind 'bogus' \(expected kv, r2, d1, queue, analytics, vectorize, hyperdrive, workflow, service\)/,
  );
});

test("examples/sentinel.still parses and checks clean", () => {
  const src = readFileSync(join(process.cwd(), "examples/sentinel.still"), "utf8");
  const diags = analyze(parse(src));
  assert.equal(hasErrors(diags), false, JSON.stringify(diags));
});

// ---------- checker ----------

test("checker: expectation without feeding handler is an error", () => {
  const diags = analyze(parse(`actor A { expect ping every 1m else alert after 10m; }`));
  assert.ok(hasErrors(diags));
});

test("checker: parse-due neurons warning names the plain neurons syntax", () => {
  const src = `actor A { budget cpu 8ms; state amount: Number = 0; state due: Time = 0; state paid: Bool = false; on email(e) -> parse-due; }`;
  const diags = analyze(parse(src));
  const w = diags.find((d) => d.message.includes("parse-due without a neurons budget"));
  assert.ok(w, JSON.stringify(diags));
  assert.match(w.message, /add 'neurons N'\)/);
  assert.doesNotMatch(w.message, /neurons N\/day/);
});

test("checker: deadline condition must be Bool, by-field must be Time", () => {
  const bad = analyze(parse(`
    actor A {
      state flag: Number = 0;
      state when: Number = 0;
      expect flag by when else remind [when];
    }`));
  assert.ok(hasErrors(bad));
});

test("checker: cpu budget over 10ms warns (free tier wall), still compiles", () => {
  const diags = analyze(parse(`actor A { budget cpu 50ms; }`));
  assert.equal(hasErrors(diags), false);
  assert.ok(diags.some((d) => d.severity === "warning" && /10ms/.test(d.message)));
});

// ---------- compiler ----------

test("compiler: generates actor class, worker routes, wrangler bindings, cost report", () => {
  const out = compile(parse(HOME_SRC + INVOICE_SRC));
  assert.match(out.actorsTs, /export class Home extends StillActor/);
  // Regression (compiler audit): interval actor WITHOUT area quorum must
  // not emit an AreaWatch class (its import is gated on areaQuorum).
  assert.doesNotMatch(out.actorsTs, /HomeAreaWatch/);
  assert.match(out.actorsTs, /Home_CONFIG/);
  assert.match(out.workerTs, /event\/email/);
  assert.match(out.workerTs, /collectStreamText\(message\.raw/);
  // Conditional worker handlers: sentinel has email but no queue/workflow/assets.
  assert.match(out.workerTs, /async email\(/);
  assert.doesNotMatch(out.workerTs, /async queue\(/);
  assert.doesNotMatch(out.workerTs, /__workflow/);
  assert.doesNotMatch(out.workerTs, /ASSETS/);
  const noAuth = compile(parse(HOME_SRC + INVOICE_SRC), { auth: false });
  assert.doesNotMatch(noAuth.workerTs, /isAuthorized|STILL_ACTOR_TOKEN/);
  const wr = out.wrangler as { durable_objects: { bindings: { name: string; class_name: string }[] }; migrations: { new_sqlite_classes: string[] }[] };
  assert.deepEqual(wr.durable_objects.bindings.map((b) => b.name), ["HOME", "INVOICE"]);
  assert.deepEqual(wr.migrations[0].new_sqlite_classes, ["Home", "Invoice"]);

  // Opt-in area quorum generates the companion DO.
  const withArea = compile(parse(HOME_SRC.replace("state lastSeen", "area quorum 3;\n  state lastSeen")));
  assert.match(withArea.actorsTs, /export class HomeAreaWatch extends AreaWatch/);
  assert.match(withArea.actorsTs, /quorum: 3/);
  const wr2 = withArea.wrangler as { durable_objects: { bindings: { name: string }[] } };
  assert.ok(wr2.durable_objects.bindings.some((b) => b.name === "HOME_AREA"));
  assert.match(withArea.workerTs, /areaLastPing/);
  assert.match(withArea.workerTs, /STILL_ACTOR_TOKEN/);
  assert.match(withArea.workerTs, /contentLengthOk/);

  // `uses` declarations compile to wrangler binding sections.

  const withBindings = compile(parse(`actor W { uses kv CACHE, r2 FILES, d1 DB, queue JOBS, analytics METRICS; }`));
  const wb = withBindings.wrangler as Record<string, unknown>;
  assert.deepEqual(wb["kv_namespaces"], [{ binding: "CACHE", id: "REPLACE_WITH_KV_NAMESPACE_ID" }]);
  assert.deepEqual(wb["r2_buckets"], [{ binding: "FILES", bucket_name: "files" }]);
  assert.equal((wb["d1_databases"] as unknown[]).length, 1);
  assert.deepEqual(wb["queues"], {
    producers: [{ binding: "JOBS", queue: "jobs" }],
    consumers: [{ queue: "jobs", max_batch_size: 10 }],
  });
  assert.deepEqual(wb["analytics_engine_datasets"], [{ binding: "METRICS" }]);

  // Vectorize / Hyperdrive / Workflow sections + generated workflow class.
  const wf = compile(parse(`actor W { uses vectorize INDEX, hyperdrive PG, workflow MIGRATE; }`));
  const ww = wf.wrangler as Record<string, unknown>;
  assert.deepEqual(ww["vectorize"], [{ binding: "INDEX", index_name: "index" }]);
  assert.equal(((ww["hyperdrive"] as unknown[])[0] as { binding: string }).binding, "PG");
  assert.deepEqual(ww["workflows"], [{ binding: "MIGRATE", name: "migrate", class_name: "MigrateWorkflow" }]);
  assert.match(wf.actorsTs, /class MigrateWorkflow extends WorkflowEntrypoint/);
  assert.match(wf.workerTs, /__workflow/);
  assert.match(wf.workerTs, /collectStreamText/);

  // Vectorize remote: off by default, per-declaration or compiler opt force it.
  const vecPlain = compile(parse(`actor W { uses vectorize INDEX; }`)).wrangler as Record<string, unknown>;
  assert.deepEqual(vecPlain["vectorize"], [{ binding: "INDEX", index_name: "index" }]);
  const vecRemote = compile(parse(`actor W { uses vectorize INDEX remote; }`)).wrangler as Record<string, unknown>;
  assert.deepEqual(vecRemote["vectorize"], [{ binding: "INDEX", index_name: "index", remote: true }]);
  const vecForced = compile(parse(`actor W { uses vectorize INDEX; }`), { vectorizeRemote: true }).wrangler as Record<string, unknown>;
  assert.deepEqual(vecForced["vectorize"], [{ binding: "INDEX", index_name: "index", remote: true }]);

  // Hyperdrive: no committed credentials by default; opt-in local string only.
  const hd = compile(parse(`actor W { uses hyperdrive PG; }`)).wrangler as Record<string, unknown>;
  assert.deepEqual(hd["hyperdrive"], [{ binding: "PG", id: "REPLACE_WITH_HYPERDRIVE_ID" }]);
  const hdLocal = compile(parse(`actor W { uses hyperdrive PG; }`), { hyperdriveLocal: "postgres://u:p@127.0.0.1:5432/db" }).wrangler as Record<string, unknown>;
  assert.equal(((hdLocal["hyperdrive"] as Record<string, unknown>[])[0] as Record<string, unknown>)["localConnectionString"], "postgres://u:p@127.0.0.1:5432/db");

  // Assets opt-in.
  const withAssets = compile(parse(HOME_SRC), { assets: true });
  assert.deepEqual((withAssets.wrangler as Record<string, unknown>)["assets"], { directory: "./public", binding: "ASSETS" });
  assert.match(withAssets.workerTs, /ASSETS/);
  const home = out.costReport.actors.find((a) => a.actor === "Home");
  assert.equal(home?.estimatedEventsPerDay, 1440);
  assert.equal(home?.withinCpuBudget, true);
});

// Phase 4 E1: nodejs_compat is emitted only when the bundle graph imports
// node:* builtins. The sole such import (AsyncLocalStorage) lives in the
// fx variant (do-fx.ts), so bindings builds keep the flag and lite/ai
// builds omit it (measured ~12.5KiB upload delta). Guards both sides.
test("compiler (E1): nodejs_compat emitted iff bindings (fx) variant selected", () => {
  const lite = compile(parse(HOME_SRC + INVOICE_SRC));
  assert.equal((lite.wrangler as Record<string, unknown>)["compatibility_flags"], undefined, "lite/ai build omits nodejs_compat");
  assert.match(lite.actorsTs, /do-lite\.js|do-ai\.js/);
  const fx = compile(parse(`actor P { uses queue JOBS; state x: Number = 0; on ping -> state.x = 1; }`));
  assert.deepEqual((fx.wrangler as Record<string, unknown>)["compatibility_flags"], ["nodejs_compat"], "bindings build retains nodejs_compat");
  assert.match(fx.actorsTs, /do-bindings\.js/);
  const spec = compile(parse(HOME_SRC), { specialize: true });
  assert.equal((spec.wrangler as Record<string, unknown>)["compatibility_flags"], undefined, "specialized build omits nodejs_compat");
});

test("compile: --hooks delegates run hooks to src/hooks.ts, default does not", () => {
  const src = `actor H { state x: Number = 0; on ping -> run work; }`;
  const withHooks = compile(parse(src), { hooksFile: true });
  assert.match(withHooks.actorsTs, /import \{ customAction as stillUserHook \} from "\.\/hooks\.js";/);
  assert.match(withHooks.actorsTs, /customAction\(name: string, payload: string\): Promise<void> \{ return stillUserHook\("H", name, payload\); \}/);
  const plain = compile(parse(src));
  assert.doesNotMatch(plain.actorsTs, /stillUserHook/);
  // Programs without run actions keep the base-class no-op.
  const noRun = compile(parse(`actor N { state x: Number = 0; on ping -> state.x = 1; }`), { hooksFile: true });
  assert.doesNotMatch(noRun.actorsTs, /stillUserHook/);
  // Specialized backends inline action bodies and cannot delegate.
  assert.throws(
    () => compile(parse(`actor S { budget cpu 8ms; state x: Number = 0; expect ping every 1m else alert after 5m; on ping -> run work; }`), { hooksFile: true, specialize: true }),
    /--hooks: the specialized backends inline action bodies/,
  );
});

test("cli: build writes a runnable package.json and .gitignore once", () => {
  withTempSource(`actor H { budget cpu 8ms; state x: Number = 0; on ping -> state.x = 1; }\n`, (file) => {
    const outDir = mkdtempSync(join(tmpdir(), "still-app-"));
    try {
      const first = runCli(["build", file, "-o", outDir, "--app-name", "Sentinel App", "--no-copy-runtime"]);
      assert.equal(first.status, 0, first.stderr);
      const pkg = JSON.parse(readFileSync(join(outDir, "package.json"), "utf8")) as {
        name: string;
        scripts: Record<string, string>;
        devDependencies: Record<string, string>;
      };
      assert.equal(pkg.name, "sentinel-app");
      assert.deepEqual(Object.keys(pkg.scripts).sort(), ["deploy", "dev", "typecheck"]);
      assert.ok(pkg.devDependencies["wrangler"]);
      assert.ok(pkg.devDependencies["@cloudflare/workers-types"]);
      assert.match(readFileSync(join(outDir, ".gitignore"), "utf8"), /node_modules\//);
      assert.match(readFileSync(join(outDir, "README.md"), "utf8"), /npm run dev/);
      // Local edits to the generated package.json survive a rebuild.
      const edited = { ...pkg, scripts: { ...pkg.scripts, test: "echo ok" } };
      writeFileSync(join(outDir, "package.json"), JSON.stringify(edited, null, 2) + "\n");
      const second = runCli(["build", file, "-o", outDir, "--app-name", "Sentinel App", "--no-copy-runtime"]);
      assert.equal(second.status, 0, second.stderr);
      assert.equal((JSON.parse(readFileSync(join(outDir, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts["test"], "echo ok");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

test("cli: --hooks writes src/hooks.ts once and preserves user edits", () => {
  const src = `actor H { budget cpu 8ms; state x: Number = 0; on ping -> run work; }\n`;
  withTempSource(src, (file) => {
    const outDir = mkdtempSync(join(tmpdir(), "still-hooks-"));
    try {
      const first = runCli(["build", file, "-o", outDir, "--hooks", "--no-copy-runtime"]);
      assert.equal(first.status, 0, first.stderr);
      const hooksPath = join(outDir, "src", "hooks.ts");
      assert.match(readFileSync(hooksPath, "utf8"), /Declared run hooks:\n \*   H: work/);
      appendFileSync(hooksPath, "// user edit survives rebuild\n");
      const second = runCli(["build", file, "-o", outDir, "--hooks", "--no-copy-runtime"]);
      assert.equal(second.status, 0, second.stderr);
      assert.match(readFileSync(hooksPath, "utf8"), /user edit survives rebuild/);
      assert.match(readFileSync(join(outDir, "src", "actors.ts"), "utf8"), /stillUserHook\("H"/);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

test("cli: --version and --help work without a file argument", () => {
  const v = runCli(["--version"]);
  assert.equal(v.status, 0);
  assert.match(v.stdout.trim(), /^\d+\.\d+\.\d+$/);
  const h = runCli(["--help"]);
  assert.equal(h.status, 0);
  assert.match(h.stdout, /still check <file\.still>/);
  assert.match(h.stdout, /--specialize/);
  assert.equal(h.stderr, "");
  const none = runCli([]);
  assert.equal(none.status, 2);
});

test("cli: unknown command is named before the usage text", () => {
  const r = runCli(["frobnicate", "x.still"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /error: unknown command 'frobnicate'/);
  assertNoStackTrace(r.stderr + r.stdout);
});

test("cli: check + build round-trip", () => {
  const out = execFileSync("node", ["dist/src/cli.js", "check", "examples/sentinel.still"], { encoding: "utf8" });
  assert.match(out, /cost report/);
  assert.match(out, /0 error\(s\)/);
});

// CLI error UX: a user typo must produce one diagnostic, never a Node stack.
const runCli = (args: string[]) => spawnSync("node", ["dist/src/cli.js", ...args], { encoding: "utf8" });
const withTempSource = (body: string, fn: (file: string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), "still-cli-"));
  const file = join(dir, "program.still");
  writeFileSync(file, body);
  try {
    fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const assertNoStackTrace = (text: string) => {
  assert.doesNotMatch(text, /ParseError:|LexError:/, `raw error leaked: ${text}`);
  assert.doesNotMatch(text, /\n\s+at .+\(/, `stack trace leaked: ${text}`);
};

test("checker: formatDiagnostics sorts by source position and puts errors first", () => {
  const out = formatDiagnostics([
    { severity: "warning", message: "late warning", line: 12, col: 3 },
    { severity: "error", message: "early error", line: 2, col: 9 },
    { severity: "warning", message: "same spot warning", line: 2, col: 9 },
    { severity: "error", message: "no position" },
  ]);
  assert.deepEqual(out.split("\n"), [
    "ERROR line 2, col 9: early error",
    "WARNING line 2, col 9: same spot warning",
    "WARNING line 12, col 3: late warning",
    "ERROR: no position",
  ]);
});

test("cli: parse error prints a positioned diagnostic instead of a stack trace", () => {
  withTempSource("actor A {\n  state x: Number = ;\n}\n", (file) => {
    const r = runCli(["check", file]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /ERROR line 2, col 21: expected literal value/);
    assert.equal(r.stdout, "");
    assertNoStackTrace(r.stderr + r.stdout);
  });
});

test("cli: lex error prints a positioned diagnostic instead of a stack trace", () => {
  withTempSource("actor A {\n  state x: Number = 1; ?\n}\n", (file) => {
    const r = runCli(["check", file]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /ERROR line 2, col 24: unexpected character '\?'/);
    assertNoStackTrace(r.stderr + r.stdout);
  });
});

test("cli: check --json reports parse errors with line and col fields", () => {
  withTempSource("actor A {\n  state x: Number = ;\n}\n", (file) => {
    const r = runCli(["check", file, "--json"]);
    assert.equal(r.status, 1);
    const payload = JSON.parse(r.stdout) as { diagnostics: { severity: string; message: string; line?: number; col?: number }[]; costReport: unknown; actors: string[] };
    assert.equal(payload.diagnostics.length, 1);
    assert.equal(payload.diagnostics[0].severity, "error");
    assert.equal(payload.diagnostics[0].message, "expected literal value");
    assert.equal(payload.diagnostics[0].line, 2);
    assert.equal(payload.diagnostics[0].col, 21);
    assert.equal(payload.costReport, null);
    assert.deepEqual(payload.actors, []);
  });
});

test("cli: build refuses an unparsable program with a diagnostic", () => {
  withTempSource("actor A {\n  state x: Number = ;\n}\n", (file) => {
    const outDir = mkdtempSync(join(tmpdir(), "still-build-"));
    try {
      const r = runCli(["build", file, "-o", outDir]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /ERROR line 2, col 21/);
      assert.match(r.stderr, /Build aborted/);
      assertNoStackTrace(r.stderr + r.stdout);
      assert.equal(existsSync(join(outDir, "src")), false, "no partial app written");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

test("cli: --specialize refusal is a clean message, not a stack trace", () => {
  withTempSource("actor A { state x: Number = 0; derived y: Number = x + 1; on ping -> state.x = 1; }\n", (file) => {
    const outDir = mkdtempSync(join(tmpdir(), "still-spec-"));
    try {
      const r = runCli(["build", file, "-o", outDir, "--specialize"]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /Build failed: --specialize: program does not qualify: actor A: derived values not supported/);
      assertNoStackTrace(r.stderr + r.stdout);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

test("cli: --specialize-shape implies --specialize and composes with it", () => {
  const src = `actor Meter { budget cpu 8ms, requests 1000/day; state n: Number = 0; expect ping every 1m else alert after 5m; on ping -> state.n += 1; }\n`;
  withTempSource(src, (file) => {
    for (const flags of [["--specialize-shape"], ["--specialize", "--specialize-shape"], ["--specialize"]]) {
      const outDir = mkdtempSync(join(tmpdir(), "still-shape-"));
      try {
        const r = runCli(["build", file, "-o", outDir, "--no-copy-runtime", ...flags]);
        assert.equal(r.status, 0, `${flags.join(" ")} failed: ${r.stderr}`);
        assert.match(readFileSync(join(outDir, "src", "actors.ts"), "utf8"), /extends DurableObject/, flags.join(" "));
      } finally {
        rmSync(outDir, { recursive: true, force: true });
      }
    }
  });
});

test("cli: missing file and directory paths fail with plain messages", () => {
  const missing = runCli(["check", "does-not-exist.still"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /cannot read 'does-not-exist\.still': no such file/);
  assertNoStackTrace(missing.stderr + missing.stdout);
  const asDir = runCli(["check", "examples"]);
  assert.equal(asDir.status, 1);
  assert.match(asDir.stderr, /cannot read 'examples': is a directory/);
  assertNoStackTrace(asDir.stderr + asDir.stdout);
});

// ---------- engine: silence (interval) expectations ----------

test("engine: compound assignment increments state across events", () => {
  const { engine } = makeEngine(`actor C { budget cpu 8ms; state n: Number = 0; on bump -> state.n += 3; }`, "C");
  engine.handleEvent("bump");
  engine.handleEvent("bump");
  assert.equal(engine.getState()["n"], 6);
});

test("engine: ping feeds expectation, silence fires alert + escalate, ping resets", () => {
  const { engine, setNow } = makeEngine(HOME_SRC, "Home");
  let r = engine.handleEvent("ping");
  assert.equal(r.ok, true);
  assert.equal(engine.getState()["lastSeen"], T0);
  assert.equal(engine.nextAlarmAt, T0 + 600_000);

  // Healthy pings keep pushing the deadline; no alarm fires.
  setNow(T0 + 599_000);
  engine.handleEvent("ping");
  assert.equal(engine.nextAlarmAt, T0 + 599_000 + 600_000);
  assert.deepEqual(engine.alarm(), []);

  // Silence past the timeout fires.
  setNow(T0 + 599_000 + 600_000);
  const fired = engine.alarm();
  assert.ok(fired.some((n) => n.kind === "alert"));
  assert.ok(fired.some((n) => n.kind === "escalate"));
  assert.deepEqual(fired[0].targets, ["owner", "neighbour"]);

  // A new ping resets the episode.
  engine.handleEvent("ping");
  const metaCount = engine.listNotifications().length;
  setNow(T0 + 599_000 + 600_000 + 599_000);
  assert.deepEqual(engine.alarm(), []);
  assert.equal(engine.listNotifications().length, metaCount);
});

test("engine: never-seen expectation fires from creation time", () => {
  const { engine, setNow } = makeEngine(HOME_SRC, "Home");
  setNow(T0 + 600_000);
  const fired = engine.alarm();
  assert.ok(fired.some((n) => n.kind === "alert" && /silence/.test(n.message ?? "")));
});

// ---------- engine: deadline expectations + proof ----------

test("engine: invoice email sets amount/due, reminders fire, matching receipt closes", () => {
  const { engine, setNow } = makeEngine(INVOICE_SRC, "Invoice");
  const due = Date.UTC(2026, 0, 20);
  const r = engine.handleEvent("email", `Invoice total $500.00 due 2026-01-20`);
  assert.equal(r.ok, true);
  assert.equal(engine.getState()["amount"], 500);
  assert.equal(engine.getState()["due"], due);
  assert.equal(engine.nextAlarmAt, due - 259_200_000);

  setNow(due - 259_200_000);
  assert.equal(engine.alarm().filter((n) => n.kind === "remind").length, 1);
  setNow(due);
  assert.equal(engine.alarm().filter((n) => n.kind === "remind").length, 1);

  // Matching receipt = proof -> paid, remaining reminders cancelled.
  engine.handleEvent("email", `Payment received $500.00 on 2026-01-20`);
  assert.equal(engine.getState()["paid"], true);
  assert.equal(engine.nextAlarmAt, null);
  setNow(due + 604_800_000 + 60_000);
  assert.deepEqual(engine.alarm(), []);
});

test("engine: wrong-amount receipt does not close the invoice", () => {
  const { engine } = makeEngine(INVOICE_SRC, "Invoice");
  engine.handleEvent("email", `Total $500.00 due 2026-01-20`);
  engine.handleEvent("email", `Payment received $50.00`);
  assert.notEqual(engine.getState()["paid"], true);
});

// ---------- engine: budgets ----------

test("engine: requests budget rejects beyond limit", () => {
  const src = HOME_SRC.replace("requests 1500/day", "requests 2/day");
  const { engine } = makeEngine(src, "Home");
  assert.equal(engine.handleEvent("ping").ok, true);
  assert.equal(engine.handleEvent("ping").ok, true);
  const third = engine.handleEvent("ping");
  assert.equal(third.ok, false);
  assert.match(third.error ?? "", /requests budget/);
});

test("engine: writes budget rejects state writes beyond limit", () => {
  const src = HOME_SRC.replace("writes 100000/day", "writes 1/day");
  const { engine } = makeEngine(src, "Home");
  assert.equal(engine.handleEvent("ping").ok, true);
  const second = engine.handleEvent("ping");
  assert.equal(second.ok, false);
  assert.match(second.error ?? "", /writes budget/);
});

// ---------- derived values (incremental), run hook, retention, cpu guardrail ----------

const CALC_SRC = `
actor Calc {
  budget cpu 8ms;
  state price: Number = 10;
  state qty: Number = 2;
  state other: Number = 99;
  derived total: Number = price * qty + 1;
  derived grand: Number = total + 5;
  on ping -> state.other = 1;
  on tick -> state.price = 20;
}`;

test("derived: memoized, transitive invalidation only on dependency change", () => {
  const { engine } = makeEngine(CALC_SRC, "Calc");
  assert.equal(engine.getState()["total"], 21);
  assert.equal(engine.getState()["grand"], 26);
  const afterFirst = engine.derivedStats.computations;
  engine.getState();
  engine.getState();
  assert.equal(engine.derivedStats.computations, afterFirst, "no recompute without changes");
  assert.ok(engine.derivedStats.cacheHits > 0);

  // Unrelated field change must not recompute total/grand.
  engine.handleEvent("ping");
  engine.getState();
  assert.equal(engine.derivedStats.computations, afterFirst);

  // Dependency change recomputes transitively.
  engine.handleEvent("tick");
  assert.equal(engine.getState()["total"], 41);
  assert.equal(engine.getState()["grand"], 46);
  assert.ok(engine.derivedStats.computations > afterFirst);
});

test("checker: derived cycle and unknown ref are errors", () => {
  const cyc = analyze(parse(`actor A { derived a: Number = b + 1; derived b: Number = a + 1; }`));
  assert.ok(hasErrors(cyc));
  const unk = analyze(parse(`actor A { derived a: Number = nope + 1; }`));
  assert.ok(hasErrors(unk));
});

test("run hook: customAction fires, cpu wall guardrail trips", () => {
  let now = T0;
  const seen: string[] = [];
  const program = parse(`
    actor Slow {
      budget cpu 1ms;
      state x: Number = 0;
      on ping -> run hook;
    }`);
  const engine = new Engine(toActorConfig(program.actors[0]), new MemoryStore(), {
    phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl,
    now: () => now,
    customAction: (name) => {
      seen.push(name);
      now += 50; // simulate 50ms of work inside the hook
    },
  });
  engine.init();
  const r = engine.handleEvent("ping");
  assert.deepEqual(seen, ["hook"]);
  assert.equal(r.ok, true);
  assert.ok(engine.stats.maxEventWallMs >= 50);
  assert.ok(engine.listNotifications().some((n) => /cpu budget/.test(n.message ?? "")));
});

test("slice: long payload completes in alarm-driven chunks", () => {
  let now = T0;
  const seen: string[] = [];
  const program = parse(`
    actor Bulk {
      budget cpu 8ms;
      state n: Number = 0;
      on email(e) -> slice 100 run processLine;
    }`);
  const engine = new Engine(toActorConfig(program.actors[0]), new MemoryStore(), {
    phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl,
    now: () => now,
    customAction: (_name, item) => { seen.push(item); },
  });
  engine.init();
  const payload = Array.from({ length: 250 }, (_, i) => `line${i}`).join("\n") + "\n";
  const r = engine.handleEvent("email", payload);
  assert.equal(r.ok, true);
  assert.equal(seen.length, 100);
  assert.equal(engine.nextAlarmAt, now);

  // AIMD: completed chunk grows next chunk by 1.25x (100 -> 125 -> done).
  engine.alarm();
  assert.equal(seen.length, 225);
  engine.alarm();
  assert.equal(seen.length, 250);
  engine.alarm();
  assert.equal(seen.length, 250);
  assert.equal(seen[249], "line249");
  assert.equal(engine.stats.slicesCompleted, 1);
  assert.ok(engine.listNotifications().some((n) => /slice processLine complete \(250 items\)/.test(n.message ?? "")));
  assert.equal(engine.nextAlarmAt, null);
});

test("neurons: spendNeurons is a hard daily gate (adapter AI fallback charges through it)", () => {
  const program = parse(INVOICE_SRC); // neurons 200
  const engine = new Engine(toActorConfig(program.actors[0]), new MemoryStore(), { phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl, now: () => T0 });
  engine.init();
  engine.spendNeurons(150);
  assert.equal(engine.neuronsSpentToday(), 150);
  assert.throws(() => engine.spendNeurons(150), /neurons budget exceeded \(200\/day\)/);
  assert.equal(engine.neuronsSpentToday(), 150, "rejected spend does not charge");
});

test("slice checkpointing: a killed chunk resumes within 16 items (Temporal-style heartbeat)", () => {
  const seen: string[] = [];
  let armed = true;
  const store = new MemoryStore();
  const program = parse(`
    actor Bulk {
      budget cpu 8ms;
      on email(e) -> slice 100 run processLine;
    }`);
  const engine = new Engine(toActorConfig(program.actors[0]), store, {
    phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl,
    now: () => T0,
    customAction: (_name, item) => {
      seen.push(item);
      if (armed && item === "line50") {
        armed = false;
        throw new Error("simulated CPU kill");
      }
    },
  });
  engine.init();
  const payload = Array.from({ length: 250 }, (_, i) => `line${i}`).join("\n");
  assert.throws(() => engine.handleEvent("email", payload), /simulated CPU kill/);
  // Progress was checkpointed every 16 items: persisted index is 48,
  // so resume reprocesses at most 50-48+1 = 3 items (<=16 window).
  const persisted = store.get("slice:email:processLine") as { index: number };
  assert.equal(persisted.index, 48);
  engine.handleEvent("email", payload); // resumes from checkpoint
  engine.alarm();
  engine.alarm();
  assert.equal(seen[seen.length - 1], "line249");
  assert.equal(engine.stats.slicesCompleted, 1);
  assert.equal(seen.filter((s) => s === "line48").length, 2, "bounded at-least-once replay");
});

test("retention: notification journal is bounded", () => {
  let now = T0;
  const program = parse(HOME_SRC);
  const engine = new Engine(toActorConfig(program.actors[0]), new MemoryStore(), {
    phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl,
    now: () => now,
    maxNotifications: 3,
  });
  engine.init();
  engine.handleEvent("ping");
  for (let i = 0; i < 4; i++) {
    now += 600_000;
    engine.alarm();
  }
  assert.ok(engine.listNotifications().length <= 3);
});

test("checker: set/mark/now() field-type rules and unknown refs", () => {
  const badSet = analyze(parse(`actor A { state n: Number = 0; on ping -> state.n = "hello"; }`));
  assert.ok(hasErrors(badSet));
  const badMark = analyze(parse(`actor A { state n: Number = 0; on ping -> mark n; }`));
  assert.ok(hasErrors(badMark));
  const badNow = analyze(parse(`actor A { state n: Number = 0; on ping -> state.n = now(); }`));
  // now() is Time; Time->Number is compatible (both numeric ms) — must be OK.
  assert.equal(hasErrors(badNow), false);
  const badNowStr = analyze(parse(`actor A { state s: String = ""; on ping -> state.s = now(); }`));
  assert.ok(hasErrors(badNowStr));
  const unknownRef = analyze(parse(`actor A { state n: Number = 0; on ping -> state.n = missing + 1; }`));
  assert.ok(hasErrors(unknownRef));
});

test("compiler: constant folding of literal derived expressions", () => {
  const cfg = toActorConfig(parse(`actor A { derived x: Number = 2 * 3 + 1; }`).actors[0]);
  assert.deepEqual(cfg.derived?.[0].expr, { kind: "number", value: 7 });
  const cfg2 = toActorConfig(parse(`actor A { state p: Number = 0; derived y: Number = p * 3 + 1; }`).actors[0]);
  assert.equal(cfg2.derived?.[0].expr.kind, "bin");
});

test("coalescing: identical events inside the window are served once", () => {
  let now = T0;
  const program = parse(HOME_SRC);
  const engine = new Engine(toActorConfig(program.actors[0]), new MemoryStore(), {
    phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl,
    now: () => now,
    coalesceWindowMs: 5000,
  });
  engine.init();
  assert.equal(engine.handleEvent("ping").ok, true);
  const writesAfterFirst = engine.stats.logicalWrites;
  now += 1000;
  const dup = engine.handleEvent("ping");
  assert.equal(dup.ok, true);
  assert.equal(engine.stats.coalesced, 1);
  assert.equal(engine.stats.logicalWrites, writesAfterFirst, "no duplicate writes");
  now += 5000;
  engine.handleEvent("ping");
  assert.ok(engine.stats.logicalWrites > writesAfterFirst, "processed again after window");
});

test("edge: slice with empty payload completes immediately and audibly", () => {
  const { engine } = makeEngine(
    `actor Bulk { on email(e) -> slice 100 run processLine; }`,
    "Bulk",
  );
  const r = engine.handleEvent("email", "");
  assert.equal(r.ok, true);
  assert.equal(engine.stats.slicesCompleted, 1);
  assert.ok(engine.listNotifications().some((n) => /complete \(0 items\)/.test(n.message ?? "")));
});

test("edge: slice hook re-entering the same slice does not corrupt progress", () => {
  let now = T0;
  let reentered = false;
  const seen: string[] = [];
  const program = parse(`
    actor Bulk {
      on email(e) -> slice 100 run processLine;
    }`);
  const engine = new Engine(toActorConfig(program.actors[0]), new MemoryStore(), {
    phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl,
    now: () => now,
    customAction: (_name, item) => {
      seen.push(item);
      if (!reentered && item === "line0") {
        reentered = true;
        // Synchronous re-entry into the same slice: must be a no-op.
        engine.handleEvent("email", Array.from({ length: 10 }, (_, i) => `line${i}`).join("\n"));
      }
    },
  });
  engine.init();
  const payload = Array.from({ length: 50 }, (_, i) => `line${i}`).join("\n");
  engine.handleEvent("email", payload);
  assert.equal(seen.length, 50);
  assert.equal(new Set(seen).size, 50, "no duplicates from reentrant call");
});

test("edge: zero durations are checker errors; deep nesting and unterminated tokens are clean parse errors", () => {
  const zero = analyze(parse(`actor A { state t: Time = 0; on ping -> state.t = now(); expect ping every 0s else alert after 10m; }`));
  assert.ok(hasErrors(zero));
  assert.throws(
    () => parse(`actor A { derived n: Number = ${"(".repeat(250)}1${")".repeat(250)}; }`),
    /nesting too deep/,
  );
  assert.throws(() => tokenize('"unterminated'), /unterminated string/);
  assert.throws(() => tokenize("/* unterminated"), /unterminated block comment/);
  // Non-finite literals are lex errors (never silently Infinity -> null config).
  assert.throws(() => tokenize("9".repeat(400)), /too large/);
  assert.throws(() => tokenize(`${"9".repeat(400)}d`), /too large/);
  // Expression node budget: 600-term flat derived is a clean parse error.
  const longExpr = Array.from({ length: 600 }, () => "1").join(" + ");
  assert.throws(() => parse(`actor A { derived y: Number = ${longExpr}; }`), /expression too complex/);
});

test("edge: invoice already past due fires all pending reminders on first alarm", () => {
  const { engine, setNow } = makeEngine(INVOICE_SRC, "Invoice");
  engine.handleEvent("email", `Total $10.00 due 2026-01-02`);
  // Clock is already past due-3d and due; first alarm fires both.
  setNow(Date.UTC(2026, 0, 5));
  const fired = engine.alarm().filter((n) => n.kind === "remind");
  assert.ok(fired.length >= 2, `expected >=2 reminders, got ${fired.length}`);
});

test("edge: alarm-thrown slice resumes on retry from checkpoint", () => {
  let now = T0;
  let armed = true;
  const seen: string[] = [];
  const program = parse(`actor Bulk { on email(e) -> slice 100 run processLine; }`);
  const store = new MemoryStore();
  const engine = new Engine(toActorConfig(program.actors[0]), store, {
    phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl,
    now: () => now,
    customAction: (_n, item) => {
      seen.push(item);
      if (armed && item === "line10") {
        armed = false;
        throw new Error("boom");
      }
    },
  });
  engine.init();
  const payload = Array.from({ length: 30 }, (_, i) => `line${i}`).join("\n");
  assert.throws(() => engine.handleEvent("email", payload), /boom/);
  assert.equal(seen.length, 11); // line0..line10 pushed before the throw
  // Adapter would catch + rearm; engine-level retry via alarm() resumes.
  engine.alarm();
  assert.equal(seen[seen.length - 1], "line29");
  assert.equal(engine.stats.slicesCompleted, 1);
});

test("edge: coalesce cache is bounded", () => {
  const program = parse(HOME_SRC);
  const engine = new Engine(toActorConfig(program.actors[0]), new MemoryStore(), {
    phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl,
    now: () => T0,
    coalesceWindowMs: 10_000_000,
  });
  engine.init();
  for (let i = 0; i < 1200; i++) engine.handleEvent("ping", `payload-${i}`);
  const cache = (engine as unknown as { coalesceCache: Map<string, unknown> }).coalesceCache;
  assert.ok(cache.size <= 1001, `cache bound violated: ${cache.size}`);
});

test("edge: notification sequence continues across wakes (no key collisions)", () => {
  const program = parse(HOME_SRC);
  const cfg = toActorConfig(program.actors[0]);
  const store = new MemoryStore();
  let now = T0;
  const mk = () => {
    const e = new Engine(cfg, store, { phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl, now: () => now });
    e.init();
    return e;
  };
  const w1 = mk();
  w1.handleEvent("ping");
  now += 600_000;
  w1.alarm(); // alert + escalate (2 notifications)
  const w2 = mk(); // simulated wake: brand-new engine, same store
  w2.handleEvent("ping");
  now += 600_000;
  w2.alarm();
  const all = w2.listNotifications(100);
  assert.equal(all.length, 4);
  assert.deepEqual(
    all.map((n) => n.ts),
    [T0 + 600_000, T0 + 600_000, T0 + 1_200_000, T0 + 1_200_000],
  );
});

test("engine: two-stage fixed suspect fires before alert and resets on ping", () => {
  const src = `
    actor Home {
      budget cpu 8ms;
      state lastSeen: Time = 0;
      on ping -> state.lastSeen = now();
      expect ping every 1m else suspect after 3m alert after 10m escalate [owner];
    }`;
  const { engine, setNow } = makeEngine(src, "Home");
  engine.handleEvent("ping");
  setNow(T0 + 180_000);
  const suspectFired = engine.alarm();
  assert.equal(suspectFired.length, 1);
  assert.equal(suspectFired[0].kind, "suspect");
  // No duplicate suspect on re-alarm; alert still pending.
  assert.deepEqual(engine.alarm(), []);
  setNow(T0 + 600_000);
  const alertFired = engine.alarm();
  assert.ok(alertFired.some((n) => n.kind === "alert"));
  // Ping resets both stages.
  engine.handleEvent("ping");
  setNow(T0 + 600_000 + 180_000);
  assert.equal(engine.alarm().filter((n) => n.kind === "suspect").length, 1);
});

test("engine: phi-accrual suspect at phi1 then alert at phi3 (seeded jitter)", () => {
  const src = `
    actor Home {
      budget cpu 8ms;
      state lastSeen: Time = 0;
      on ping -> state.lastSeen = now();
      expect ping every 1m else suspect phi 1.0 alert phi 3.0 escalate [owner];
    }`;
  const { engine, setNow } = makeEngine(src, "Home");
  let t = T0;
  engine.handleEvent("ping");
  for (let i = 0; i < 9; i++) {
    t += i % 2 === 0 ? 55_000 : 65_000;
    setNow(t);
    engine.handleEvent("ping");
  }
  const last = t;
  // Intervals: five 55s + four 65s -> mean 60s, std 5s.
  // suspect threshold ~66.4s, alert ~75.5s, hard cap 600s.
  // Exact-threshold regression: firing at the threshold instant must
  // progress (suspect fires), never spin on the same candidate.
  setNow(last + 65_814);
  assert.equal(engine.alarm().filter((n) => n.kind === "suspect").length, 1);
  setNow(last + 67_000);
  const s = engine.alarm();
  assert.equal(s.filter((n) => n.kind === "suspect").length, 0, "suspect already fired at threshold");
  assert.equal(s.filter((n) => n.kind === "alert").length, 0);
  assert.deepEqual(engine.alarm(), [], "suspect fires once");
  setNow(last + 76_000);
  const a = engine.alarm();
  assert.ok(a.some((n) => n.kind === "alert"));
  const kinds = engine.listNotifications(10).map((n) => n.kind);
  assert.ok(kinds.indexOf("suspect") < kinds.indexOf("alert"));
});

test("checker: suspect must precede alert (fixed and phi forms)", () => {
  const badFixed = analyze(parse(`actor A { state t: Time = 0; on ping -> state.t = now(); expect ping every 1m else suspect after 10m alert after 3m; }`));
  assert.ok(hasErrors(badFixed));
  const badPhi = analyze(parse(`actor A { state t: Time = 0; on ping -> state.t = now(); expect ping every 1m else suspect phi 3.0 alert phi 1.0; }`));
  assert.ok(hasErrors(badPhi));
});

test("slice via workflow: parses, checker sole-action rule, compiler generates workflow class+binding", () => {
  const src = `actor Bulk { on email(e) -> slice 100 run processLine via workflow; }`;
  const program = parse(src);
  const act = program.actors[0].handlers[0].actions[0];
  assert.equal(act.kind, "slice");
  if (act.kind === "slice") assert.equal(act.via, "workflow");

  const mixed = analyze(parse(`actor Bulk { state n: Number = 0; on email(e) -> state.n = 1; slice 100 run p via workflow; }`));
  assert.ok(hasErrors(mixed), "via-workflow slice mixed with other actions must error");

  const out = compile(program);
  assert.match(out.actorsTs, /class BulkSliceWorkflow extends WorkflowEntrypoint/);
  assert.match(out.actorsTs, /runSliceChunks/);
  const wr = out.wrangler as { workflows?: { binding: string; class_name: string }[] };
  assert.deepEqual(wr.workflows, [{ binding: "BULK_SLICE", name: "bulk_slice", class_name: "BulkSliceWorkflow" }]);
  assert.match(out.workerTs, /BulkSliceWorkflow/);

  // Without via: no slice workflow generated.
  const plain = compile(parse(`actor Bulk { on email(e) -> slice 100 run processLine; }`));
  assert.doesNotMatch(plain.actorsTs, /SliceWorkflow/);
});

test("compiler: feature flags select adapter variant (bundle feature elimination)", () => {
  const src = `actor A { state n: Number = 0; }`;
  // Inference default: no parse-due, no uses -> lite variant.
  assert.match(compile(parse(src)).actorsTs, /from "\.\.\/runtime\/do-lite\.js"/);
  assert.match(compile(parse(src), { features: { ai: true, bindings: true } }).actorsTs, /from "\.\.\/runtime\/do\.js"/);
  // Inference: parse-due present -> AI on; uses present -> bindings on.
  const inferred = compile(parse(`actor A { state amount: Number = 0; state due: Time = 0; state paid: Bool = false; uses kv CACHE; on email(e) -> parse-due; }`));
  assert.match(inferred.actorsTs, /from "\.\.\/runtime\/do\.js"/);
  const aiOnly = compile(parse(`actor A { state amount: Number = 0; state due: Time = 0; state paid: Bool = false; on email(e) -> parse-due; }`));
  assert.match(aiOnly.actorsTs, /from "\.\.\/runtime\/do-ai\.js"/);
  assert.match(compile(parse(src), { features: { ai: false, bindings: true } }).actorsTs, /from "\.\.\/runtime\/do-bindings\.js"/);
  assert.match(compile(parse(src), { features: { ai: true, bindings: false } }).actorsTs, /from "\.\.\/runtime\/do-ai\.js"/);
  assert.match(compile(parse(src), { features: { ai: false, bindings: false } }).actorsTs, /from "\.\.\/runtime\/do-lite\.js"/);
});

test("queue consumer: parses, checker requires uses declaration, compiler routes + consumers", () => {
  const src = readFileSync(join(process.cwd(), "examples/queue.still"), "utf8");
  const program = parse(src);
  const h = program.actors[0].handlers[0];
  assert.equal(h.trigger, "queue");
  assert.equal(h.arg, "JOBS");
  assert.equal(hasErrors(analyze(program)), false);

  const undeclared = analyze(parse(`actor W { on queue(JOBS) -> log "x"; }`));
  assert.ok(hasErrors(undeclared));
  const noArg = analyze(parse(`actor W { uses queue JOBS; on queue -> log "x"; }`));
  assert.ok(hasErrors(noArg));

  const out = compile(program);
  assert.match(out.workerTs, /QUEUE_ROUTES/);
  assert.match(out.workerTs, /"jobs"/);
  assert.match(out.workerTs, /async queue\(/);
  assert.match(out.workerTs, /message\.retry\(\)/);
  assert.match(out.workerTs, /message\.ack\(\)/);
  const wr = out.wrangler as { queues?: { producers: unknown[]; consumers: { queue: string }[] } };
  assert.deepEqual(wr.queues?.consumers, [{ queue: "jobs", max_batch_size: 10, dead_letter_queue: "jobs_dlq" }]);
  assert.deepEqual(wr.queues?.producers, [{ binding: "JOBS", queue: "jobs" }]);
});

test("async hooks: drainHooks awaits fire-and-forget hook work and propagates rejection", async () => {
  let hits = 0;
  const program = parse(`actor A { state n: Number = 0; on ping -> run hook; }`);
  const engine = new Engine(toActorConfig(program.actors[0]), new MemoryStore(), {
    phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl,
    now: () => T0,
    customAction: async () => {
      await Promise.resolve();
      hits++;
    },
  });
  engine.init();
  engine.handleEvent("ping");
  assert.equal(hits, 0, "async hook not yet complete synchronously");
  await engine.drainHooks();
  assert.equal(hits, 1);

  const bad = new Engine(toActorConfig(program.actors[0]), new MemoryStore(), {
    phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl,
    now: () => T0,
    customAction: async () => {
      throw new Error("hook boom");
    },
  });
  bad.init();
  bad.handleEvent("ping");
  await assert.rejects(bad.drainHooks(), /hook boom/);
});

test("SerialChain: async units run in arrival order without interleaving", async () => {
  const { SerialChain } = await import("../src/runtime/engine.js");
  const chain = new SerialChain();
  const order: string[] = [];
  const slow = async () => {
    await new Promise((r) => setTimeout(r, 20));
    order.push("slow");
    return 1;
  };
  const fast = async () => {
    order.push("fast");
    return 2;
  };
  const p1 = chain.run(slow);
  const p2 = chain.run(fast);
  assert.deepEqual(await Promise.all([p1, p2]), [1, 2]);
  assert.deepEqual(order, ["slow", "fast"], "fast unit must not overtake slow unit");
  // Rejection does not poison the chain.
  await assert.rejects(chain.run(async () => { throw new Error("x"); }), /x/);
  assert.equal(await chain.run(async () => 3), 3);
});

test("edge: cold-wake init recomputes nextAlarmAt from persisted metas", () => {
  const store = new MemoryStore();
  const program = parse(HOME_SRC);
  const cfg = toActorConfig(program.actors[0]);
  const e1 = new Engine(cfg, store, { phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl, now: () => T0 });
  e1.init();
  e1.handleEvent("ping");
  assert.equal(e1.nextAlarmAt, T0 + 600_000);
  // Simulated wake: fresh engine over the same store must restore the alarm time.
  const e2 = new Engine(cfg, store, { phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl, now: () => T0 });
  e2.init();
  assert.equal(e2.nextAlarmAt, T0 + 600_000);
});

test("notifications carry increasing journal seq (webhook replay cursor basis)", () => {
  const { engine, setNow } = makeEngine(HOME_SRC, "Home");
  engine.handleEvent("ping");
  setNow(T0 + 600_000);
  engine.alarm();
  const seqs = engine.listNotifications(10).map((n) => n.seq);
  assert.deepEqual(seqs, [1, 2]);
});

test("budgets: counters persist across wakes (exact, not buffered-lossy)", () => {
  const src = HOME_SRC.replace("requests 1500/day", "requests 5/day");
  const store = new MemoryStore();
  const cfg = toActorConfig(parse(src).actors[0]);
  const e1 = new Engine(cfg, store, { phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl, now: () => T0 });
  e1.init();
  for (let i = 0; i < 5; i++) assert.equal(e1.handleEvent("ping").ok, true);
  const e2 = new Engine(cfg, store, { phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl, now: () => T0 }); // simulated wake
  e2.init();
  const r = e2.handleEvent("ping");
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /requests budget/);
});

test("slice supersession is notified, not silent", () => {
  const seen: string[] = [];
  const program = parse(`actor Bulk { on email(e) -> slice 2 run processLine; }`);
  const engine = new Engine(toActorConfig(program.actors[0]), new MemoryStore(), {
    phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl,
    now: () => T0,
    customAction: (_n, item) => { seen.push(item); },
  });
  engine.init();
  engine.handleEvent("email", "a0\na1\na2\na3\na4");
  assert.deepEqual(seen, ["a0", "a1"]);
  engine.handleEvent("email", "b0\nb1");
  assert.ok(engine.listNotifications(10).some((n) => /superseded: 3 items dropped/.test(n.message ?? "")));
  assert.equal(engine.stats.slicesSuperseded, 1);
  engine.alarm();
  assert.deepEqual(seen, ["a0", "a1", "b0", "b1"]);
});

test("checker: literal division by zero warns (derived and set expressions)", () => {
  const d = analyze(parse(`actor A { derived y: Number = 1 / 0; }`));
  assert.ok(d.some((x) => x.severity === "warning" && /division by literal zero/.test(x.message)));
  assert.equal(hasErrors(d), false);
  const s = analyze(parse(`actor A { state n: Number = 0; on ping -> state.n = 1 / 0; }`));
  assert.ok(s.some((x) => x.severity === "warning" && /division by literal zero/.test(x.message)));
});

test("notificationsAfter + latestNotificationSeq: cursor scan finds pending incl. orphan rows", () => {
  const { engine, setNow } = makeEngine(HOME_SRC, "Home");
  engine.init();
  engine.handleEvent("ping");
  setNow(T0 + 600_000);
  engine.alarm(); // seqs 1,2
  assert.equal(engine.latestNotificationSeq(), 2);
  assert.deepEqual(engine.notificationsAfter(0).map((n) => n.seq), [1, 2]);
  assert.deepEqual(engine.notificationsAfter(2), []);
  assert.deepEqual(engine.notificationsAfter(1).map((n) => n.seq), [2]);
});

test("notificationsAfter finds rows whose seq never reached meta (orphan case)", () => {
  const store = new MemoryStore();
  store.set("notif:00000007", { seq: 7, ts: T0, kind: "alert", message: "orphan" });
  store.set("meta:notifSeq", 5);
  const cfg = toActorConfig(parse(HOME_SRC).actors[0]);
  const engine = new Engine(cfg, store, { phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl, now: () => T0 });
  assert.equal(engine.latestNotificationSeq(), 5);
  assert.deepEqual(engine.notificationsAfter(5).map((n) => n.seq), [7]);
});

// ---------- durable effects (queue sends) ----------

class TestKv {
  constructor(private readonly m = new MemoryStore()) {}
  get(k: string) {
    return this.m.get(k);
  }
  put(k: string, v: unknown) {
    this.m.set(k, v);
  }
  delete(k: string) {
    this.m.delete(k);
  }
  list(o: { prefix: string; limit?: number; startAfter?: string }) {
    return this.m.list(o.prefix, o);
  }
}

function fxHarness(sent: unknown[], opts?: { failFirstSend?: boolean; workKey?: string }) {
  let fail = opts?.failFirstSend ?? false;
  const transport = {
    send: async (_queue: string, body: unknown) => {
      sent.push(body);
      if (fail) {
        fail = false;
        throw new Error("simulated crash after platform send, before done-mark");
      }
    },
    sendBatch: async (_queue: string, bodies: unknown[]) => {
      sent.push(...bodies);
    },
  };
  const kv = new TestKv();
  const makeFx = () =>
    new DurableFx({
      store: new BlobKvStore(kv),
      actor: "Producer",
      instance: "inst",
      transport,
      workKey: () => opts?.workKey,
    });
  return { kv, makeFx };
}

test("durableFx: crash after send replays the SAME fx; consumer dedupe processes once", async () => {
  const sent: unknown[] = [];
  const { kv, makeFx } = fxHarness(sent, { failFirstSend: true });
  const fx1 = makeFx();
  await assert.rejects(() => fx1.send("jobs", { job: 1 }, { key: "job:1" }), /simulated crash/);
  assert.equal(sent.length, 1);
  const fxOf = (b: unknown) => (b as Record<string, unknown>)["__stillFx"] as string;
  assert.match(fxOf(sent[0]), /^sfx1\.Producer\.inst\.[0-9a-f]{32}\.0$/);
  // Hard kill: discard fx + blob buffer; replay from the journaled intent.
  const fx2 = makeFx();
  const r = await fx2.replayPending();
  assert.deepEqual(r, { sent: 1, remaining: 0 });
  assert.equal(sent.length, 2);
  assert.equal(fxOf(sent[1]), fxOf(sent[0]), "replay resends the identical fx");
  // Consumer: first delivery commits (seen-mark + state ride one flush);
  // redelivery after restart is deduped.
  const cStore1 = new BlobKvStore(kv);
  const seen1 = fxSeenLoad(cStore1);
  assert.equal(fxSeenHas(cStore1, fxOf(sent[0]), seen1), false);
  fxSeenAdd(cStore1, fxOf(sent[0]), 1024, seen1);
  cStore1.flush();
  const cStore2 = new BlobKvStore(kv); // consumer restart
  assert.equal(fxSeenHas(cStore2, fxOf(sent[1])), true);
});

test("durableFx: keyed re-invocation after done does not resend; unkeyed crash-after-send replays same fx", async () => {
  const sent: unknown[] = [];
  const { makeFx } = fxHarness(sent);
  const fx = makeFx();
  const a = await fx.send("jobs", { job: 2 }, { key: "job:2" });
  const b = await fx.send("jobs", { job: 2 }, { key: "job:2" });
  assert.equal(a, b);
  assert.equal(sent.length, 1, "second keyed send is a no-op");
  // Keyed while pending (crash before platform send landed): reuse intent.
  const sent2: unknown[] = [];
  const h2 = fxHarness(sent2, { failFirstSend: true });
  const g1 = h2.makeFx();
  await assert.rejects(() => g1.send("jobs", { job: 3 }, { key: "job:3" }));
  const g2 = h2.makeFx();
  const fxAgain = await g2.send("jobs", { job: 3 }, { key: "job:3" });
  assert.equal(fxAgain, (sent2[0] as Record<string, unknown>)["__stillFx"]);
  assert.equal(g2.pendingCount(), 0);
});

// Phase 4 E2: structural snapshots replace whole-row JSON deep clones.
// Isolation must hold even against a by-reference store (the old clone's
// documented purpose): caller mutation after intent persist, and later
// in-memory row edits, must not rewrite stored state.
test("durableFx (E2): caller body mutation after crash cannot rewrite journaled intent (by-ref store)", async () => {
  const store = new MemoryStore();
  const sent: unknown[] = [];
  let fail = true;
  const transport = {
    send: async (_q: string, body: unknown) => {
      sent.push(body);
      if (fail) { fail = false; throw new Error("simulated crash after platform send, before done-mark"); }
    },
    sendBatch: async () => {},
  };
  const makeFx = () => new DurableFx({ store, actor: "Producer", instance: "inst", transport });
  const body = { job: 7, nested: { x: 1 } };
  const fx1 = makeFx();
  await assert.rejects(() => fx1.send("jobs", body, { key: "job:7" }), /simulated crash/);
  body.nested.x = 999; // caller mutates its object after the intent was journaled
  (body as Record<string, unknown>)["extra"] = "evil";
  const fx2 = makeFx(); // hard kill: replay from stored intent only
  const r = await fx2.replayPending();
  assert.deepEqual(r, { sent: 1, remaining: 0 });
  const replayed = sent[1] as Record<string, unknown>;
  assert.deepEqual(replayed["nested"], { x: 1 }, "replay sends the journaled snapshot, not the mutated caller object");
  assert.equal(replayed["extra"], undefined);
  assert.equal(replayed["job"], 7);
});

test("durableFx (E2): stored snapshot isolated from later in-memory row edits (by-ref store)", async () => {
  const store = new MemoryStore();
  const transport = { send: async () => {}, sendBatch: async () => {} };
  const fx = new DurableFx({ store, actor: "Producer", instance: "inst", transport });
  await fx.send("jobs", { job: 1 }, { key: "job:1" });
  const captured = store.get("fxintent:main") as { nextSeq: number; pending: unknown[]; done: unknown[] };
  assert.equal(captured.nextSeq, 1);
  assert.equal(captured.done.length, 1);
  assert.equal(captured.pending.length, 0);
  // Later sends push/splice the live row arrays; the captured stored
  // snapshot object must not move (crash semantics for by-ref stores).
  await fx.send("jobs", { job: 2 }, { key: "job:2" });
  await fx.send("jobs", { job: 3 }, { key: "job:3" });
  assert.equal(captured.nextSeq, 1, "stored snapshot nextSeq isolated");
  assert.equal(captured.done.length, 1, "stored snapshot done array isolated");
  assert.equal(captured.pending.length, 0, "stored snapshot pending array isolated");
});

test("durableFx: envelope/extract round-trip; non-object bodies wrap", () => {
  const env = fxEnvelope({ instance: "inbox", job: 1 }, "sfx1") as Record<string, unknown>;
  assert.equal(env["__stillFx"], "sfx1");
  const { fx, clean } = fxExtract(env);
  assert.equal(fx, "sfx1");
  assert.deepEqual(clean, { instance: "inbox", job: 1 });
  const wrapped = fxEnvelope("hello", "sfx2") as Record<string, unknown>;
  assert.deepEqual(wrapped, { body: "hello", __stillFx: "sfx2" });
  assert.deepEqual(fxExtract(wrapped).clean, { body: "hello" });
  assert.equal(fxExtract(wrapped).fx, "sfx2");
  assert.equal(fxExtract("plain").fx, undefined);
});

test("fxSeen: FIFO window eviction is bounded and ordered", () => {
  const store = new BlobKvStore(new TestKv());
  const cache = fxSeenLoad(store);
  for (let i = 0; i < 5; i++) fxSeenAdd(store, `fx${i}`, 3, cache);
  assert.equal(fxSeenHas(store, "fx0", cache), false, "oldest evicted");
  assert.equal(fxSeenHas(store, "fx4", cache), true);
  assert.equal(cache.size, 3);
});

// Phase 4 E3: compact fxSeen v2 encoding ({v:2,g,e} grouped sfx1 ids).
test("fxSeen (E3): v2 encoding at cap is <=12KB serialized (was ~55-61KB v1)", () => {
  const store = new MemoryStore();
  const inc = "ab".repeat(16);
  for (let i = 0; i < 1024; i++) fxSeenAdd(store, `sfx1.Home.kitchen.${inc}.${100000 + i}`, 1024, undefined);
  const raw = store.get("meta:fxSeen") as { v?: number };
  assert.equal(raw.v, 2, "stored form is v2");
  const bytes = JSON.stringify(raw).length;
  assert.ok(bytes <= 12288, `serialized fxSeen at cap ${bytes}B <= 12KB`);
  const loaded = fxSeenLoad(store);
  assert.equal(loaded.size, 1024);
  assert.equal(fxSeenHas(store, `sfx1.Home.kitchen.${inc}.100000`), true, "oldest retained at exactly cap");
  assert.equal(fxSeenHas(store, `sfx1.Home.kitchen.${inc}.101023`), true);
});

test("fxSeen (E3): v1 dual-read migrates to v2 on next add; foreign/dotted/leading-zero ids round-trip", () => {
  const store = new MemoryStore();
  const inc = "cd".repeat(16);
  const seed = [`sfx1.A.my.inst.${inc}.7`, `sfx1.A.i.${inc}.007`, "foreign-1", `sfx1.A.i.${inc}.`, "weird,fx.~1"];
  store.set("meta:fxSeen", { ids: seed });
  const loaded = fxSeenLoad(store);
  assert.deepEqual([...loaded], seed, "v1 load preserves order/content");
  fxSeenAdd(store, "foreign-2", 1024, loaded);
  const raw = store.get("meta:fxSeen") as { v?: number; e: unknown[] };
  assert.equal(raw.v, 2, "rewritten as v2 on add");
  assert.deepEqual([...fxSeenLoad(store)], [...seed, "foreign-2"], "round-trip identical incl. edge ids");
});

test("fxSeen (E3): multi-incarnation FIFO eviction matches reference model (reload-per-add)", () => {
  const store = new MemoryStore();
  const incA = "aa".repeat(16);
  const incB = "bb".repeat(16);
  const model: string[] = [];
  const window = 7;
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let step = 0; step < 200; step++) {
    const r = rand();
    const id = r < 0.4 ? `sfx1.A.i1.${incA}.${step}` : r < 0.8 ? `sfx1.B.i2.${incB}.${step}` : `foreign:${step % 3}`;
    fxSeenAdd(store, id, window, undefined); // reload from store every add (encode+decode exercised)
    if (!model.includes(id)) {
      model.push(id);
      while (model.length > window) model.shift();
    }
    assert.deepEqual([...fxSeenLoad(store)], model, `step ${step} id=${id}`);
  }
});

test("chargeWrites: journal rows count against the writes budget (hard gate)", () => {
  const program = parse(`actor A { budget writes 3/day; state n: Number = 0; on ping -> state.n = 1; }`);
  const engine = new Engine(toActorConfig(program.actors[0]), new MemoryStore(), { phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl, now: () => T0 });
  engine.init();
  engine.chargeWrites(3);
  assert.throws(() => engine.chargeWrites(1), /writes budget exceeded/);
});

test("slice hooks receive stable slice work keys (auto-key for durable sends)", () => {
  const metas: (string | undefined)[] = [];
  const program = parse(`actor Bulk { on email(e) -> slice 2 run processLine; }`);
  const engine = new Engine(toActorConfig(program.actors[0]), new MemoryStore(), {
    phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl,
    now: () => T0,
    customAction: (_name, _item, meta) => {
      metas.push(meta?.workKey);
    },
  });
  engine.init();
  engine.handleEvent("email", "a0\na1\na2");
  assert.equal(metas.length, 2);
  assert.match(metas[0] ?? "", /^slice:[0-9a-z]+:0$/);
  assert.match(metas[1] ?? "", /^slice:[0-9a-z]+:1$/);
  assert.equal(metas[0]?.split(":")[1], metas[1]?.split(":")[1], "same payload hash across items");
});

// ---------- cross-actor aggregates ----------

const CLIMATE_SRC = `
actor Climate {
  budget cpu 8ms, writes 100000/day;
  state tempC: Number = 200;
  on reading -> state.tempC = tempC + 1;
  aggregate avgTemp: Number = mean(state.tempC) over area;
  aggregate peakTemp: Number = max(state.tempC) over area every 5s;
}`;

test("aggregate: parser + checker accept valid decl; reject unknown/wrong-type/colliding", () => {
  const program = parse(CLIMATE_SRC);
  assert.equal(program.actors[0].aggregates.length, 2);
  assert.equal(program.actors[0].aggregates[1].everyMs, 5000);
  assert.equal(hasErrors(analyze(program)), false);
  const badField = analyze(parse(CLIMATE_SRC.replace("mean(state.tempC)", "mean(state.nope)")));
  assert.ok(badField.some((d) => d.severity === "error" && /unknown state field 'nope'/.test(d.message)));
  const badType = analyze(parse(`actor A { state s: String = "x"; aggregate g: Number = sum(state.s) over area; }`));
  assert.ok(badType.some((d) => d.severity === "error" && /must be Number\/Time/.test(d.message)));
  const collide = analyze(parse(`actor A { state t: Number = 0; aggregate t: Number = sum(state.t) over area; }`));
  assert.ok(collide.some((d) => d.severity === "error" && /duplicate aggregate/.test(d.message)));
});

test("aggregate core: dedupe, stale ignore, remove tombstone, idle prune, compute", async () => {
  const { applyAggDelta, applyAggRemove, pruneAggIdle, computeAggField, aggValue } = await import("../src/runtime/aggregate.js");
  const members: Record<string, { seq: number; value: number | null; appliedAt: number }> = {};
  assert.equal(applyAggDelta(members, "r1", 1, 200, 1000), true);
  assert.equal(applyAggDelta(members, "r1", 1, 999, 1001), false, "duplicate seq ignored");
  assert.equal(applyAggDelta(members, "r1", 0, 999, 1002), false, "stale seq ignored");
  assert.equal(applyAggDelta(members, "r1", 3, 210, 1003), true, "seq gap accepted (latest absolute wins)");
  assert.equal(applyAggDelta(members, "r2", 1, 190, 1003), true);
  let r = computeAggField(members);
  assert.equal(r.sum, 400);
  assert.equal(r.count, 2);
  assert.equal(r.mean, 200);
  assert.equal(aggValue(r, "max"), 210);
  assert.equal(aggValue(r, "min"), 190);
  assert.equal(applyAggRemove(members, "r2", 2, 2000), true);
  assert.equal(applyAggDelta(members, "r2", 1, 190, 2001), false, "tombstone blocks lagging duplicate");
  r = computeAggField(members);
  assert.equal(r.count, 1);
  assert.equal(r.watermarks["r2"], 2);
  assert.equal(pruneAggIdle(members, 2000 + 10_000, 5_000), true, "r1 idle-pruned (appliedAt 1003)");
  assert.equal(computeAggField(members).count, 0);
});

test("aggregate engine: init registers pending; writes allocate seq; ack clears exact seq only", () => {
  const store = new MemoryStore();
  const cfg = toActorConfig(parse(CLIMATE_SRC).actors[0]);
  const e1 = new Engine(cfg, store, { phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl, now: () => T0 });
  e1.init();
  assert.deepEqual(e1.pendingAggregates(), [{ field: "tempC", seq: 1, value: 200 }]);
  e1.handleEvent("reading");
  assert.deepEqual(e1.pendingAggregates(), [{ field: "tempC", seq: 2, value: 201 }]);
  e1.noteAggAck("tempC", 1); // stale ack: no-op
  assert.equal(e1.pendingAggregates().length, 1);
  e1.noteAggAck("tempC", 2);
  assert.deepEqual(e1.pendingAggregates(), []);
  // Cold wake over same store: seq continues, no re-registration.
  const e2 = new Engine(cfg, store, { phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl, now: () => T0 });
  e2.init();
  assert.deepEqual(e2.pendingAggregates(), []);
  e2.handleEvent("reading");
  assert.deepEqual(e2.pendingAggregates(), [{ field: "tempC", seq: 3, value: 202 }]);
});

test("compiler: large-body events stream into the DO (fetch path above 256KiB)", () => {
  const out = compile(parse(HOME_SRC));
  assert.ok(out.workerTs.includes("evLen > 262144"), "stream-through branch generated");
  assert.ok(out.workerTs.includes('stub.fetch("https://still.internal" + rest, request)'));
  // RPC fast path retained for small payloads.
  assert.ok(out.workerTs.includes("handleStillEvent"));
});

test("durableFx sendBatch: keyed dedupe + crash-after-batch replay resends same fxes", async () => {
  const sent: unknown[] = [];
  let armed = true;
  const kv = new TestKv();
  const transport = {
    send: async (_q: string, body: unknown) => {
      sent.push(structuredClone(body));
    },
    sendBatch: async (_q: string, bodies: unknown[]) => {
      sent.push(...bodies.map((b) => structuredClone(b)));
      if (armed) {
        armed = false;
        throw new Error("crash after batch send, before done-mark");
      }
    },
  };
  const makeFx = () => new DurableFx({ store: new BlobKvStore(kv), actor: "P", instance: "i", transport });
  const fx1 = makeFx();
  await assert.rejects(() => fx1.sendBatch("jobs", [{ n: 1 }, { n: 2 }], { keys: ["job:1", "job:2"] }), /crash after batch/);
  assert.equal(sent.length, 2);
  const fx2 = makeFx();
  await fx2.replayPending();
  assert.equal(sent.length, 4, "both intents resent on replay");
  const fxes = sent.map((b) => (b as Record<string, unknown>)["__stillFx"]);
  assert.equal(fxes[2], fxes[0]);
  assert.equal(fxes[3], fxes[1]);
  // Keyed re-invocation after done: no platform send at all.
  const before = sent.length;
  await fx2.sendBatch("jobs", [{ n: 1 }], { keys: ["job:1"] });
  assert.equal(sent.length, before);
  // Consumer dedupe across the replay duplicates.
  const cStore = new BlobKvStore(new TestKv());
  const cache = fxSeenLoad(cStore);
  let jobs = 0;
  for (const b of sent) {
    const { fx } = fxExtract(b);
    if (fx && fxSeenHas(cStore, fx, cache)) continue;
    jobs++;
    if (fx) fxSeenAdd(cStore, fx, 1024, cache);
    cStore.flush();
  }
  assert.equal(jobs, 2);
});

test("SerialChain: re-entrant run during outer sync prefix still serializes (idle fast-path regression)", async () => {
  const { SerialChain } = await import("../src/runtime/engine.js");
  const chain = new SerialChain();
  const order: string[] = [];
  let innerPromise: Promise<unknown> | undefined;
  const outer = chain.run(async () => {
    order.push("outer-start");
    // Synchronous re-entrant run during outer's sync prefix: must queue
    // BEHIND outer (the placeholder-tail invariant), not execute inline.
    innerPromise = chain.run(async () => {
      order.push("inner");
    });
    await Promise.resolve();
    order.push("outer-end");
  });
  await outer;
  await innerPromise;
  assert.deepEqual(order, ["outer-start", "outer-end", "inner"]);
});

test("SerialChain: idle run starts synchronously; queued runs do not", async () => {
  const { SerialChain } = await import("../src/runtime/engine.js");
  const chain = new SerialChain();
  let started = false;
  const p = chain.run(async () => {
    started = true;
    await new Promise((r) => setTimeout(r, 5));
    return 1;
  });
  assert.equal(started, true, "idle fn invoked synchronously by run()");
  let secondStarted = false;
  const p2 = chain.run(async () => {
    secondStarted = true;
  });
  assert.equal(secondStarted, false, "queued fn deferred until tail settles");
  await p;
  await p2;
  assert.equal(secondStarted, true);
});

test("slice: completed slice does not reload payload row on cold wake", () => {
  class CountingStore extends MemoryStore {
    payloadReads = 0;
    override get(key: string): unknown {
      if (key.startsWith("slicepayload:")) this.payloadReads++;
      return super.get(key);
    }
  }
  const store = new CountingStore();
  const program = parse(`actor Bulk { on email(e) -> slice 2 run processLine; }`);
  const cfg = toActorConfig(program.actors[0]);
  const e1 = new Engine(cfg, store, { phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl, now: () => T0, customAction: () => {} });
  e1.init();
  e1.handleEvent("email", "a0\na1");
  e1.alarm(); // completes (2 items in first chunk -> done)
  const readsAfterDone = store.payloadReads;
  const e2 = new Engine(cfg, store, { phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl, now: () => T0, customAction: () => {} });
  e2.init();
  e2.alarm(); // cold wake over completed slice: must not read payload row
  assert.equal(store.payloadReads, readsAfterDone, "payload row not re-read for completed slice");
});

// ---------- helpers ----------

test("hot path: unlimited budgets cost zero counter writes per ping", () => {
  class CountingStore extends MemoryStore {
    sets = 0;
    override set(k: string, v: unknown): void {
      this.sets++;
      super.set(k, v);
    }
  }
  const run = (src: string) => {
    const program = parse(src);
    const store = new CountingStore();
    const engine = new Engine(toActorConfig(program.actors[0]), store, { phiImpl: { phiAccrual, phiThresholds }, parseDueImpl: parseDueText, parseDueApply: applyParsedImpl, derivedImpl: createDerivedImpl(), aggImpl: createAggEngineImpl(), sliceImplFactory: createSliceImpl, now: () => T0 });
    engine.init();
    store.sets = 0;
    engine.handleEvent("ping");
    return store.sets;
  };
  // requests limited, writes unlimited: meta(1) + state(1) + flushed request counter(1) = 3
  // (counters ride the same blob put in production; MemoryStore counts them separately)
  assert.equal(run(HOME_SRC.replace("writes 100000/day, ", "")), 3);
  // both unlimited: meta(1) + state(1) = 2
  assert.equal(run(HOME_SRC.replace("writes 100000/day, ", "").replace("requests 1500/day", "requests 999999/day").replace("budget cpu 8ms, requests 999999/day", "budget cpu 8ms")), 2);
});

test("parseDueText: currency + labelled amounts and multiple date formats", () => {
  assert.deepEqual(parseDueText("Pay £1,250.50 by 20/01/2026"), { amount: 1250.5, dueMs: Date.UTC(2026, 0, 20) });
  assert.equal(parseDueText("Amount due: 42 on 5 January 2026").amount, 42);
  assert.equal(parseDueText("Amount due: 42 on 5 January 2026").dueMs, Date.UTC(2026, 0, 5));
  assert.equal(parseDueText("no numbers here").amount, undefined);
});

test("WriteBatcher: 1000 sets collapse to few sink writes", () => {
  const sinkSizes: number[] = [];
  const b = new WriteBatcher((entries) => sinkSizes.push(entries.length), { maxBatch: 100 });
  for (let i = 0; i < 1000; i++) b.set(`k${i % 10}`, i);
  b.flush();
  assert.equal(b.stats.sets, 1000);
  assert.ok(b.stats.flushes <= 11, `flushes=${b.stats.flushes}`);
  assert.equal(sinkSizes.reduce((a, x) => a + x, 0), b.stats.entriesFlushed);
});

test("Slicer: processes every item exactly once in bounded chunks", () => {
  let sum = 0;
  const seen = new Set<number>();
  const s = new Slicer(Array.from({ length: 10_000 }, (_, i) => i), 100, (item, idx) => {
    sum += item;
    seen.add(idx);
  });
  s.runAll();
  assert.equal(seen.size, 10_000);
  assert.equal(sum, (9999 * 10000) / 2);
  assert.equal(s.stats.chunks, 100);
});

// ---------- comparison expressions (feature) ----------

test("lexer: comparison and boolean operators tokenize; lone & and | are lex errors", () => {
  const types = tokenize("a < b <= c > d >= e == f != g && h || !i")
    .filter((t) => t.type !== "ident" && t.type !== "eof")
    .map((t) => t.type);
  assert.deepEqual(types, ["lt", "le", "gt", "ge", "eqEq", "bangEq", "ampAmp", "pipePipe", "bang"]);
  assert.throws(() => tokenize("a & b"), /unexpected character '&'/);
  assert.throws(() => tokenize("a | b"), /unexpected character '\|'/);
});

test("parser: comparison precedence — arithmetic binds tighter than comparisons", () => {
  const p = parse(`actor A { state ok: Bool = false; state n: Number = 0; on ping -> state.ok = n + 1 > 2 * 3; }`);
  const act = p.actors[0].handlers[0].actions[0];
  assert.equal(act.kind, "set");
  if (act.kind === "set") {
    assert.equal(act.expr.kind, "cmp");
    if (act.expr.kind === "cmp") {
      assert.equal(act.expr.op, ">");
      assert.equal(act.expr.left.kind, "bin");
      assert.equal(act.expr.right.kind, "bin");
    }
  }
  assert.throws(
    () => parse(`actor A { state ok: Bool = false; state n: Number = 0; on p -> state.ok = n < 1 < 2; }`),
    /comparison operators cannot be chained/,
  );
});

test("checker: comparison operands must be numeric and the result is Bool", () => {
  const ok = analyze(
    parse(`actor A { state n: Number = 0; state due: Time = 0; state ok: Bool = false; state hot: Bool = false; on ping -> state.ok = now() > due; state.hot = n >= 3; }`),
  );
  assert.deepEqual(ok.filter((d) => d.severity === "error"), []);
  const badAssign = analyze(parse(`actor A { state n: Number = 0; on ping -> state.n = n > 1; }`));
  assert.ok(badAssign.some((d) => d.severity === "error" && /cannot assign Bool to state\.n/.test(d.message)));
  const badOperand = analyze(parse(`actor A { state s: String = ""; state ok: Bool = false; on ping -> state.ok = s == 1; }`));
  assert.ok(
    badOperand.some((d) => d.severity === "error" && /comparison '==' operands must be both Number\/Time, both String, or both Bool/.test(d.message)),
  );
  const inDerived = analyze(parse(`actor A { state n: Number = 0; derived d: Number = n > 1; on ping -> state.n = n + 1; }`));
  assert.ok(inDerived.some((d) => d.severity === "error" && /derived 'd': only numbers/.test(d.message)));
});

test("engine: comparison assignments evaluate to booleans (thresholds, deadlines)", () => {
  const src = `actor Gate {
    budget cpu 8ms;
    state n: Number = 0;
    state due: Time = 1000;
    state hot: Bool = false;
    state late: Bool = false;
    state exact: Bool = false;
    on ping -> state.n += 1; state.hot = n >= 2; state.late = now() > due; state.exact = n == 3;
    on cool -> state.n = 0; state.hot = n >= 2;
  }`;
  const { engine, setNow } = makeEngine(src, "Gate", 500);
  engine.handleEvent("ping"); // n=1, now=500 <= 1000
  let st = engine.getState();
  assert.equal(st.n, 1);
  assert.equal(st.hot, false);
  assert.equal(st.late, false);
  assert.equal(st.exact, false);
  setNow(600);
  engine.handleEvent("ping"); // n=2
  st = engine.getState();
  assert.equal(st.hot, true);
  assert.equal(st.late, false);
  setNow(2000);
  engine.handleEvent("ping"); // n=3, now > due
  st = engine.getState();
  assert.equal(st.late, true);
  assert.equal(st.exact, true);
  engine.handleEvent("cool"); // reset then compare against 2 -> false
  st = engine.getState();
  assert.equal(st.n, 0);
  assert.equal(st.hot, false);
});

test("compiler: comparison setExpr emits cmp/setExpr and injects derivedImpl; specialized backends reject it", () => {
  const program = parse(`actor Gate { state n: Number = 0; state hot: Bool = false; on ping -> state.hot = n > 1; }`);
  const compiled = compile(program);
  assert.ok(compiled.actorsTs.includes(`"type": "setExpr"`));
  assert.ok(compiled.actorsTs.includes(`"kind": "cmp"`));
  assert.ok(compiled.actorsTs.includes("derivedImpl()"));
  const q = specializeQualification(program);
  assert.equal(q.ok, false);
  assert.ok(q.reasons.some((r) => r.includes("comparison")));
});

// ---------- emit action (feature) ----------

test("emit: dispatches target handler inline, feeds its expectation, charges one request", () => {
  const src = `actor Pipe {
    budget cpu 8ms, requests 10/day, writes 100/day;
    state n: Number = 0;
    state seen: Time = 0;
    on ping -> emit beat; state.n += 1;
    on beat -> state.seen = now(); log "beat";
    expect beat every 1m else alert after 5m escalate [owner];
  }`;
  const program = parse(src);
  assert.deepEqual(analyze(program).filter((d) => d.severity === "error"), []);
  const { engine, setNow } = makeEngine(src, "Pipe", T0);
  const r = engine.handleEvent("ping");
  assert.equal(r.ok, true);
  assert.equal(r.notifications.length, 1);
  assert.equal(r.notifications[0].message, "beat");
  const st = engine.getState();
  assert.equal(st.n, 1, "action after emit still runs");
  assert.equal(st.seen, T0, "emitted handler ran inline");
  // The emitted beat event fed its silence expectation: the alarm is 5m from the ping.
  setNow(T0 + 60_000);
  engine.handleEvent("ping");
  setNow(T0 + 60_000 + 5 * 60_000 - 1);
  assert.equal(engine.alarm().length, 0);
  setNow(T0 + 60_000 + 5 * 60_000);
  const fired = engine.alarm();
  assert.equal(fired.length, 2); // alert + escalate copy
  assert.equal(engine.statsSnapshot().budgets.requests.spent, 2, "emitted events do not charge requests");
});

test("emit: runs inline at its position in the action list", () => {
  const src = `actor Order {
    state n: Number = 0;
    state snap: Number = 0;
    on ping -> state.n += 1; emit copy; state.n += 10;
    on copy -> state.snap = n;
  }`;
  const { engine } = makeEngine(src, "Order", T0);
  engine.handleEvent("ping");
  const st = engine.getState();
  assert.equal(st.n, 11);
  assert.equal(st.snap, 1, "copy saw state after the first write, before the last");
});

test("checker: emit requires an existing handler and an acyclic graph", () => {
  const missing = analyze(parse(`actor A { state n: Number = 0; on ping -> emit nowhere; }`));
  assert.ok(missing.some((d) => d.severity === "error" && /emit 'nowhere' has no matching 'on nowhere' handler/.test(d.message)));
  const self = analyze(parse(`actor A { state n: Number = 0; on ping -> emit ping; }`));
  assert.ok(self.some((d) => d.severity === "error" && /emit cycle: ping -> ping/.test(d.message)));
  const indirect = analyze(parse(`actor A { state n: Number = 0; on a -> emit b; on b -> emit c; on c -> emit a; }`));
  assert.ok(indirect.some((d) => d.severity === "error" && /emit cycle: a -> b -> c -> a/.test(d.message)));
  const ok = analyze(parse(`actor A { state n: Number = 0; on a -> emit b; on b -> state.n = 1; }`));
  assert.deepEqual(ok.filter((d) => d.severity === "error"), []);
});

test("engine: emit runtime guard rejects cyclic configs that bypass the checker", () => {
  const program = parse(`actor Loop { state n: Number = 0; on a -> emit b; on b -> emit a; }`);
  const engine = new Engine(toActorConfig(program.actors[0]), new MemoryStore(), { now: () => T0 });
  engine.init();
  assert.throws(() => engine.handleEvent("a"), /emit depth exceeded/);
});

test("compiler: emit maps to a runtime action and disqualifies specialized backends", () => {
  const program = parse(`actor P { state n: Number = 0; on a -> emit b; on b -> state.n = 1; }`);
  const compiled = compile(program);
  assert.ok(compiled.actorsTs.includes(`"type": "emit"`));
  assert.ok(compiled.actorsTs.includes(`"trigger": "b"`));
  const q = specializeQualification(program);
  assert.equal(q.ok, false);
  assert.ok(q.reasons.some((r) => r.includes("emit")));
});

test("cert: emit expansion counts emitted handler writes and notifications per event", () => {
  const src = `actor E {
    budget cpu 8ms, writes 100/day, requests 10/day;
    state n: Number = 0;
    on a -> emit b; state.n += 1;
    on b -> state.n += 2; alert "b";
  }`;
  const cert = certificateFor(parse(src));
  const a = cert.actors[0];
  assert.equal(a.boundsDetail.maxWritesPerEvent, 2);
  assert.equal(a.boundsDetail.maxNotifActionsPerEvent, 1);
  assert.equal(a.acceptedEventsPerDayBound, 10, "requests budget is the tighter bound (2 writes/event allows 50)");
});

// ---------- batch events, stats, notification filters (feature) ----------

test("engine: handleEventBatch processes events in order with deferred alarm recompute and budgets", () => {
  const src = `actor B {
    budget cpu 8ms, requests 10/day, writes 10/day;
    state n: Number = 0;
    state last: Time = 0;
    on ping -> state.n += 1; state.last = now();
    expect ping every 1m else alert after 5m escalate [owner];
  }`;
  const { engine, setNow } = makeEngine(src, "B", T0);
  setNow(T0 + 1000);
  const r = engine.handleEventBatch([{ trigger: "ping" }, { trigger: "ping", payload: "x" }, { trigger: "ping" }]);
  assert.equal(r.ok, true);
  assert.equal(r.count, 3);
  assert.equal(r.results.length, 3);
  assert.ok(r.results.every((x) => x.ok));
  assert.equal(engine.getState().n, 3);
  assert.equal(engine.getState().last, T0 + 1000);
  assert.equal(engine.nextAlarmAt, T0 + 1000 + 5 * 60_000);
  const snap = engine.statsSnapshot();
  assert.equal(snap.budgets.requests.spent, 3);
  assert.equal(snap.budgets.writes.spent, 6);
  const r2 = engine.handleEventBatch([{ trigger: "ping" }, { trigger: "ping" }, { trigger: "ping" }]);
  assert.equal(r2.ok, false);
  assert.equal(r2.results[0].ok, true); // writes 8
  assert.equal(r2.results[1].ok, true); // writes 10
  assert.equal(r2.results[2].ok, false);
  assert.match(r2.results[2].error ?? "", /writes budget exceeded/);
  assert.equal(r2.count, 3);
});

test("engine: handleEventBatch rejects malformed and oversized batches before running any event", () => {
  const { engine } = makeEngine(HOME_SRC, "Home");
  const bad = engine.handleEventBatch([{ trigger: "ping" }, { trigger: "" }]);
  assert.equal(bad.ok, false);
  assert.match(bad.error ?? "", /non-empty string 'trigger'/);
  assert.equal(engine.getState().lastSeen, 0, "no partial application");
  const badPayload = engine.handleEventBatch([{ trigger: "ping", payload: 42 as unknown as string }]);
  assert.equal(badPayload.ok, false);
  assert.match(badPayload.error ?? "", /'payload' must be a string/);
  const big = engine.handleEventBatch(Array.from({ length: 1001 }, () => ({ trigger: "ping" })));
  assert.equal(big.ok, false);
  assert.match(big.error ?? "", /batch too large/);
  assert.equal(engine.getState().lastSeen, 0);
  assert.deepEqual(engine.handleEventBatch([]), { ok: true, results: [], notifications: [], count: 0 });
});

test("engine: batch respects the coalescing window per event", () => {
  const program = parse(HOME_SRC);
  const engine = new Engine(toActorConfig(program.actors[0]), new MemoryStore(), { now: () => T0, coalesceWindowMs: 1000 });
  engine.init();
  const r = engine.handleEventBatch([
    { trigger: "ping", payload: "x" },
    { trigger: "ping", payload: "x" },
  ]);
  assert.equal(r.ok, true);
  assert.equal(r.results[0].ok, true);
  assert.equal(r.results[1].notifications.length, 0);
  assert.equal(engine.stats.coalesced, 1);
});

test("compiler: generated worker exposes the batch events route with validation", () => {
  const compiled = compile(parse(HOME_SRC));
  assert.ok(compiled.workerTs.includes(`parts[2] === "events"`));
  assert.ok(compiled.workerTs.includes("handleStillEventBatch"));
  assert.ok(compiled.workerTs.includes("stub.handleStillEventBatch(events)"));
  assert.ok(compiled.workerTs.includes('expected {"events":[...]} or a JSON array of events'));
});

test("engine: notification kind filter, cursor + kind, and stats snapshot", () => {
  const src = `actor S {
    budget cpu 8ms, requests 10/day, writes 5/day;
    state n: Number = 0;
    on ping -> state.n += 1; alert "a1"; log "l1"; log "l2";
    on boom -> alert "b1";
  }`;
  const { engine, setNow } = makeEngine(src, "S", T0);
  setNow(T0 + 10);
  engine.handleEvent("ping");
  setNow(T0 + 20);
  engine.handleEvent("boom");
  assert.deepEqual(engine.listNotifications(100).map((n) => n.kind), ["alert", "log", "log", "alert"]);
  assert.deepEqual(engine.listNotifications(100, 0, "alert").map((n) => n.message), ["a1", "b1"]);
  assert.deepEqual(engine.listNotifications(100, 1, "alert").map((n) => n.message), ["b1"]);
  assert.deepEqual(engine.listNotifications(100, 0, "log").map((n) => n.message), ["l1", "l2"]);
  assert.deepEqual(engine.listNotifications(100, 0, "suspect"), []);
  const seqs = engine.listNotifications(100).map((n) => n.seq as number);
  assert.deepEqual(engine.notificationsAfter(seqs[0], 100, "alert").map((n) => n.message), ["b1"]);
  const snap = engine.statsSnapshot();
  assert.equal(snap.actor, "S");
  assert.equal(snap.stats.logicalWrites, 1);
  assert.deepEqual(snap.budgets.requests, { spent: 2, limit: 10 });
  assert.deepEqual(snap.budgets.writes, { spent: 1, limit: 5 });
  assert.deepEqual(snap.budgets.neurons, { spent: 0, limit: -1 });
  assert.equal(snap.notificationSeq, 4);
  assert.equal(snap.derived.computations, 0);
  assert.equal(snap.nextAlarmAt, null);
});

test("pipeline example: generated app typechecks with the repo toolchain (emit, comparisons, batch route)", () => {
  const dir = mkdtempSync(join(tmpdir(), "still-pipeline-"));
  try {
    const compiled = compile(parse(readFileSync("examples/pipeline.still", "utf8")), { appName: "pipeline" });
    assert.ok(compiled.workerTs.includes("handleStillEventBatch"));
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/actors.ts"), compiled.actorsTs);
    writeFileSync(join(dir, "src/index.ts"), compiled.workerTs);
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          lib: ["ES2022"],
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          skipLibCheck: true,
          types: ["@cloudflare/workers-types"],
        },
        include: ["src/**/*.ts", "runtime/**/*.ts"],
      }),
    );
    symlinkSync(join(process.cwd(), "node_modules"), join(dir, "node_modules"), "dir");
    // Link the compiled runtime modules next to the app the way `still build` copies them.
    symlinkSync(join(process.cwd(), "dist/src/runtime"), join(dir, "runtime"), "dir");
    execFileSync(process.execPath, [join(process.cwd(), "node_modules/typescript/bin/tsc"), "-p", join(dir, "tsconfig.json"), "--noEmit"], {
      encoding: "utf8",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


// ---------- boolean logic + String/Bool equality (language parity with JS) ----------

test("parser: boolean precedence — || < && < comparison < arithmetic; ! binds tightest", () => {
  const p = parse(
    `actor A { state n: Number = 0; state ok: Bool = false; state flag: Bool = false; on ping -> state.ok = n > 1 && n < 5 || !flag; }`,
  );
  const act = p.actors[0].handlers[0].actions[0];
  assert.equal(act.kind, "set");
  if (act.kind !== "set") return;
  assert.equal(act.expr.kind, "logic");
  if (act.expr.kind !== "logic") return;
  assert.equal(act.expr.op, "||");
  assert.equal(act.expr.left.kind, "logic");
  if (act.expr.left.kind === "logic") {
    assert.equal(act.expr.left.op, "&&");
    assert.equal(act.expr.left.left.kind, "cmp");
    assert.equal(act.expr.left.right.kind, "cmp");
  }
  assert.equal(act.expr.right.kind, "not");
  // ! binds tighter than comparison: !flag == other parses as (!flag) == other
  const q = parse(
    `actor B { state flag: Bool = false; state other: Bool = false; state ok: Bool = false; on ping -> state.ok = !flag == other; }`,
  );
  const a2 = q.actors[0].handlers[0].actions[0];
  assert.equal(a2.kind, "set");
  if (a2.kind === "set") {
    assert.equal(a2.expr.kind, "cmp");
    if (a2.expr.kind === "cmp") {
      assert.equal(a2.expr.left.kind, "not");
      assert.equal(a2.expr.right.kind, "ref");
    }
  }
});

test("checker: boolean operators require Bool operands; equality supports String and Bool", () => {
  const ok = analyze(
    parse(`actor A {
      state n: Number = 0; state paid: Bool = false; state name: String = "x"; state other: String = "y"; state ok: Bool = false;
      on ping -> state.ok = paid && n > 0 || !paid; state.ok = name == "x"; state.ok = name != other; state.ok = paid == true; state.ok = !(n > 1);
    }`),
  );
  assert.deepEqual(ok.filter((d) => d.severity === "error"), []);
  const badAnd = analyze(parse(`actor A { state n: Number = 0; state paid: Bool = false; state ok: Bool = false; on ping -> state.ok = n && paid; }`));
  assert.ok(badAnd.some((d) => d.severity === "error" && /logical '&&' operands must be Bool, got Number and Bool/.test(d.message)));
  const badOr = analyze(parse(`actor A { state name: String = "x"; state ok: Bool = false; on ping -> state.ok = name || false; }`));
  assert.ok(badOr.some((d) => d.severity === "error" && /logical '\|\|' operands must be Bool/.test(d.message)));
  const badNot = analyze(parse(`actor A { state n: Number = 0; state ok: Bool = false; on ping -> state.ok = !n; }`));
  assert.ok(badNot.some((d) => d.severity === "error" && /'!' operand must be Bool, got Number/.test(d.message)));
  const badOrder = analyze(parse(`actor A { state name: String = "x"; state ok: Bool = false; on ping -> state.ok = name < "y"; }`));
  assert.ok(badOrder.some((d) => d.severity === "error" && /comparison '<' operands must be Number\/Time/.test(d.message)));
  const badMixed = analyze(parse(`actor A { state paid: Bool = false; state ok: Bool = false; on ping -> state.ok = paid == 1; }`));
  assert.ok(badMixed.some((d) => d.severity === "error" && /comparison '==' operands must be both/.test(d.message)));
  const inDerived = analyze(parse(`actor A { state n: Number = 0; derived d: Number = n > 1 && n < 3; on ping -> state.n = n + 1; }`));
  assert.ok(inDerived.some((d) => d.severity === "error" && /derived 'd': only numbers/.test(d.message)));
});

test("engine: boolean logic and String/Bool equality evaluate correctly", () => {
  const src = `actor Gate {
    budget cpu 8ms;
    state name: String = "kitchen";
    state paid: Bool = false;
    state count: Number = 0;
    state same: Bool = false;
    state diff: Bool = false;
    state paidTrue: Bool = false;
    state both: Bool = false;
    state either: Bool = false;
    state negated: Bool = false;
    state combo: Bool = false;
    on ping -> state.count += 1; state.same = name == "kitchen"; state.diff = name != "kitchen"; state.paidTrue = paid == true; state.both = paid && count >= 2; state.either = paid || count >= 2; state.negated = !paid; state.combo = name == "kitchen" && !paid && (count > 1 || paid);
    on pay -> state.paid = true;
  }`;
  const { engine } = makeEngine(src, "Gate", T0);
  engine.handleEvent("ping");
  let st = engine.getState();
  assert.equal(st.count, 1);
  assert.equal(st.same, true);
  assert.equal(st.diff, false);
  assert.equal(st.paidTrue, false);
  assert.equal(st.both, false);
  assert.equal(st.either, false);
  assert.equal(st.negated, true);
  assert.equal(st.combo, false);
  engine.handleEvent("ping");
  st = engine.getState();
  assert.equal(st.count, 2);
  assert.equal(st.both, false, "&& requires paid");
  assert.equal(st.either, true, "|| satisfied by count >= 2");
  assert.equal(st.combo, true);
  engine.handleEvent("pay");
  engine.handleEvent("ping");
  st = engine.getState();
  assert.equal(st.count, 3);
  assert.equal(st.both, true);
  assert.equal(st.negated, false);
  assert.equal(st.combo, false, "!paid false after pay");
});

test("derived evalBool: && and || short-circuit like JS", () => {
  const impl = createDerivedImpl();
  let reads = 0;
  const getField = (n: string) => {
    reads++;
    return n === "x" ? 1 : 0;
  };
  const stats = { computations: 0, cacheHits: 0 };
  const andExpr = { kind: "logic", op: "&&", left: { kind: "bool", value: false }, right: { kind: "ref", name: "x" } } as const;
  assert.equal(impl.evalBool(andExpr as never, new Map(), new Map(), stats, getField, () => 0), false);
  assert.equal(reads, 0, "right operand not evaluated when && left is false");
  const orExpr = { kind: "logic", op: "||", left: { kind: "bool", value: true }, right: { kind: "ref", name: "x" } } as const;
  assert.equal(impl.evalBool(orExpr as never, new Map(), new Map(), stats, getField, () => 0), true);
  assert.equal(reads, 0, "right operand not evaluated when || left is true");
});

test("compiler: boolean expressions emit logic/not setExpr and disqualify specialized backends", () => {
  const program = parse(
    `actor Gate { state n: Number = 0; state paid: Bool = false; state ok: Bool = false; on ping -> state.ok = paid && n > 1 || !paid; }`,
  );
  const compiled = compile(program);
  assert.ok(compiled.actorsTs.includes(`"type": "setExpr"`));
  assert.ok(compiled.actorsTs.includes(`"kind": "logic"`));
  assert.ok(compiled.actorsTs.includes(`"kind": "not"`));
  assert.ok(compiled.actorsTs.includes("derivedImpl()"));
  const q = specializeQualification(program);
  assert.equal(q.ok, false);
  assert.ok(q.reasons.some((r) => r.includes("comparison/boolean")));
});

// ---------- full-backend perf fixes (regression tests) ----------

test("do-base: maybeAiParse returns synchronously when no AI work applies (hot path skips await)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "still-dobase-"));
  try {
    const stub = join(dir, "stub.mjs");
    writeFileSync(stub, "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n");
    const stubUrl = JSON.stringify(new URL(`file://${stub}`).href);
    const runtimeDir = join(process.cwd(), "dist/src/runtime");
    for (const f of readdirSync(runtimeDir)) {
      if (!f.endsWith(".js")) continue;
      const code = readFileSync(join(runtimeDir, f), "utf8").replace(/from\s+"cloudflare:workers"/g, `from ${stubUrl}`);
      writeFileSync(join(dir, f), code);
    }
    const mod = await import(new URL(`file://${join(dir, "do-base.js")}`).href);
    const out = mod.StillActorBase.prototype.maybeAiParse.call({}, "ping", "payload");
    assert.equal(out, "payload");
    assert.equal(typeof out, "string", "a string return lets handleStillEventInner skip the await entirely");
    // Sync fast path: an actor with no async work handles events end-to-end
    // and writes the blob row as JSON text with single-key budget counters.
    const cfg = toActorConfig(parse(HOME_SRC).actors[0]);
    const Base: any = mod.StillActorBase;
    class TestActor extends Base {
      static __stillConfig = cfg;
    }
    const map = new Map<string, unknown>();
    const kv = {
      get: (k: string) => map.get(k),
      put: (k: string, v: unknown) => map.set(k, v),
      delete: (k: string) => map.delete(k),
      list: (o: { prefix: string }) =>
        new Map([...map.entries()].filter(([k]) => k.startsWith(o.prefix)).sort(([a], [b]) => (a < b ? -1 : 1))),
    };
    const ctx = {
      id: { name: "kitchen" },
      storage: { kv, setAlarm: async () => {}, getAlarm: async () => null, deleteAlarm: async () => {} },
    };
    const inst: any = new (TestActor as any)(ctx, {});
    const r1: any = await inst.handleStillEvent("ping", "");
    assert.equal(r1.ok, true);
    assert.equal(typeof map.get("blob:main"), "string", "blob row is JSON text");
    const blob1 = JSON.parse(map.get("blob:main") as string);
    assert.equal(typeof blob1["state:lastSeen"], "number");
    assert.equal(blob1["budget:counters"][1], 1, "requests counter persisted in budget:counters");
    const r2: any = await inst.handleStillEvent("ping", "");
    assert.equal(r2.ok, true);
    const blob2 = JSON.parse(map.get("blob:main") as string);
    assert.equal(blob2["budget:counters"][1], 2);
    assert.equal(blob2["budget:counters"][2], 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
