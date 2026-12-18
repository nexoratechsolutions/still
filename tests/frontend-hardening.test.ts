import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import ts from "typescript";

import { aimdChunks, certificateFor, CERT_DEFAULT_MAX_ITEMS } from "../src/cert.js";
import { analyze, hasErrors } from "../src/checker.js";
import { compile, normalizeAppName } from "../src/compiler.js";
import { parse } from "../src/parser.js";

const runCli = (args: string[]) => spawnSync("node", ["dist/src/cli.js", ...args], { encoding: "utf8" });

const withTempSource = (body: string, fn: (file: string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), "still-frontend-"));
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

async function loadGeneratedWorker(compiled: { workerTs: string; actorsTs: string }): Promise<{ worker: any; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "still-frontend-worker-"));
  const streamUrl = pathToFileURL(join(process.cwd(), "dist/src/runtime/stream.js")).href;
  const securityUrl = pathToFileURL(join(process.cwd(), "dist/src/runtime/security.js")).href;
  const classNames = [...new Set([...compiled.actorsTs.matchAll(/export class (\w+)/g)].map((m) => m[1]))];
  writeFileSync(join(dir, "actors.mjs"), classNames.map((n) => `export class ${n} {}`).join("\n") + "\n");
  const js = ts.transpileModule(compiled.workerTs, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const rewritten = js
    .replace(/from\s+"[^"]*stream\.js"/g, `from ${JSON.stringify(streamUrl)}`)
    .replace(/from\s+"[^"]*security\.js"/g, `from ${JSON.stringify(securityUrl)}`)
    .replace(/from\s+"\.\/actors\.js"/g, `from ${JSON.stringify(pathToFileURL(join(dir, "actors.mjs")).href)}`);
  writeFileSync(join(dir, "worker.mjs"), rewritten);
  const mod = await import(pathToFileURL(join(dir, "worker.mjs")).href);
  return { worker: mod.default, dir };
}

function assertNoNaN(value: unknown, path = "root"): void {
  if (typeof value === "number") {
    assert.equal(Number.isNaN(value), false, `NaN at ${path}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoNaN(v, `${path}[${i}]`));
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) assertNoNaN(v, `${path}.${k}`);
  }
}

// ---------- compiler ----------

test("compiler: normalizeAppName sanitizes names and wrangler service/name use it", () => {
  assert.equal(normalizeAppName("Sentinel App"), "sentinel-app");
  assert.equal(normalizeAppName("  __My!!App__  "), "my-app");
  assert.equal(normalizeAppName("A__B"), "a-b");
  assert.equal(normalizeAppName("---"), "still-app");
  assert.equal(normalizeAppName("   "), "still-app");
  assert.equal(normalizeAppName(""), "still-app");
  const tooLong = "a".repeat(62) + "-b";
  assert.equal(normalizeAppName(tooLong), "a".repeat(62));
  assert.ok(normalizeAppName("A".repeat(100)).length <= 63);

  const compiled = compile(
    parse(`actor A { uses service API; state n: Number = 0; on ping -> state.n = 1; }`),
    { appName: "Sentinel App" },
  );
  const wr = compiled.wrangler as Record<string, unknown>;
  assert.equal(wr["name"], "sentinel-app");
  assert.deepEqual(wr["services"], [{ binding: "API", service: "sentinel-app" }]);
});

test("compiler: full and specialized workers reject malformed percent-encoded URL parts with 400", async () => {
  const fullSrc = `
actor Home {
  uses workflow MIGRATE;
  state n: Number = 0;
  area quorum 2;
  on ping -> state.n = n + 1;
  on email(e) -> log "mail";
  expect ping every 1m else alert after 10m;
  aggregate avg: Number = mean(state.n) over area;
}`;
  const full = compile(parse(fullSrc));
  assert.match(full.workerTs, /invalid URL encoding/);
  assert.match(full.workerTs, /const _dp = \(s: string\)/);
  const fullLoaded = await loadGeneratedWorker(full);
  try {
    const names: string[] = [];
    const stub = {
      fetch: async () => new Response("do"),
      handleStillEvent: async () => ({ ok: true }),
      handleAreaPing: async () => ({ ok: true }),
    };
    const env = {
      HOME: { getByName: (name: string) => (names.push(name), stub) },
      HOME_AREA: { getByName: () => ({ handleAreaPing: async () => ({ ok: true }) }) },
      HOME_AGGREGATE: { getByName: () => ({ fetch: async () => new Response("agg") }) },
      MIGRATE: {
        create: async (o: { id: string; params?: unknown }) => ({ id: o.id }),
        get: async () => ({ status: async () => ({ ok: true }) }),
      },
    };
    const ctx = { waitUntil: () => {} };
    const malformed = [
      ["https://x/home/%E0%A4%A/state", "GET"],
      ["https://x/home/kitchen/event/%E0%A0", "POST"],
      ["https://x/__workflow/%E0%A0/x", "GET"],
      ["https://x/__workflow/MIGRATE/%E0%A0", "GET"],
      ["https://x/aggregate/%E0%A0/state", "GET"],
      ["https://x/area/%E0%A0/state", "GET"],
    ] as const;
    for (const [url, method] of malformed) {
      const res = await fullLoaded.worker.fetch(
        new Request(url, method === "POST" ? { method, body: "x" } : undefined),
        env,
        ctx,
      );
      assert.equal(res.status, 400, url);
      assert.match(await res.text(), /invalid URL encoding/, url);
    }

    const ok = await fullLoaded.worker.fetch(
      new Request("https://x/home/kit%20chen/event/pi%6Eg", { method: "POST", body: "hi" }),
      env,
      ctx,
    );
    assert.equal(ok.status, 200);
    assert.equal(names.at(-1), "kit chen");
  } finally {
    rmSync(fullLoaded.dir, { recursive: true, force: true });
  }

  const specSrc = `
actor Home {
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else alert after 10m;
}`;
  const spec = compile(parse(specSrc), { specialize: true });
  assert.match(spec.workerTs, /invalid URL encoding/);
  const specLoaded = await loadGeneratedWorker(spec);
  try {
    const gone: string[] = [];
    const env = {
      HOME: {
        getByName: (name: string) => (
          gone.push(name),
          { fetch: async () => new Response("do"), handleStillEvent: async () => ({ ok: true }) }
        ),
      },
    };
    const ctx = { waitUntil: () => {} };
    for (const [url, method] of [
      ["https://x/home/%E0%A4%A/event/ping", "POST"],
      ["https://x/home/kitchen/event/%E0%A0", "POST"],
    ] as const) {
      const res = await specLoaded.worker.fetch(
        new Request(url, { method, body: "x" }),
        env,
        ctx,
      );
      assert.equal(res.status, 400, url);
      assert.match(await res.text(), /invalid URL encoding/, url);
    }
    const ok = await specLoaded.worker.fetch(
      new Request("https://x/home/kit%20chen/event/pi%6Eg", { method: "POST", body: "hi" }),
      env,
      ctx,
    );
    assert.equal(ok.status, 200);
    assert.equal(gone.at(-1), "kit chen");
  } finally {
    rmSync(specLoaded.dir, { recursive: true, force: true });
  }
});

test("compiler: workflow POST route caps body, rejects invalid JSON, and keeps null params on empty body", async () => {
  const compiled = compile(parse(`actor W { uses workflow MIGRATE; state n: Number = 0; on ping -> state.n = 1; }`));
  const { worker, dir } = await loadGeneratedWorker(compiled);
  try {
    const created: { id: string; params?: unknown }[] = [];
    const env = {
      MIGRATE: {
        create: async (o: { id: string; params?: unknown }) => {
          created.push(o);
          return { id: o.id };
        },
        get: async () => ({ status: async () => ({ status: "running" }) }),
      },
    };
    const ctx = { waitUntil: () => {} };
    const url = "https://x/__workflow/MIGRATE/job-1";

    const bad = await worker.fetch(new Request(url, { method: "POST", body: "{not json" }), env, ctx);
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /invalid JSON body/);
    assert.equal(created.length, 0);

    const empty = await worker.fetch(new Request(url, { method: "POST" }), env, ctx);
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { id: "job-1" });
    assert.deepEqual(created.at(-1), { id: "job-1", params: null });

    const good = await worker.fetch(new Request(url, { method: "POST", body: '{"job":7}' }), env, ctx);
    assert.equal(good.status, 200);
    assert.deepEqual(created.at(-1), { id: "job-1", params: { job: 7 } });

    const beforeBig = created.length;
    const big = await worker.fetch(
      new Request(url, { method: "POST", body: "x".repeat(8 * 1024 * 1024 + 1) }),
      env,
      ctx,
    );
    assert.equal(big.status, 413);
    assert.match(await big.text(), /payload too large/);
    assert.equal(created.length, beforeBig);

    const inspect = await worker.fetch(new Request(url), env, ctx);
    assert.equal(inspect.status, 200);
    assert.deepEqual(await inspect.json(), { status: "running" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compiler: email route defaults instance when local part or + split is empty", async () => {
  const compiled = compile(parse(`actor Home { state n: Number = 0; on email(e) -> log "mail"; }`));
  const { worker, dir } = await loadGeneratedWorker(compiled);
  try {
    const seen: string[] = [];
    const env = {
      HOME: {
        getByName: (name: string) => (
          seen.push(name),
          { handleStillEvent: async () => ({ ok: true }) }
        ),
      },
    };
    const send = async (to: string): Promise<string | undefined> => {
      let pending: Promise<unknown> | undefined;
      await worker.email(
        { to, raw: new Response("hello").body },
        env,
        { waitUntil: (p: Promise<unknown>) => { pending = p; } },
      );
      if (pending) await pending;
      return seen.at(-1);
    };
    assert.equal(await send("@example.com"), "default");
    assert.equal(await send("+tag@example.com"), "default");
    assert.equal(await send("shop+tag@example.com"), "shop");
    assert.equal(await send("shop@example.com"), "shop");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- cli ----------

test("cli: diagnosticFromThrown tolerates null, undefined, and primitive thrown values", () => {
  const script = `
const { diagnosticFromThrown } = await import("./dist/src/cli.js");
const out = [null, undefined, 42, "boom", { code: "ENOENT" }, { code: 123 }].map((v) => diagnosticFromThrown(v, "x.still"));
console.log("DIAG:" + JSON.stringify(out));
`;
  const r = spawnSync("node", ["--input-type=module", "-e", script, "dummy", "--version"], {
    encoding: "utf8",
    cwd: process.cwd(),
  });
  assert.equal(r.status, 0, r.stderr);
  const line = r.stdout.split("\n").find((l) => l.startsWith("DIAG:"));
  assert.ok(line, r.stdout);
  const diags = JSON.parse(line.slice(5)) as { severity: string; message: string }[];
  assert.equal(diags.length, 6);
  for (const d of diags) {
    assert.equal(d.severity, "error");
    assert.equal(typeof d.message, "string");
  }
  assert.equal(diags[4].message, "cannot read 'x.still': no such file");
});

test("cli: missing option values, unknown args, and malformed cert options exit 2", () => {
  withTempSource(`actor A { state n: Number = 0; on ping -> state.n = 1; }\n`, (file) => {
    const outDir = mkdtempSync(join(tmpdir(), "still-cli-invalid-"));
    try {
      const badCases: string[][] = [
        ["build", file, "-o"],
        ["build", file, "-o", "--no-auth"],
        ["build", file, "-o", outDir, "--app-name"],
        ["build", file, "-o", outDir, "--app-name", "--no-auth"],
        ["build", file, "-o", outDir, "--hyperdrive-local"],
        ["build", file, "-o", outDir, "--hyperdrive-local", "--no-auth"],
        ["build", file, "-o", outDir, "--unknown-flag"],
        ["check", file, "--unknown"],
        ["check", file, "--json", "--unknown"],
        ["cert", file, "--plan"],
        ["cert", file, "--plan", "--instances", "{}"],
        ["cert", file, "--instances"],
        ["cert", file, "--instances", "--plan", "free"],
        ["cert", file, "--max-items"],
        ["cert", file, "--max-items", "--plan", "free"],
        ["cert", file, "--plan", "enterprise"],
        ["cert", file, "--instances", "[]"],
        ["cert", file, "--instances", "null"],
        ["cert", file, "--instances", '"x"'],
        ["cert", file, "--instances", "5"],
        ["cert", file, "--instances", '{"A":"2"}'],
        ["cert", file, "--instances", '{"A":-1}'],
        ["cert", file, "--instances", '{"A":1.5}'],
        ["cert", file, "--instances", '{"A":null}'],
        ["cert", file, "--max-items", "0"],
        ["cert", file, "--max-items", "-1"],
        ["cert", file, "--max-items", "1.5"],
        ["cert", file, "--max-items", "abc"],
        ["cert", file, "--max-items", "Infinity"],
      ];
      for (const args of badCases) {
        const r = runCli(args);
        assert.equal(r.status, 2, `${args.join(" ")} => status ${r.status}\n${r.stderr}`);
        assert.match(r.stderr, /Usage:/, args.join(" "));
        assertNoStackTrace(r.stderr + r.stdout);
      }
      const ok = runCli(["cert", file, "--plan", "free", "--instances", '{"A":0}', "--max-items", "1"]);
      assert.equal(ok.status, 0, ok.stderr);
      assert.doesNotThrow(() => JSON.parse(ok.stdout));
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

test("cli: --app-name is normalized consistently across package.json, README, and wrangler", () => {
  withTempSource(`actor A { state n: Number = 0; on ping -> state.n = 1; }\n`, (file) => {
    for (const [input, expected] of [
      ["Sentinel App", "sentinel-app"],
      ["  __My!!App__  ", "my-app"],
      ["   ", "still-app"],
      ["", "still-app"],
    ] as const) {
      const outDir = mkdtempSync(join(tmpdir(), "still-cli-appname-"));
      try {
        const r = runCli(["build", file, "-o", outDir, "--no-copy-runtime", "--app-name", input]);
        assert.equal(r.status, 0, r.stderr);
        const pkg = JSON.parse(readFileSync(join(outDir, "package.json"), "utf8")) as { name: string };
        const wr = JSON.parse(readFileSync(join(outDir, "wrangler.jsonc"), "utf8")) as { name: string };
        const readme = readFileSync(join(outDir, "README.md"), "utf8");
        assert.equal(pkg.name, expected, `package.json for ${JSON.stringify(input)}`);
        assert.equal(wr.name, expected, `wrangler name for ${JSON.stringify(input)}`);
        assert.match(readme, new RegExp(`^# ${expected} \\(generated by Still\\)`, "m"));
      } finally {
        rmSync(outDir, { recursive: true, force: true });
      }
    }
  });
});

test("cli: build reports EEXIST when the target path exists as a file", () => {
  withTempSource(`actor A { state n: Number = 0; on ping -> state.n = 1; }\n`, (file) => {
    const outDir = mkdtempSync(join(tmpdir(), "still-cli-eexist-"));
    try {
      writeFileSync(join(outDir, "src"), "not a directory");
      const r = runCli(["build", file, "-o", outDir, "--no-copy-runtime"]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /Build failed: cannot write to/);
      assert.match(r.stderr, /target path exists as a file/);
      assertNoStackTrace(r.stderr + r.stdout);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

// ---------- checker ----------

test("checker: rejects reserved-word and __proto__ actor names with error diagnostics", () => {
  for (const name of ["class", "default", "export", "import", "__proto__"]) {
    const diags = analyze(parse(`actor ${name} { state n: Number = 0; on ping -> state.n = 1; }`));
    assert.equal(hasErrors(diags), true, name);
    assert.ok(
      diags.some((d) => d.severity === "error" && /actor name '__proto__' is reserved|JavaScript reserved word/.test(d.message)),
      `${name}: ${JSON.stringify(diags)}`,
    );
  }
  assert.equal(hasErrors(analyze(parse(`actor ValidName { state n: Number = 0; }`))), false);
});

test("checker: rejects __proto__ state, derived, and aggregate names", () => {
  const stateDiags = analyze(parse(`actor A { state __proto__: Number = 0; }`));
  assert.ok(stateDiags.some((d) => d.severity === "error" && /state field name '__proto__' is reserved/.test(d.message)));

  const derivedDiags = analyze(parse(`actor A { state x: Number = 0; derived __proto__: Number = x + 1; }`));
  assert.ok(derivedDiags.some((d) => d.severity === "error" && /derived value name '__proto__' is reserved/.test(d.message)));

  const aggDiags = analyze(parse(`actor A { state x: Number = 0; aggregate __proto__: Number = mean(state.x) over area; }`));
  assert.ok(aggDiags.some((d) => d.severity === "error" && /aggregate name '__proto__' is reserved/.test(d.message)));
});

test("checker: rejects duplicate runtime expectation names within an actor", () => {
  const dupIntervals = analyze(parse(`
actor A {
  state t: Time = 0;
  on ping -> state.t = now();
  expect ping every 1m else alert after 5m;
  expect ping every 2m else alert after 5m;
}`));
  assert.ok(dupIntervals.some((d) => d.severity === "error" && /duplicate expectation name 'ping'/.test(d.message)));

  const dupDeadlines = analyze(parse(`
actor A {
  state paid: Bool = false;
  state due: Time = 0;
  expect paid by due else remind [due-3d];
  expect paid by due else remind [due];
}`));
  assert.ok(dupDeadlines.some((d) => d.severity === "error" && /duplicate expectation name 'paid'/.test(d.message)));

  const crossKind = analyze(parse(`
actor A {
  state paid: Bool = false;
  state due: Time = 0;
  on paid -> mark paid;
  expect paid every 1m else alert after 5m;
  expect paid by due else remind [due];
}`));
  assert.ok(crossKind.some((d) => d.severity === "error" && /duplicate expectation name 'paid'/.test(d.message)));

  const distinct = analyze(parse(`
actor A {
  state a: Time = 0;
  state b: Time = 0;
  on ping -> state.a = now();
  on tick -> state.b = now();
  expect ping every 1m else alert after 5m;
  expect tick every 1m else alert after 5m;
}`));
  assert.equal(distinct.some((d) => /duplicate expectation name/.test(d.message)), false);
});

// ---------- cert ----------

test("cert: aimdChunks rejects invalid chunk sizes and keeps <=0 item behavior", () => {
  assert.equal(aimdChunks(0, 100), 1);
  assert.equal(aimdChunks(-5, 100), 1);
  assert.equal(aimdChunks(Number.NaN, 100), 1);
  assert.equal(aimdChunks(10_000, 100), 29);
  for (const chunk of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(() => aimdChunks(10, chunk), RangeError, `chunk ${String(chunk)}`);
  }
  assert.throws(() => aimdChunks(Number.POSITIVE_INFINITY, 100), RangeError);
});

test("cert: certificateFor validates options and rejects invalid instances/plan/bounds", () => {
  const program = parse(`actor A { state n: Number = 0; on ping -> state.n = 1; }`);
  const ok = certificateFor(program);
  assert.equal(ok.assumedMaxItemsPerJob, CERT_DEFAULT_MAX_ITEMS);
  assert.equal(ok.plan, "free");

  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "10", null]) {
    assert.throws(
      () => certificateFor(program, { assumedMaxItemsPerJob: bad as unknown as number }),
      RangeError,
      `assumedMaxItemsPerJob ${String(bad)}`,
    );
  }
  for (const bad of [[], null, "x", 5, true]) {
    assert.throws(
      () => certificateFor(program, { instances: bad as unknown as Record<string, number> }),
      RangeError,
      `instances ${String(bad)}`,
    );
  }
  for (const bad of [
    { A: -1 },
    { A: Number.NaN },
    { A: Number.POSITIVE_INFINITY },
    { A: "1" },
    { A: null },
  ]) {
    assert.throws(
      () => certificateFor(program, { instances: bad as unknown as Record<string, number> }),
      RangeError,
      JSON.stringify(bad),
    );
  }
  assert.throws(
    () => certificateFor(program, { plan: "enterprise" as unknown as "free" }),
    /plan/,
  );
  const valid = certificateFor(program, { plan: "paid", instances: { A: 0 }, assumedMaxItemsPerJob: 1 });
  assert.equal(valid.plan, "paid");
  assert.equal(valid.appTotalsPerDay.workerRequestsPerDay, null);
});

test("cert: certificateFor is total (no NaN/hang) for bad-AST interval durations and rejects bad slice chunk", () => {
  const zeroDurations = parse(`
actor A {
  budget requests 10/day, writes 100/day;
  state t: Time = 0;
  on ping -> state.t = now();
  expect ping every 0s else alert after 0s;
}`);
  assert.equal(hasErrors(analyze(zeroDurations)), true);
  assertNoNaN(certificateFor(zeroDurations));

  const negative = parse(`
actor A {
  budget requests 10/day, writes 100/day;
  state t: Time = 0;
  on ping -> state.t = now();
  expect ping every 1m else alert after 1m;
}`);
  const exp = negative.actors[0].expectations[0];
  if (exp.kind === "interval") {
    exp.everyMs = -1;
    exp.afterMs = -1;
    assertNoNaN(certificateFor(negative));
  }

  const badSlice = parse(`actor A { budget requests 10/day; on bulk(e) -> slice 10 run hook; }`);
  const action = badSlice.actors[0].handlers[0].actions[0];
  assert.equal(action.kind, "slice");
  if (action.kind === "slice") action.chunkSize = 0;
  assert.throws(() => certificateFor(badSlice), RangeError);
});
