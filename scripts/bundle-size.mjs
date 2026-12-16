#!/usr/bin/env node
/**
 * Fast deterministic bundle-size probe (esbuild, minified, gzip level 9)
 * for generated full-backend apps, using the compiler API directly (no
 * wrangler dry-run, no runtime copy). Mirrors the entry graph the Worker
 * upload carries: src/index.ts -> src/actors.ts -> runtime/*.js.
 *
 * This is a development probe; the regression gate remains
 * scripts/perf-gate.mjs (wrangler dry-run totals).
 *
 * Usage: node scripts/bundle-size.mjs [--wrangler]
 *   --wrangler  also run `wrangler deploy --dry-run` per variant and print
 *               the Total Upload / gzip line the perf gate parses
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import * as esbuild from "esbuild";
import { compile } from "../dist/src/compiler.js";
import { parse } from "../dist/src/parser.js";

const MINIMAL = "actor P {\n  budget cpu 8ms;\n  state n: Number = 0;\n  on ping -> state.n = n + 1;\n}\n";
const SHAPE_HOME = `actor Home {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  state lastSeen: Time = 0;
  on ping -> state.lastSeen = now();
  expect ping every 1m else suspect after 3m alert after 10m escalate [owner, neighbour];
}
`;

async function measure(name, source, opts) {
  const dir = mkdtempSync(join(tmpdir(), "still-bundle-"));
  try {
    const compiled = compile(parse(source), opts);
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/actors.ts"), compiled.actorsTs);
    writeFileSync(join(dir, "src/index.ts"), compiled.workerTs);
    symlinkSync(join(process.cwd(), "dist/src/runtime"), join(dir, "runtime"), "dir");
    const out = await esbuild.build({
      entryPoints: [join(dir, "src/index.ts")],
      bundle: true,
      format: "esm",
      platform: "neutral",
      mainFields: ["module", "main"],
      conditions: ["workerd", "worker", "browser"],
      minify: true,
      write: false,
      logLevel: "silent",
      external: ["cloudflare:workers", "node:*"],
      absWorkingDir: process.cwd(),
    });
    const bytes = out.outputFiles.reduce((n, f) => n + f.contents.byteLength, 0);
    const gz = out.outputFiles.reduce((n, f) => n + gzipSync(f.contents, { level: 9 }).byteLength, 0);
    return { name, uploadKiB: +(bytes / 1024).toFixed(2), gzipKiB: +(gz / 1024).toFixed(2) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const rows = [];
rows.push(await measure("sentinel full", readFileSync("examples/sentinel.still", "utf8"), {}));
rows.push(await measure("pipeline full", readFileSync("examples/pipeline.still", "utf8"), {}));
rows.push(await measure("minimal full", MINIMAL, {}));
rows.push(await measure("minimal specialized", MINIMAL, { specialize: true }));
rows.push(await measure("minimal shape", MINIMAL, { specialize: true, specializeShape: true }));
rows.push(await measure("home shape", SHAPE_HOME, { specialize: true, specializeShape: true }));
console.log(JSON.stringify(rows, null, 2));

if (process.argv.includes("--wrangler")) {
  const wranglerBin = join(process.cwd(), "node_modules/wrangler/bin/wrangler.js");
  const variants = [
    ["sentinel", readFileSync("examples/sentinel.still", "utf8"), {}],
    ["minimal", MINIMAL, {}],
    ["specializedMinimal", MINIMAL, { specialize: true }],
    ["shapeMinimal", MINIMAL, { specialize: true, specializeShape: true }],
    ["shapeHome", SHAPE_HOME, { specialize: true, specializeShape: true }],
  ];
  const out = [];
  for (const [name, source, opts] of variants) {
    const dir = mkdtempSync(join(tmpdir(), `still-wrangler-${name}-`));
    try {
      const compiled = compile(parse(source), opts);
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, "runtime"), { recursive: true });
      writeFileSync(join(dir, "src/actors.ts"), compiled.actorsTs);
      writeFileSync(join(dir, "src/index.ts"), compiled.workerTs);
      writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify(compiled.wrangler, null, 2) + "\n");
      const runtimeDir = join(process.cwd(), "dist/src/runtime");
      for (const f of readdirSync(runtimeDir)) {
        if (f.endsWith(".js") || f.endsWith(".d.ts")) writeFileSync(join(dir, "runtime", f), readFileSync(join(runtimeDir, f)));
      }
      const text = execFileSync(process.execPath, [wranglerBin, "deploy", "--dry-run"], { cwd: dir, encoding: "utf8", timeout: 300_000 });
      const m = text.match(/Total Upload:\s*([\d.]+) KiB \/ gzip:\s*([\d.]+) KiB/);
      if (!m) throw new Error(`no Total Upload line for ${name}: ${text.slice(-500)}`);
      out.push({ name, uploadKiB: Number(m[1]), gzipKiB: Number(m[2]) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  console.log(JSON.stringify(out, null, 2));
}
