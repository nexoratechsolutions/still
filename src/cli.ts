#!/usr/bin/env node
/** Still CLI: `still check <file.still>` and `still build <file.still> -o <dir>`. */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Program } from "./ast.js";
import { certificateFor, formatCertificateSummary } from "./cert.js";
import { analyze, formatDiagnostics, hasErrors } from "./checker.js";
import type { Diagnostic } from "./checker.js";
import { compile, formatCostReport, normalizeAppName } from "./compiler.js";
import { LexError } from "./lexer.js";
import { ParseError, parse } from "./parser.js";

const POSITION_SUFFIX = / \(line \d+, col \d+\)$/;

/**
 * Turn anything thrown while reading/parsing a source file into one
 * diagnostic, so the CLI never dumps a Node stack trace for a user typo.
 * Parse/Lex errors keep their position; file errors become plain text.
 */
export function diagnosticFromThrown(e: unknown, file: string): Diagnostic {
  const strip = (m: string) => m.replace(POSITION_SUFFIX, "");
  if (e instanceof ParseError) return { severity: "error", message: strip(e.message), line: e.line, col: e.col };
  if (e instanceof LexError) return { severity: "error", message: strip(e.message), line: e.span.line, col: e.span.col };
  const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  if (code === "ENOENT") return { severity: "error", message: `cannot read '${file}': no such file` };
  if (code === "EISDIR") return { severity: "error", message: `cannot read '${file}': is a directory` };
  if (code === "EACCES") return { severity: "error", message: `cannot read '${file}': permission denied` };
  return { severity: "error", message: e instanceof Error ? e.message : String(e) };
}

/**
 * Print one source diagnostic (optionally as check --json payload) and exit 1.
 * Returns `never`, so callers keep definite-assignment without casts.
 */
function abortWithSourceError(e: unknown, file: string, opts: { json?: boolean; label?: string }): never {
  const d = diagnosticFromThrown(e, file);
  if (opts.json) console.log(JSON.stringify({ file, diagnostics: [d], costReport: null, actors: [] }, null, 2));
  else console.error(formatDiagnostics([d]));
  if (opts.label) console.error(opts.label);
  process.exit(1);
  throw new Error("unreachable");
}

function usage(code = 2): never {
  const text = [
    "Still — a framework of expectations and budgets (Cloudflare Workers + Durable Objects).",
    "",
    "Usage:",
    "  still check <file.still> [--json]     parse, check, and print the cost report",
    "  still build <file.still> -o <dir>     generate a deployable Worker app",
    "  still cert <file.still> [options]     print a cost certificate as JSON",
    "",
    "Build options:",
    "  --app-name <name>        name the generated app (default: still-app)",
    "  --hooks                  keep run-hook code in a user-owned src/hooks.ts",
    "  --specialize             emit a self-contained backend for qualifying programs",
    "  --specialize-shape       compact per-shape backend (implies --specialize)",
    "  --specialize-webhook     durable webhook replay for specialized backends",
    "  --no-ai / --no-bindings  drop the AI fallback / bindings modules",
    "  --no-auth                omit the shared-secret token gate",
    "  --assets                 generate a Workers Assets section",
    "  --no-copy-runtime        do not copy runtime modules into the app",
    "",
    "Cert options:",
    "  --plan free|paid         plan limits (default: free)",
    "  --instances '<json>'     per-actor instance counts, e.g. '{\"Home\":10}'",
    "  --max-items N            assumed items per job for slicing bounds",
    "",
    "Other: still --version | --help",
  ].join("\n");
  if (code === 0) console.log(text);
  else console.error(text);
  process.exit(code);
  throw new Error("unreachable");
}

function version(): string {
  try {
    const pkg = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");
    return (JSON.parse(readFileSync(pkg, "utf8")) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * One-time `src/hooks.ts` template: user-owned `run` hook implementations.
 * Lists the hooks the program declares so the file documents itself, but the
 * file is never rewritten once it exists.
 */
function hooksTemplate(program: Program): string {
  const declared = program.actors
    .map((a) => ({
      actor: a.name,
      hooks: [...new Set(a.handlers.flatMap((h) => h.actions.filter((x) => x.kind === "run").map((x) => (x as { kind: "run"; name: string }).name)))],
    }))
    .filter((x) => x.hooks.length > 0);
  const comment = declared.length
    ? declared.map((x) => ` *   ${x.actor}: ${x.hooks.join(", ")}`).join("\n")
    : " *   (this program declares no run actions yet)";
  return [
    "/**",
    " * Still user hooks. Generated once by `still build --hooks`; this file is",
    " * yours — rebuilds never overwrite it.",
    " *",
    " * Declared run hooks:",
    comment,
    " *",
    " * `customAction` is awaited after the event has been applied: throw to make",
    " * the invocation fail (the Durable Object event is retried), or await your",
    " * own I/O. `payload` is the raw event body (for parse-due handlers it is the",
    " * parsed/rewritten text). Keep work idempotent: a retry re-runs it.",
    " */",
    "export async function customAction(actor: string, name: string, payload: string): Promise<void> {",
    "  void actor;",
    "  void name;",
    "  void payload;",
    "}",
    "",
  ].join("\n");
}

function loadAndCheck(file: string) {
  const source = readFileSync(file, "utf8");
  const program = parse(source);
  const diags = analyze(program);
  return { program, diags };
}

function main(argv: string[]): void {
  const [cmd, file, ...rest] = argv;
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    console.log(version());
    return;
  }
  if (cmd === "--help" || cmd === "-h" || cmd === "help") usage(0);
  if (!cmd || !file) usage();

  const takeValue = (i: number): string => {
    const v = rest[i + 1];
    if (v === undefined || v.startsWith("-")) usage();
    return v;
  };

  if (cmd === "check") {
    for (const arg of rest) if (arg !== "--json") usage();
    const json = rest.includes("--json");
    const loaded = (() => {
      try {
        return loadAndCheck(file);
      } catch (e) {
        abortWithSourceError(e, file, { json });
      }
    })();
    const { program, diags } = loaded;
    // Never compile checker-invalid programs (cost report would be garbage).
    const report = hasErrors(diags) ? null : compile(program).costReport;
    if (json) {
      console.log(JSON.stringify({ file, diagnostics: diags, costReport: report, actors: program.actors.map((a) => a.name) }, null, 2));
    } else {
      if (diags.length) console.log(formatDiagnostics(diags));
      if (report) console.log(formatCostReport(report));
      console.log(`\nParsed ${program.actors.length} actor(s). ${diags.filter((d) => d.severity === "error").length} error(s), ${diags.filter((d) => d.severity === "warning").length} warning(s).`);
    }
    if (hasErrors(diags)) process.exit(1);
    return;
  }

  if (cmd === "build") {
    let outDir = "";
    let appName: string | undefined;
    let copyRuntime = true;
    let assets = false;
    let featAi: boolean | undefined;
    let specialize = false;
    let specializeWebhook = false;
    let specializeShape = false;
    let hooksFile = false;
    let featBindings: boolean | undefined;
    let auth = true;
    let hyperdriveLocal: string | undefined;
    let vectorizeRemote = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "-o") { outDir = takeValue(i); i++; }
      else if (rest[i] === "--app-name") { appName = takeValue(i); i++; }
      else if (rest[i] === "--no-copy-runtime") copyRuntime = false;
      else if (rest[i] === "--assets") assets = true;
      else if (rest[i] === "--no-ai") featAi = false;
      else if (rest[i] === "--ai") featAi = true;
      else if (rest[i] === "--no-bindings") featBindings = false;
      else if (rest[i] === "--bindings") featBindings = true;
      else if (rest[i] === "--no-auth") auth = false;
      else if (rest[i] === "--hyperdrive-local") { hyperdriveLocal = takeValue(i); i++; }
      else if (rest[i] === "--vectorize-remote") vectorizeRemote = true;
      else if (rest[i] === "--specialize") specialize = true;
      else if (rest[i] === "--specialize-webhook") specializeWebhook = true;
      else if (rest[i] === "--specialize-shape") specializeShape = true;
      else if (rest[i] === "--hooks") hooksFile = true;
      else usage();
    }
    if (!outDir) usage();
    const resolvedAppName = normalizeAppName(appName ?? "still-app");
    // `--specialize-shape` is a narrower backend inside --specialize, not an
    // alternative to it: `still build --specialize-shape` is accepted and
    // enables both, matching the compiler's shape-implies-specialize rule.
    if (specializeShape) specialize = true;
    const { program, diags } = (() => {
      try {
        return loadAndCheck(file);
      } catch (e) {
        abortWithSourceError(e, file, { label: "Build aborted: the program could not be parsed." });
      }
    })();
    if (diags.length) console.log(formatDiagnostics(diags));
    if (hasErrors(diags)) {
      console.error("Build aborted: semantic errors above.");
      process.exit(1);
    }
    const compiled = (() => {
      try {
        return compile(program, { appName: resolvedAppName, assets, auth, hyperdriveLocal, vectorizeRemote, specialize, specializeWebhook, specializeShape, hooksFile, features: { ai: featAi, bindings: featBindings } });
      } catch (e) {
        // Backend refusals (a program that does not qualify for --specialize)
        // are expected user-facing outcomes, not crashes.
        console.error(`Build failed: ${e instanceof Error ? e.message : String(e)}`);
        return process.exit(1);
      }
    })();
    try {
    const srcDir = join(outDir, "src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, "actors.ts"), compiled.actorsTs);
    writeFileSync(join(srcDir, "index.ts"), compiled.workerTs);
    if (hooksFile) {
      // User-owned: written once, never overwritten by a rebuild.
      const hooksPath = join(srcDir, "hooks.ts");
      if (!existsSync(hooksPath)) {
        writeFileSync(hooksPath, hooksTemplate(program));
        console.log(`Wrote ${hooksPath} (user-owned; rebuilds preserve it)`);
      }
    }
    writeFileSync(join(outDir, "wrangler.jsonc"), JSON.stringify(compiled.wrangler, null, 2) + "\n");
    writeFileSync(join(outDir, "cost-report.json"), JSON.stringify(compiled.costReport, null, 2) + "\n");
    writeFileSync(join(outDir, "certificate.json"), JSON.stringify(compiled.certificate, null, 2) + "\n");
    if (assets) {
      const publicDir = join(outDir, "public");
      mkdirSync(publicDir, { recursive: true });
      const indexPath = join(publicDir, "index.html");
      if (!existsSync(indexPath)) {
        writeFileSync(indexPath, "<!doctype html><title>Still app</title><h1>Still app</h1><p>Replace public/index.html with your assets.</p>\n");
      }
    }
    writeFileSync(
      join(outDir, "tsconfig.json"),
      JSON.stringify(
        {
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
        },
        null,
        2,
      ) + "\n",
    );
    // App-level npm metadata: generated apps are deployable with
    // `npm install && npm run deploy`. Written once so local edits stick.
    const pkgPath = join(outDir, "package.json");
    if (!existsSync(pkgPath)) {
      writeFileSync(
        pkgPath,
        JSON.stringify(
          {
            name: resolvedAppName,
            private: true,
            type: "module",
            scripts: {
              dev: "wrangler dev",
              deploy: "wrangler deploy",
              typecheck: "tsc --noEmit",
            },
            devDependencies: {
              "@cloudflare/workers-types": "^5.20261210.1",
              typescript: "^5.9.3",
              wrangler: "^4.173.1",
            },
          },
          null,
          2,
        ) + "\n",
      );
    }
    const gitignorePath = join(outDir, ".gitignore");
    if (!existsSync(gitignorePath)) {
      writeFileSync(gitignorePath, "node_modules/\n.wrangler/\n.dev.vars\n");
    }
    writeFileSync(
      join(outDir, "README.md"),
      [
        `# ${resolvedAppName} (generated by Still)`,
        ``,
        `Generated from \`${file}\`. Do not edit src/actors.ts by hand — edit the .still file and rebuild.`,
        ``,
        `## Run locally`,
        ``,
        "```bash",
        "npm install",
        "npm run dev",
        "```",
        ``,
        `## Deploy`,
        ``,
        "```bash",
        "npm run deploy",
        "```",
        ``,
        `## Routes`,
        ``,
        "- POST /<actor>/<instance>/event/<trigger>  (body = event payload, e.g. email text for parse-due)",
        "- GET  /<actor>/<instance>/state",
        "- GET  /<actor>/<instance>/notifications",
        "",
        "Set STILL_WEBHOOK_URL (wrangler secret/var) to forward notifications to Telegram/Discord/your relay.",
        ``,
        `See the cost report in cost-report.json.`,
        ``,
      ].join("\n"),
    );
    if (copyRuntime) {
      const runtimeSrc = join(dirname(fileURLToPath(import.meta.url)), "runtime");
      const runtimeDst = join(outDir, "runtime");
      mkdirSync(runtimeDst, { recursive: true });
      for (const f of readdirSync(runtimeSrc)) {
        if (f.endsWith(".js") || f.endsWith(".d.ts")) copyFileSync(join(runtimeSrc, f), join(runtimeDst, f));
      }
      // sourcemaps are optional for the generated app
      void existsSync;
    }
    } catch (e) {
      // Output-path failures (ENOTDIR, EACCES, ENOSPC, ...) are user errors:
      // report the path once instead of dumping a Node stack trace.
      const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
      const detail =
        code === "EEXIST" ? "target path exists as a file"
        : code === "ENOENT" ? "no such file or directory"
        : code === "ENOTDIR" ? "a parent path is not a directory"
        : code === "EACCES" ? "permission denied"
        : code === "ENOSPC" ? "no space left on device"
        : e instanceof Error ? e.message : String(e);
      console.error(`Build failed: cannot write to '${outDir}': ${detail}`);
      process.exit(1);
    }
    console.log(`Built ${program.actors.length} actor(s) -> ${outDir}`);
    console.log(formatCostReport(compiled.costReport));
    console.log(formatCertificateSummary(compiled.certificate).join("\n"));
    return;
  }

  if (cmd === "cert") {
    let plan: "free" | "paid" = "free";
    let instances: Record<string, number> | undefined;
    let assumedMaxItemsPerJob: number | undefined;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--plan") {
        const v = takeValue(i);
        i++;
        if (v !== "free" && v !== "paid") usage();
        plan = v;
      } else if (rest[i] === "--instances") {
        const raw = takeValue(i);
        i++;
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          usage();
        }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) usage();
        const obj = parsed as Record<string, unknown>;
        for (const value of Object.values(obj)) {
          if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) usage();
        }
        instances = obj as Record<string, number>;
      } else if (rest[i] === "--max-items") {
        const raw = takeValue(i);
        i++;
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1) usage();
        assumedMaxItemsPerJob = n;
      } else usage();
    }
    const { program, diags } = (() => {
      try {
        return loadAndCheck(file);
      } catch (e) {
        abortWithSourceError(e, file, { label: "Certificate aborted: the program could not be parsed." });
      }
    })();
    if (hasErrors(diags)) {
      console.error(formatDiagnostics(diags));
      process.exit(1);
    }
    console.log(JSON.stringify(certificateFor(program, { plan, instances, assumedMaxItemsPerJob }), null, 2));
    return;
  }

  if (cmd) console.error(`error: unknown command '${cmd}'`);
  usage();
}

main(process.argv.slice(2));
