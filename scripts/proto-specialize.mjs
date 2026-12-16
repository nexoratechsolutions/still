#!/usr/bin/env node
/**
 * Whole-program specialization prototype for Still.
 *
 * Question: does emitting minimal, per-program-shape actor classes
 * (partially evaluating the general engine against the static program
 * config) beat the current "generated config + general engine" model
 * on bundle bytes, module parse time, and warm/cold per-event CPU by
 * enough to justify the compiler complexity?
 *
 * What this script does (prints ONE JSON report to stdout; logs go to
 * stderr):
 *   1. Builds the CURRENT generated apps with the real CLI
 *      (examples/sentinel.still, examples/e2e.still, plus a synthesised
 *      sentinel-Home-only program so the interval-only shape can be
 *      compared like-for-like) and bundles them with esbuild --metafile
 *      (minified + unminified), exactly like scripts/bundle-audit.mjs.
 *   2. Writes a HAND-SPECIALIZED minimal implementation for the
 *      interval-only Home actor (state+expectation meta+counters in one
 *      object, alarm scheduling inline, no general engine, no handler
 *      maps, budget code emitted only when the program declares finite
 *      budgets) for both the e2e shape (2000ms/2s, unlimited budgets)
 *      and the sentinel-Home shape (600000ms/10m, finite budgets), and
 *      bundles it with the same esbuild flags. The specialised worker
 *      shell keeps the generated worker's auth/stream/area-throttle
 *      behaviour (same runtime/security.js + runtime/stream.js copies)
 *      so the delta isolates actor/engine/adapter specialisation.
 *      SCOPE, honestly: e2e-specialised is full-program parity for
 *      e2e.still (Home + HomeAreaWatch + worker routes it uses).
 *      sentinel-home-specialised is component parity for the Home actor
 *      only; Invoice (deadline + parse-due + AI) is omitted by design
 *      because it is not interval-only. There is deliberately NO
 *      "specialised sentinel-full" bundle: a mixed program still needs
 *      the general engine (or a second deadline template) for Invoice,
 *      which is one of the findings.
 *   3. Measures vm.SourceTextModule parse/compile time (median of many
 *      parses, interleaved across variants) for every bundle.
 *   4. Simulates both logic paths in Node with counting stores:
 *      general = dist Engine over dist BlobKvStore over a counting KV
 *      (the production DO composition minus platform alarm/RPC calls);
 *      specialised = hand-written logic in this script mirroring the
 *      specialised bundle source. Reports warm per-event µs, cold
 *      construct+init+first-event µs, and store ops per 1000 events.
 *      Parity checks (state, next alarm, alarm notifications/budget
 *      rejection) run first and THROW if the two paths diverge.
 *   5. Quantifies dead/unused code retained in each CURRENT bundle:
 *      exact per-module bytesInOutput from the metafile, plus
 *      engine/do-base subsystem segments measured as contiguous byte
 *      ranges in the unminified dist files and scaled by the module's
 *      minify ratio (ESTIMATES, ±~20%, disjoint segments only), gated
 *      by feature predicates computed from the parsed program configs.
 *
 * Prerequisite: `npm run build` (this script runs it unless --no-build).
 * vm.SourceTextModule needs --experimental-vm-modules; the script
 * re-execs itself with that flag when needed.
 *
 * Usage:
 *   node scripts/proto-specialize.mjs [--out DIR] [--no-build]
 * Output dir defaults to $PROTO_SPECIALIZE_DIR or /tmp/proto-specialize.
 * See docs/PROTO-SPECIALIZE.md for the verdict this measurement feeds.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { performance } from "node:perf_hooks";

const SELF = fileURLToPath(import.meta.url);
if (!vm.SourceTextModule) {
  if (process.env.STILL_PROTO_REEXEC) throw new Error("vm.SourceTextModule unavailable even with --experimental-vm-modules (Node >= 18 required)");
  const child = spawnSync(process.execPath, ["--experimental-vm-modules", SELF, ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, STILL_PROTO_REEXEC: "1" },
  });
  process.exit(child.status ?? 1);
}
// Loaded after the re-exec guard: these are the built dist modules.
const distParser = await import(new URL("../dist/src/parser.js", import.meta.url).href);
const distCompiler = await import(new URL("../dist/src/compiler.js", import.meta.url).href);
const distEngine = await import(new URL("../dist/src/runtime/engine.js", import.meta.url).href);
const distBlob = await import(new URL("../dist/src/runtime/blobstore.js", import.meta.url).href);
const { Engine } = distEngine;
const { BlobKvStore } = distBlob;
const { parse } = distParser;
const { toActorConfig } = distCompiler;

const root = resolve(dirname(SELF), "..");
const argv = process.argv.slice(2);
let outBase = process.env.PROTO_SPECIALIZE_DIR ?? "/tmp/proto-specialize";
let doBuild = true;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--out") outBase = argv[++i] ?? outBase;
  else if (argv[i] === "--no-build") doBuild = false;
  else if (argv[i] === "-h" || argv[i] === "--help") {
    console.log("Usage: node scripts/proto-specialize.mjs [--out DIR] [--no-build]");
    process.exit(0);
  } else {
    console.error(`unknown argument: ${argv[i]}`);
    process.exit(2);
  }
}
outBase = resolve(outBase);
const log = (...a) => console.error(...a);

function run(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...opts });
  } catch (e) {
    const out = `${e.stdout ?? ""}${e.stderr ?? ""}`.trim();
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${e.status}): ${out.slice(0, 4000)}`);
  }
}

if (doBuild || !existsSync(join(root, "dist/src/runtime/engine.js"))) {
  log("[proto-specialize] npm run build ...");
  run("npm", ["run", "build"], { cwd: root });
}

const esbuildBin = [join(root, "node_modules/.bin/esbuild"), join(root, "node_modules/esbuild/bin/esbuild")].find((p) => existsSync(p));
if (!esbuildBin) throw new Error("esbuild not found; run npm install first");
const esbuildVersion = run(esbuildBin, ["--version"], { cwd: root }).trim();

mkdirSync(outBase, { recursive: true });

// ---------------------------------------------------------------------------
// Program sources
// ---------------------------------------------------------------------------
const SENTINEL_HOME_SOURCE = `// Synthesised by proto-specialize: sentinel's Home actor verbatim
// (examples/sentinel.still lines 5-13), so the interval-only shape can
// be compared current-vs-specialised like-for-like.
actor Home {
  budget cpu 8ms, writes 100000/day, requests 1500/day;
  area quorum 3;
  state lastSeen: Time = 0;

  on ping -> state.lastSeen = now();

  expect ping every 1m else alert after 10m escalate [owner, neighbour];
}
`;
const sentinelHomeAbs = join(outBase, "_sources/sentinel-home.still");
mkdirSync(dirname(sentinelHomeAbs), { recursive: true });
writeFileSync(sentinelHomeAbs, SENTINEL_HOME_SOURCE);

const CURRENT_APPS = [
  { key: "sentinel", label: "examples/sentinel.still (Home interval+area, Invoice deadline+parse-due)", sourceAbs: join(root, "examples/sentinel.still"), sourceText: readFileSync(join(root, "examples/sentinel.still"), "utf8") },
  { key: "e2e", label: "examples/e2e.still (Home interval+area only)", sourceAbs: join(root, "examples/e2e.still"), sourceText: readFileSync(join(root, "examples/e2e.still"), "utf8") },
  { key: "sentinelHome", label: "synthesised sentinel-Home-only (same source as specialised sentinelHome)", sourceAbs: sentinelHomeAbs, sourceText: SENTINEL_HOME_SOURCE },
];

// ---------------------------------------------------------------------------
// Specialised shapes (compile-time constants for the hand-written backend)
// ---------------------------------------------------------------------------
const SHAPES = {
  e2e: {
    actor: "Home", event: "ping", afterMs: 2000, timeoutMs: 2000, quorum: 3, everyMs: 1000,
    escalateTo: ["owner"], cpuMs: 8, budgets: null, // unlimited: budget code is folded away entirely
  },
  sentinelHome: {
    actor: "Home", event: "ping", afterMs: 600000, timeoutMs: 600000, quorum: 3, everyMs: 60000,
    escalateTo: ["owner", "neighbour"], cpuMs: 8, budgets: { requests: 1500, writes: 100000 },
  },
};
// Bench clock step = the shape's real ping interval (everyMs). Using an
// arbitrary 997ms step for sentinelHome would exhaust its 1500/day
// request budget within the warmup and measure the fast REJECTION path
// instead of the ping path (discovered during prototyping: finite-
// budget general path appeared 12x faster than unlimited purely
// because most events were being rejected at consumeRequest).

/**
 * The hand-specialised backend output. This is deliberately what a
 * compiler template for "single interval expectation, simple setNow
 * handler, no phi/suspect/slice/derived/run/parseDue" would emit:
 * constants as literals, trigger dispatch folded to one comparison,
 * state+meta+counters in ONE persisted object, alarm next-time inline
 * (with the engine's alarm-sync quantization retained), budget code
 * present ONLY for finite budgets, no SerialChain (handler body has no
 * awaits, so DO input gates suffice), no handler/action/expectation
 * loops, no config object. Worker shell mirrors the generated worker
 * for this shape (auth, fast-path parse, area route+throttle, RPC).
 * NOTE: this source intentionally contains no backticks/${} so it can
 * live inside a template literal below.
 */
function specializedSource(s) {
  const esc = JSON.stringify(s.escalateTo);
  const throttle = Math.min(60_000, Math.max(250, Math.floor(s.timeoutMs / 4))); // folded at compile time
  const budgetBlock = s.budgets
    ? `
    this._dayRoll(now);
    if (m.req >= ${s.budgets.requests}) { this._persist(); return { ok: false, error: "requests budget exceeded (${s.budgets.requests}/day)", notifications: [] }; }
    m.req++; this._dirty = true;
    if (trigger === EVENT) {
      if (m.writes >= ${s.budgets.writes}) { this._persist(); return { ok: false, error: "writes budget exceeded (${s.budgets.writes}/day)", notifications: [] }; }
      m.writes++; this._dirty = true;`
    : `
    if (trigger === EVENT) {`;
  return `// Hand-specialised by scripts/proto-specialize.mjs prototyping what a
// specialised Still backend would emit for this one shape:
// single interval expectation, setNow handler, no phi/suspect/
// slice/derived/run/parseDue. Constants folded; no general engine.
import { DurableObject } from "cloudflare:workers";
import { isAuthorized, contentLengthOk } from "../runtime/security.js";
import { collectStreamText } from "../runtime/stream.js";

const EVENT = ${JSON.stringify(s.event)};
const AFTER_MS = ${s.afterMs};
const TIMEOUT_MS = ${s.timeoutMs};
const QUORUM = ${s.quorum};
const ESCALATE = ${esc};
const CPU_MS = ${s.cpuMs};
const THROTTLE_MS = ${throttle}; // compiler-folded: min(60000, max(250, timeoutMs/4))
const areaLastPing = new Map();

export class ${s.actor} extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.kv = ctx.storage.kv;
    this.env = env;
    let m = this.kv.get("main");
    if (!m || typeof m !== "object") {
      m = { v: 1, lastSeen: 0, createdAt: Date.now(), lastAt: 0, alerted: false, alertCount: 0, lastFiredAt: 0, suspectFired: false, notifSeq: 0, notifications: [], ${s.budgets ? 'dayIdx: 0, req: 0, writes: 0, ' : ""}alarmNext: 0 };
      this.kv.put("main", m);
    }
    if (!m.lastAt) m.lastAt = m.createdAt;
    this.main = m;
    this._dirty = false;
    this._synced = typeof m.alarmNext === "number" && m.alarmNext ? m.alarmNext : undefined;
    void this._syncAlarm();
  }
  _nextAlarm() {
    const m = this.main;
    return m.alerted ? (m.lastFiredAt ? m.lastFiredAt + AFTER_MS : null) : (m.lastAt ?? m.createdAt) + AFTER_MS;
  }
  async _syncAlarm() {
    const next = this._nextAlarm();
    if (this._synced === next) return;
    if (next !== null && typeof this._synced === "number" && this._synced <= next) return; // quantization: existing alarm fires early, rechecks, reschedules
    try {
      if (next === null) await this.ctx.storage.deleteAlarm(); else await this.ctx.storage.setAlarm(next);
      this._synced = next;
      this.main.alarmNext = next;
    } catch { this._synced = undefined; }
  }
  _persist() { if (this._dirty) { this.kv.put("main", this.main); this._dirty = false; } }${s.budgets ? `
  _dayRoll(now) {
    const idx = Math.floor(now / 86400000); // cached day index: no Date allocation per event (mirrors engine dayCache)
    if (this.main.dayIdx !== idx) { this.main.dayIdx = idx; this.main.req = 0; this.main.writes = 0; this._dirty = true; }
  }` : ""}
  _notify(n) {
    const m = this.main;
    this._dirty = true;
    m.notifSeq++;
    m.notifications.push(n);
    if (m.notifications.length > 1000) m.notifications.splice(0, m.notifications.length - 1000);
    const url = this.env && this.env["STILL_WEBHOOK_URL"];
    if (typeof url === "string" && url) void fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(n) }).catch(() => {});
  }
  async handleStillEvent(trigger, payloadText) {
    const t0 = Date.now();
    const now = t0;
    const m = this.main;
    const before = m.notifications.length;${budgetBlock}
      m.lastSeen = now; m.lastAt = now; m.alerted = false; m.alertCount = 0; m.suspectFired = false; this._dirty = true;
    }
    if (now - t0 > CPU_MS) this._notify({ ts: now, kind: "log", message: "cpu budget approx exceeded: ~" + (now - t0) + "ms > " + CPU_MS + "ms budget" });
    this._persist();
    void this._syncAlarm();
    return { ok: true, notifications: m.notifications.slice(before) };
  }
  async alarm() {
    this._synced = undefined; // platform consumed the fired alarm
    const now = Date.now();
    const m = this.main;
    const base = m.lastAt ?? m.createdAt;
    const elapsed = now - base;
    if (!m.alerted && elapsed >= AFTER_MS) {
      m.suspectFired = true; m.alerted = true; m.alertCount = 1; m.lastFiredAt = now;
      const n = { ts: now, kind: "alert", expectation: EVENT, message: "silence: no '" + EVENT + "' for " + elapsed + "ms", targets: ESCALATE, alertCount: 1 };
      this._notify(n);
      if (ESCALATE.length > 0) this._notify({ ...n, kind: "escalate", ts: now });
    } else if (m.alerted && m.lastFiredAt && now - m.lastFiredAt >= AFTER_MS) {
      m.alertCount++;
      m.lastFiredAt = now;
      this._notify({ ts: now, kind: "alert", expectation: EVENT, message: "still silent: no '" + EVENT + "'", targets: ESCALATE, alertCount: m.alertCount });
    }
    this._persist();
    await this._syncAlarm();
  }
  async fetch(request) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (request.method === "POST" && parts[0] === "event" && parts[1]) {
      let text = "";
      if (request.body) {
        try { text = await collectStreamText(request.body, 8 * 1024 * 1024); }
        catch { return new Response("payload too large", { status: 413 }); }
      }
      const r = await this.handleStillEvent(parts[1], text);
      return Response.json(r, { status: r.ok ? 200 : 429 });
    }
    if (request.method === "GET" && parts[0] === "state") return Response.json({ actor: ${JSON.stringify(s.actor)}, state: { lastSeen: this.main.lastSeen } });
    if (request.method === "GET" && parts[0] === "notifications") return Response.json({ notifications: this.main.notifications });
    return new Response("Still actor. POST /event/<trigger>, GET /state, GET /notifications", { status: 404 });
  }
}

export class ${s.actor}AreaWatch extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.kv = ctx.storage.kv;
    this.env = env;
    let m = this.kv.get("main");
    if (!m || typeof m !== "object") { m = { members: {}, notifications: [], alertedSig: null }; this.kv.put("main", m); }
    this.main = m;
  }
  _status(now) {
    const silent = [];
    let next = null;
    const ids = Object.keys(this.main.members);
    for (const id of ids) {
      const last = this.main.members[id];
      if (now - last >= TIMEOUT_MS) silent.push(id);
      else { const d = last + TIMEOUT_MS; if (next === null || d < next) next = d; }
    }
    return { silentIds: silent, isAreaOutage: ids.length >= QUORUM && silent.length >= QUORUM, nextDeadlineMs: next };
  }
  async _scheduleNext() {
    const st = this._status(Date.now());
    const next = st.nextDeadlineMs ?? (st.silentIds.length ? Date.now() + TIMEOUT_MS : null);
    const cur = await this.ctx.storage.getAlarm().catch(() => null);
    if (next === null) { if (cur !== null) await this.ctx.storage.deleteAlarm().catch(() => {}); return; }
    if (cur !== null && cur <= next) return;
    await this.ctx.storage.setAlarm(next);
  }
  async handleAreaPing(instance) {
    this.main.members[instance] = Date.now();
    this.kv.put("main", this.main);
    await this._scheduleNext();
    return { ok: true, members: Object.keys(this.main.members).length };
  }
  async alarm() {
    try {
      const now = Date.now();
      for (const id of Object.keys(this.main.members)) if (now - this.main.members[id] > TIMEOUT_MS * 20) delete this.main.members[id];
      const st = this._status(now);
      const sig = st.silentIds.join(",");
      if (st.isAreaOutage) {
        if (this.main.alertedSig !== sig) {
          this.main.notifications.push({ ts: now, kind: "area-outage", actor: ${JSON.stringify(s.actor)}, silent: st.silentIds, members: Object.keys(this.main.members).length, quorum: QUORUM });
          this.main.alertedSig = sig;
          this.kv.put("main", this.main);
          const url = this.env && this.env["STILL_WEBHOOK_URL"];
          if (typeof url === "string" && url) void fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(this.main.notifications[this.main.notifications.length - 1]) }).catch(() => {});
        }
      } else if (this.main.alertedSig !== null) { this.main.alertedSig = null; this.kv.put("main", this.main); }
      await this._scheduleNext();
    } catch {
      try { await this.ctx.storage.setAlarm(Date.now() + 1000); } catch {}
    }
  }
  async fetch(request) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (request.method === "POST" && parts[0] === "ping") {
      const instance = await request.text();
      return Response.json(await this.handleAreaPing(instance || "default"));
    }
    if (request.method === "GET" && parts[0] === "state") return Response.json({ actor: ${JSON.stringify(s.actor)}, members: this.main.members, status: this._status(Date.now()), notifications: this.main.notifications.length });
    if (request.method === "GET" && parts[0] === "notifications") return Response.json({ notifications: this.main.notifications });
    return new Response("AreaWatch. POST /ping, GET /state, GET /notifications", { status: 404 });
  }
}

export default {
  async fetch(request, env, ctx) {
    const rawUrl = request.url;
    const schemeIdx = rawUrl.indexOf("://");
    const pathStart = schemeIdx === -1 ? 0 : rawUrl.indexOf("/", schemeIdx + 3);
    const parts = [];
    if (pathStart !== -1) {
      let i = pathStart;
      while (i < rawUrl.length) {
        const j = rawUrl.indexOf("/", i + 1);
        const q = rawUrl.indexOf("?", i + 1);
        let end = j === -1 ? rawUrl.length : j;
        if (q !== -1 && q < end) end = q;
        if (end > i + 1) parts.push(rawUrl.slice(i + 1, end));
        if (end >= rawUrl.length || q === end) break;
        i = j;
      }
    }
    const search = (() => { const q = rawUrl.indexOf("?"); return q === -1 ? "" : rawUrl.slice(q); })();
    if (parts[0] === "__health") return Response.json({ ok: true, still: 1 });
    if (parts.length < 2) return new Response("Still app. POST /<actor>/<instance>/event/<trigger>", { status: 200 });
    const secret = env["STILL_ACTOR_TOKEN"];
    if (!isAuthorized({ authorization: request.headers.get("authorization"), tokenHeader: request.headers.get("x-still-token") }, secret)) return new Response("unauthorized", { status: 401 });
    if (parts[0] === "area" && parts[1]) {
      if (parts[1].toLowerCase() !== ${JSON.stringify(s.actor.toLowerCase())}) return new Response("unknown area", { status: 404 });
      const areaNs = env.${s.actor.toUpperCase()}_AREA;
      if (!areaNs) return new Response("unknown area", { status: 404 });
      const rest = "/" + parts.slice(2).join("/") + search;
      return areaNs.getByName("default").fetch("https://still.internal" + rest, request);
    }
    const ns = parts[0] === ${JSON.stringify(s.actor.toLowerCase())} ? env.${s.actor.toUpperCase()} : undefined;
    if (!ns) return new Response("unknown actor", { status: 404 });
    const instance = decodeURIComponent(parts[1] ?? "default");
    const stub = ns.getByName(instance);
    if (parts[2] === "event" && parts[3] && typeof stub.handleStillEvent === "function") {
      if (!contentLengthOk(request.headers.get("content-length"))) return new Response("payload too large", { status: 413 });
      let text = "";
      if (request.body) {
        try { text = await collectStreamText(request.body, 8 * 1024 * 1024); }
        catch { return new Response("payload too large", { status: 413 }); }
      }
      const result = await stub.handleStillEvent(decodeURIComponent(parts[3]), text);
      if (decodeURIComponent(parts[3]) === EVENT) {
        const areaNs = env.${s.actor.toUpperCase()}_AREA;
        if (areaNs) {
          const akey = ${JSON.stringify(s.actor.toLowerCase())} + ":" + instance;
          const nowMs = Date.now();
          if (nowMs - (areaLastPing.get(akey) ?? 0) >= THROTTLE_MS) {
            areaLastPing.set(akey, nowMs);
            const areaStub = areaNs.getByName("default");
            if (typeof areaStub.handleAreaPing === "function") ctx.waitUntil(areaStub.handleAreaPing(instance).catch(() => {}));
          }
        }
      }
      return Response.json(result, { status: result.ok ? 200 : 429 });
    }
    const rest = "/" + parts.slice(2).join("/") + search;
    return stub.fetch("https://still.internal" + rest, request);
  },
};
`;
}

// ---------------------------------------------------------------------------
// Bundling helpers (same esbuild flags as scripts/bundle-audit.mjs)
// ---------------------------------------------------------------------------
function bundleVariant(appDir, entryRel, outfile, metafile, minify) {
  run(esbuildBin, [
    entryRel, "--bundle", "--format=esm", "--platform=neutral", "--external:cloudflare:workers",
    ...(minify ? ["--minify"] : []), `--metafile=${metafile}`, `--outfile=${outfile}`, "--log-level=warning",
  ], { cwd: appDir });
  return JSON.parse(readFileSync(join(appDir, metafile), "utf8"));
}
function normalizePath(p, appDir) {
  return relative(appDir, resolve(appDir, p)).split(sep).join("/");
}
function measureBundle(appDir, entryRel, tag) {
  const metaMin = bundleVariant(appDir, entryRel, `${tag}.min.js`, `${tag}-meta.min.json`, true);
  const metaUnmin = bundleVariant(appDir, entryRel, `${tag}.js`, `${tag}-meta.json`, false);
  const outMin = Object.values(metaMin.outputs)[0];
  const outUnmin = Object.values(metaUnmin.outputs)[0];
  const minBuf = readFileSync(join(appDir, `${tag}.min.js`));
  const unminBuf = readFileSync(join(appDir, `${tag}.js`));
  const modules = Object.entries(outMin.inputs)
    .map(([p, info]) => ({ path: normalizePath(p, appDir), bytesInOutput: info.bytesInOutput, inputBytes: info.bytes }))
    .sort((a, b) => b.bytesInOutput - a.bytesInOutput);
  return {
    minBytes: minBuf.length,
    minGzipBytes: gzipSync(minBuf, { level: 9 }).length,
    unminBytes: unminBuf.length,
    unminGzipBytes: gzipSync(unminBuf, { level: 9 }).length,
    chunks: Object.keys(metaMin.outputs).length,
    modules,
    minCode: minBuf.toString("utf8"),
    unminCode: unminBuf.toString("utf8"),
    _outMinBytes: outMin.bytes,
  };
}
function publicBundle(b) {
  return { minBytes: b.minBytes, minGzipBytes: b.minGzipBytes, unminBytes: b.unminBytes, unminGzipBytes: b.unminGzipBytes, chunks: b.chunks, modules: b.modules };
}

// ---------------------------------------------------------------------------
// Build current-generated apps
// ---------------------------------------------------------------------------
const cliJs = join(root, "dist/src/cli.js");
const current = {}; // key -> {appDir, bundle, sourceText}
for (const app of CURRENT_APPS) {
  const appDir = join(outBase, `current-${app.key}`);
  if (!appDir.startsWith(outBase + sep)) throw new Error(`unsafe path ${appDir}`);
  rmSync(appDir, { recursive: true, force: true });
  mkdirSync(appDir, { recursive: true });
  run(process.execPath, [cliJs, "build", app.sourceAbs, "-o", appDir, "--app-name", `still-proto-${app.key}`], { cwd: root });
  const bundle = measureBundle(appDir, "src/index.ts", "bundle");
  current[app.key] = { appDir, bundle, sourceText: app.sourceText, label: app.label };
  log(`[proto-specialize] current ${app.key}: min=${bundle.minBytes}B gzip=${bundle.minGzipBytes}B unmin=${bundle.unminBytes}B`);
}

// ---------------------------------------------------------------------------
// Build specialised apps (hand-written source above; security/stream copies
// reused from the current e2e generated app so worker-shell cost is parity)
// ---------------------------------------------------------------------------
function buildSpecialized(key, shape) {
  const appDir = join(outBase, `specialized-${key}`);
  rmSync(appDir, { recursive: true, force: true });
  mkdirSync(join(appDir, "src"), { recursive: true });
  mkdirSync(join(appDir, "runtime"), { recursive: true });
  for (const f of ["security.js", "stream.js"]) {
    copyFileSync(join(current.e2e.appDir, "runtime", f), join(appDir, "runtime", f));
  }
  const srcPath = join(appDir, "src/index.js");
  writeFileSync(srcPath, specializedSource(shape));
  const bundle = measureBundle(appDir, "src/index.js", "bundle");
  log(`[proto-specialize] specialised ${key}: min=${bundle.minBytes}B gzip=${bundle.minGzipBytes}B unmin=${bundle.unminBytes}B`);
  return { appDir, srcPath, bundle };
}
const specE2e = buildSpecialized("e2e", SHAPES.e2e);
const specSentinelHome = buildSpecialized("sentinelHome", SHAPES.sentinelHome);

// ---------------------------------------------------------------------------
// vm.SourceTextModule parse timing (median of interleaved rounds)
// ---------------------------------------------------------------------------
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function percentile(xs, p) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
}
const parseJobs = [
  { id: "current:e2e:min", code: current.e2e.bundle.minCode },
  { id: "current:e2e:unmin", code: current.e2e.bundle.unminCode },
  { id: "specialized:e2e:min", code: specE2e.bundle.minCode },
  { id: "specialized:e2e:unmin", code: specE2e.bundle.unminCode },
  { id: "current:sentinelHome:min", code: current.sentinelHome.bundle.minCode },
  { id: "current:sentinelHome:unmin", code: current.sentinelHome.bundle.unminCode },
  { id: "specialized:sentinelHome:min", code: specSentinelHome.bundle.minCode },
  { id: "specialized:sentinelHome:unmin", code: specSentinelHome.bundle.unminCode },
  { id: "current:sentinel:min", code: current.sentinel.bundle.minCode },
  { id: "current:sentinel:unmin", code: current.sentinel.bundle.unminCode },
];
const PARSE_REPS = 41;
const parseTimes = Object.fromEntries(parseJobs.map((j) => [j.id, []]));
for (let r = 0; r < PARSE_REPS; r++) {
  const off = r % parseJobs.length;
  for (let i = 0; i < parseJobs.length; i++) {
    const job = parseJobs[(i + off) % parseJobs.length];
    const t0 = performance.now();
    new vm.SourceTextModule(job.code);
    parseTimes[job.id].push(performance.now() - t0);
  }
}
const parseMs = Object.fromEntries(
  Object.entries(parseTimes).map(([id, ts]) => [id, { medianMs: +median(ts).toFixed(4), minMs: +Math.min(...ts).toFixed(4), reps: ts.length }]),
);
log("[proto-specialize] parse medians (min):", JSON.stringify(Object.fromEntries(Object.entries(parseMs).filter(([k]) => k.endsWith(":min")).map(([k, v]) => [k, v.medianMs]))));

// ---------------------------------------------------------------------------
// Counting store + the two simulated logic paths
// ---------------------------------------------------------------------------
class CountingKV {
  constructor(entries) {
    this.map = new Map(entries ?? []);
    this.counts = { gets: 0, puts: 0, deletes: 0, lists: 0, listEntries: 0 };
  }
  resetCounts() { this.counts = { gets: 0, puts: 0, deletes: 0, lists: 0, listEntries: 0 }; }
  get(k) { this.counts.gets++; return this.map.get(k); }
  put(k, v) { this.counts.puts++; this.map.set(k, v); }
  delete(k) { this.counts.deletes++; this.map.delete(k); }
  list({ prefix = "", startAfter, limit } = {}) {
    this.counts.lists++;
    let out = [...this.map.entries()].filter(([k]) => k.startsWith(prefix) && (startAfter === undefined || k > startAfter));
    out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (limit !== undefined) out = out.slice(0, limit);
    this.counts.listEntries += out.length;
    return out;
  }
  snapshot() { return structuredClone([...this.map.entries()]); }
}

/** General path: dist Engine over dist BlobKvStore (production DO composition, minus RPC/alarm platform calls). */
function makeGeneral(config, kv, nowFn) {
  const blob = new BlobKvStore(kv);
  const engine = new Engine(config, blob, { now: nowFn });
  engine.init();
  blob.flush();
  return {
    engine,
    handleEvent(trigger, payload = "") {
      const r = engine.handleEvent(trigger, payload);
      blob.flush();
      return r;
    },
    alarm() {
      const n = engine.alarm();
      blob.flush();
      return n;
    },
  };
}

/**
 * Specialised path (script mirror of the specialised bundle source for
 * the Home class): one persisted object, folded trigger comparison,
 * inline next-alarm, budget counters in the same object (finite shapes
 * only), dirty-tracked single-put persistence. No maps-of-handlers, no
 * action switch, no expectation loop, no day-key strings (day roll is
 * one ISO slice per event only in the finite shape).
 */
function makeSpecialized(shape, kv, nowFn) {
  let main = kv.get("main");
  if (!main || typeof main !== "object") {
    const t = nowFn();
    main = { v: 1, lastSeen: 0, createdAt: t, lastAt: t, alerted: false, alertCount: 0, lastFiredAt: 0, suspectFired: false, notifSeq: 0, notifications: [], dayIdx: 0, req: 0, writes: 0, alarmNext: 0 };
    kv.put("main", main);
  }
  if (!main.lastAt) main.lastAt = main.createdAt;
  let dirty = false;
  const persist = () => { if (dirty) { kv.put("main", main); dirty = false; } };
  const notify = (n) => {
    main.notifSeq++;
    main.notifications.push(n);
    if (main.notifications.length > 1000) main.notifications.splice(0, main.notifications.length - 1000);
    dirty = true;
  };
  const api = {
    main,
    nextAlarmAt() {
      return main.alerted ? (main.lastFiredAt ? main.lastFiredAt + shape.afterMs : null) : (main.lastAt ?? main.createdAt) + shape.afterMs;
    },
    handleEvent(trigger, _payload = "") {
      const now = nowFn();
      const before = main.notifications.length;
      if (shape.budgets) {
        const idx = Math.floor(now / 86400000); // cached day index, no Date per event (mirrors engine dayCache)
        if (main.dayIdx !== idx) { main.dayIdx = idx; main.req = 0; main.writes = 0; dirty = true; }
        if (main.req >= shape.budgets.requests) { persist(); return { ok: false, error: `requests budget exceeded (${shape.budgets.requests}/day)`, notifications: [] }; }
        main.req++; dirty = true;
        if (trigger === shape.event) {
          if (main.writes >= shape.budgets.writes) { persist(); return { ok: false, error: `writes budget exceeded (${shape.budgets.writes}/day)`, notifications: [] }; }
          main.writes++; dirty = true;
        }
      }
      if (trigger === shape.event) {
        main.lastSeen = now; main.lastAt = now; main.alerted = false; main.alertCount = 0; main.suspectFired = false; dirty = true;
      }
      // CPU advisory omitted in sim: with a manual fake clock elapsed is 0
      // on both paths (engine checks the same condition internally).
      persist();
      return { ok: true, notifications: main.notifications.slice(before) };
    },
    alarm() {
      const now = nowFn();
      const fired = [];
      const base = main.lastAt ?? main.createdAt;
      const elapsed = now - base;
      if (!main.alerted && elapsed >= shape.afterMs) {
        main.suspectFired = true; main.alerted = true; main.alertCount = 1; main.lastFiredAt = now; dirty = true;
        const n = { ts: now, kind: "alert", expectation: shape.event, message: `silence: no '${shape.event}' for ${elapsed}ms`, targets: shape.escalateTo, alertCount: 1 };
        notify(n); fired.push(n);
        if (shape.escalateTo.length > 0) { const e = { ...n, kind: "escalate", ts: now }; notify(e); fired.push(e); }
      } else if (main.alerted && main.lastFiredAt && now - main.lastFiredAt >= shape.afterMs) {
        main.alertCount++; main.lastFiredAt = now; dirty = true;
        const n = { ts: now, kind: "alert", expectation: shape.event, message: `still silent: no '${shape.event}'`, targets: shape.escalateTo, alertCount: main.alertCount };
        notify(n); fired.push(n);
      }
      persist();
      return fired;
    },
  };
  return api;
}

function configsFor(sourceText) {
  const program = parse(sourceText);
  return program.actors.map(toActorConfig);
}
const T0 = 1_700_000_000_000;

function parityCheck(shapeKey) {
  const shape = SHAPES[shapeKey];
  const sourceText = shapeKey === "e2e" ? current.e2e.sourceText : current.sentinelHome.sourceText;
  const config = configsFor(sourceText)[0];
  if (config.name !== shape.actor) throw new Error(`${shapeKey}: config actor ${config.name} != shape ${shape.actor}`);
  let t = T0;
  const now = () => t;
  const gKv = new CountingKV();
  const sKv = new CountingKV();
  const g = makeGeneral(config, gKv, now);
  const s = makeSpecialized(shape, sKv, now);
  const checks = {};
  for (let i = 0; i < 5; i++) {
    t += 700;
    const gr = g.handleEvent("ping", "");
    const sr = s.handleEvent("ping", "");
    if (!gr.ok || !sr.ok) throw new Error(`${shapeKey}: ping ${i} rejected gen=${JSON.stringify(gr)} spec=${JSON.stringify(sr)}`);
  }
  checks.lastSeenMatch = g.engine.getState().lastSeen === s.main.lastSeen;
  checks.nextAlarmMatchAfterPings = g.engine.nextAlarmAt === s.nextAlarmAt();
  // Alarm firing parity at lastSeen + afterMs + 5
  t = s.main.lastSeen + shape.afterMs + 5;
  const gFired = g.alarm().map((n) => ({ kind: n.kind, message: n.message, targets: n.targets, alertCount: n.alertCount }));
  const sFired = s.alarm().map((n) => ({ kind: n.kind, message: n.message, targets: n.targets, alertCount: n.alertCount }));
  checks.alarmNotificationsMatch = JSON.stringify(gFired) === JSON.stringify(sFired);
  checks.nextAlarmMatchAfterAlarm = g.engine.nextAlarmAt === s.nextAlarmAt();
  // Budget rejection parity (finite shape only): fill the request budget.
  if (shape.budgets) {
    let t2 = T0;
    const now2 = () => t2;
    const g2 = makeGeneral(config, new CountingKV(), now2);
    const s2 = makeSpecialized(shape, new CountingKV(), now2);
    let gAccepted = 0, sAccepted = 0, gErr = "", sErr = "";
    for (let i = 0; i < shape.budgets.requests + 3; i++) {
      t2 += 10;
      const gr = g2.handleEvent("ping", "");
      const sr = s2.handleEvent("ping", "");
      if (gr.ok) gAccepted++; else gErr = gr.error ?? "";
      if (sr.ok) sAccepted++; else sErr = sr.error ?? "";
    }
    checks.budgetAcceptedCountsMatch = gAccepted === sAccepted && gAccepted === shape.budgets.requests;
    checks.budgetErrorMatch = gErr === sErr && gErr.startsWith("requests budget exceeded");
  }
  for (const [k, v] of Object.entries(checks)) {
    if (!v) throw new Error(`${shapeKey} parity check failed: ${k}`);
  }
  return checks;
}

function benchWarm(shapeKey) {
  const shape = SHAPES[shapeKey];
  const sourceText = shapeKey === "e2e" ? current.e2e.sourceText : current.sentinelHome.sourceText;
  const config = configsFor(sourceText)[0];
  const ROUNDS = 7, N = 3000;
  // Discarded JIT warmup on both paths (same functions/classes the
  // measured rounds use), so tier-up cost does not contaminate round 1
  // and shape order does not decide who pays it.
  for (const which of ["general", "specialized"]) {
    let wt = T0;
    const wNow = () => wt;
    const wSim = which === "general" ? makeGeneral(config, new CountingKV(), wNow) : makeSpecialized(shape, new CountingKV(), wNow);
    for (let i = 0; i < 15000; i++) { wt += shape.everyMs; wSim.handleEvent("ping", ""); }
  }
  const gRounds = [], sRounds = [];
  for (let r = 0; r < ROUNDS; r++) {
    const order = r % 2 === 0 ? ["general", "specialized"] : ["specialized", "general"];
    for (const which of order) {
      let t = T0;
      const now = () => t;
      const sim = which === "general" ? makeGeneral(config, new CountingKV(), now) : makeSpecialized(shape, new CountingKV(), now);
      for (let i = 0; i < 200; i++) { t += shape.everyMs; sim.handleEvent("ping", ""); }
      const t0 = performance.now();
      for (let i = 0; i < N; i++) {
        t += shape.everyMs;
        const r = sim.handleEvent("ping", "");
        if (!r.ok) throw new Error(`${shapeKey} warm bench: ping rejected (${r.error}) — bench clock exhausted a finite budget; refusing to measure the rejection path`);
      }
      const us = ((performance.now() - t0) / N) * 1000;
      (which === "general" ? gRounds : sRounds).push(us);
    }
  }
  return {
    generalUsPerEventMedian: +median(gRounds).toFixed(4),
    generalUsPerEventMin: +Math.min(...gRounds).toFixed(4),
    generalRounds: gRounds.map((x) => +x.toFixed(3)),
    specializedUsPerEventMedian: +median(sRounds).toFixed(4),
    specializedUsPerEventMin: +Math.min(...sRounds).toFixed(4),
    specializedRounds: sRounds.map((x) => +x.toFixed(3)),
    eventsPerRound: N, rounds: ROUNDS,
  };
}

function countOps(shapeKey) {
  const shape = SHAPES[shapeKey];
  const sourceText = shapeKey === "e2e" ? current.e2e.sourceText : current.sentinelHome.sourceText;
  const config = configsFor(sourceText)[0];
  let t = T0;
  const now = () => t;
  const gKv = new CountingKV();
  const g = makeGeneral(config, gKv, now);
  for (let i = 0; i < 100; i++) { t += shape.everyMs; g.handleEvent("ping", ""); }
  gKv.resetCounts();
  for (let i = 0; i < 1000; i++) { t += shape.everyMs; g.handleEvent("ping", ""); }
  let t2 = T0;
  const now2 = () => t2;
  const sKv = new CountingKV();
  const s = makeSpecialized(shape, sKv, now2);
  for (let i = 0; i < 100; i++) { t2 += shape.everyMs; s.handleEvent("ping", ""); }
  sKv.resetCounts();
  for (let i = 0; i < 1000; i++) { t2 += shape.everyMs; s.handleEvent("ping", ""); }
  return { generalPer1000Pings: { ...gKv.counts }, specializedPer1000Pings: { ...sKv.counts } };
}

function benchCold(shapeKey) {
  const shape = SHAPES[shapeKey];
  const sourceText = shapeKey === "e2e" ? current.e2e.sourceText : current.sentinelHome.sourceText;
  const config = configsFor(sourceText)[0];
  // Seed each store with a warmed, persisted state, then snapshot it.
  let t = T0;
  const now = () => t;
  const gSeedKv = new CountingKV();
  const gSeed = makeGeneral(config, gSeedKv, now);
  for (let i = 0; i < 50; i++) { t += shape.everyMs; gSeed.handleEvent("ping", ""); }
  const gSnap = gSeedKv.snapshot();
  let t2 = T0;
  const now2 = () => t2;
  const sSeedKv = new CountingKV();
  const sSeed = makeSpecialized(shape, sSeedKv, now2);
  for (let i = 0; i < 50; i++) { t2 += shape.everyMs; sSeed.handleEvent("ping", ""); }
  const sSnap = sSeedKv.snapshot();
  const ITERS = 101;
  const gTimes = [], sTimes = [];
  for (let i = 0; i < ITERS; i++) {
    const gKv = new CountingKV(structuredClone(gSnap));
    let gt = T0 + 100_000;
    const gNow = () => gt;
    const a0 = performance.now();
    const g = makeGeneral(config, gKv, gNow);
    gt += shape.everyMs;
    g.handleEvent("ping", "");
    gTimes.push(performance.now() - a0);
    const sKv = new CountingKV(structuredClone(sSnap));
    let st = T0 + 100_000;
    const sNow = () => st;
    const b0 = performance.now();
    const s = makeSpecialized(shape, sKv, sNow);
    st += shape.everyMs;
    s.handleEvent("ping", "");
    sTimes.push(performance.now() - b0);
  }
  return {
    generalConstructInitFirstEventUsMedian: +(median(gTimes) * 1000).toFixed(1),
    generalUsP90: +(percentile(gTimes, 0.9) * 1000).toFixed(1),
    specializedConstructInitFirstEventUsMedian: +(median(sTimes) * 1000).toFixed(1),
    specializedUsP90: +(percentile(sTimes, 0.9) * 1000).toFixed(1),
    iterations: ITERS,
  };
}

log("[proto-specialize] parity checks ...");
const parity = { e2e: parityCheck("e2e"), sentinelHome: parityCheck("sentinelHome") };
log("[proto-specialize] parity OK:", JSON.stringify(parity));
log("[proto-specialize] warm µs bench ...");
const warm = { e2e: benchWarm("e2e"), sentinelHome: benchWarm("sentinelHome") };
log("[proto-specialize] ops counting ...");
const ops = { e2e: countOps("e2e"), sentinelHome: countOps("sentinelHome") };
log("[proto-specialize] cold bench ...");
const cold = { e2e: benchCold("e2e"), sentinelHome: benchCold("sentinelHome") };

// ---------------------------------------------------------------------------
// Dead-code quantification for CURRENT bundles
// ---------------------------------------------------------------------------
const engineDistText = readFileSync(join(root, "dist/src/runtime/engine.js"), "utf8");
const doBaseDistText = readFileSync(join(root, "dist/src/runtime/do-base.js"), "utf8");
function segment(text, startMarker, endMarker, startFrom = 0) {
  const s = text.indexOf(startMarker, startFrom);
  if (s === -1) return null;
  const e = text.indexOf(endMarker, s + startMarker.length);
  if (e === -1) return null;
  return { distBytes: Buffer.byteLength(text.slice(s, e)), startMarker, endMarker };
}
function deadlineBranchBytes(text) {
  // Two deadline branches, each with its own terminator:
  //   alarm():     conditionField check .. this.flushCounters();
  //   recompute(): conditionField check .. this.nextAlarmAt = best;
  const marker = "this.getField(e.conditionField) === true";
  const first = text.indexOf(marker);
  if (first === -1) return null;
  const second = text.indexOf(marker, first + marker.length);
  if (second === -1) return null;
  const flushIdx = text.indexOf("this.flushCounters();", first);
  const nextIdx = text.indexOf("this.nextAlarmAt = best;", second);
  if (flushIdx === -1 || nextIdx === -1 || flushIdx > second || nextIdx < second) return null;
  const alarmSpan = Buffer.byteLength(text.slice(first, flushIdx));
  const recomputeSpan = Buffer.byteLength(text.slice(second, nextIdx));
  return { distBytes: alarmSpan + recomputeSpan, spans: [alarmSpan, recomputeSpan] };
}
const SEGMENTS = {
  parseDueText: segment(engineDistText, "const MONTHS", "export function exprRefs"),
  derivedEval: segment(engineDistText, "getDerived(name) {", "listNotifications(limit"),
  sliceCluster: segment(engineDistText, "sliceKey(trigger, name) {", "applyParseDue(text) {"),
  applyParseDueCluster: segment(engineDistText, "applyParseDue(text) {", "alarm() {"),
  applyParsedOnly: segment(engineDistText, "applyParsed(parsed) {", "alarm() {"),
  aiParseBranch: segment(engineDistText, "if (parsed.amount === undefined && parsed.dueMs === undefined && this.opts.aiParse)", "this.applyParsed(parsed);"),
  hashPayload: segment(engineDistText, "function hashPayload(text) {", "function buildIndexes"),
  deadlineBranches: deadlineBranchBytes(engineDistText),
  doBaseViaSliceDelegation: segment(doBaseDistText, "const viaSlice", "let text = payloadText;"),
};
const distEngineBytes = statSync(join(root, "dist/src/runtime/engine.js")).size;
const distDoBaseBytes = statSync(join(root, "dist/src/runtime/do-base.js")).size;

function programFeatures(configs) {
  const actions = configs.flatMap((c) => c.handlers.flatMap((h) => h.actions));
  return {
    actors: configs.map((c) => c.name),
    hasInterval: configs.some((c) => c.expectations.some((e) => e.kind === "interval")),
    hasDeadline: configs.some((c) => c.expectations.some((e) => e.kind === "deadline")),
    hasPhi: configs.some((c) => c.expectations.some((e) => e.kind === "interval" && e.phi)),
    hasSuspectAfterMs: configs.some((c) => c.expectations.some((e) => e.kind === "interval" && e.suspectAfterMs !== undefined)),
    hasParseDue: actions.some((a) => a.type === "parseDue"),
    hasSlice: actions.some((a) => a.type === "slice"),
    hasSliceViaWorkflow: actions.some((a) => a.type === "slice" && a.via === "workflow"),
    hasDerived: configs.some((c) => (c.derived ?? []).length > 0),
    hasSetExpr: actions.some((a) => a.type === "setExpr"),
    hasRun: actions.some((a) => a.type === "run"),
    hasEmailHandler: configs.some((c) => c.handlers.some((h) => h.trigger === "email")),
    hasQueueHandler: configs.some((c) => c.handlers.some((h) => h.trigger === "queue")),
  };
}
const BUNDLE_MARKERS = ["slice ", "complete (", "aicache:", "02425", "deadline reminder", "suspect silence", "silence: no", "coalesceCache", "_SLICE", "unknown area"];
function countOccurrences(haystack, needle) { return haystack.split(needle).length - 1; }

function deadCodeFor(key) {
  const { bundle, sourceText } = current[key];
  const configs = configsFor(sourceText);
  const features = programFeatures(configs);
  const byPath = Object.fromEntries(bundle.modules.map((m) => [m.path, m.bytesInOutput]));
  const engineMin = byPath["runtime/engine.js"] ?? 0;
  const doBaseMin = byPath["runtime/do-base.js"] ?? 0;
  const engineRatio = distEngineBytes ? engineMin / distEngineBytes : 0;
  const doBaseRatio = distDoBaseBytes ? doBaseMin / distDoBaseBytes : 0;
  const est = (seg, ratio) => (seg ? Math.round(seg.distBytes * ratio) : null);
  const items = [];
  const addModule = (subsystem, path, reachableReason, deadReason) => {
    const bytes = byPath[path] ?? 0;
    if (bytes > 0) items.push({ subsystem, kind: "module-exact", bytesInOutputMin: bytes, countedInTotal: true, detail: deadReason });
    return bytes;
  };
  if (!features.hasPhi) addModule("phi module (runtime/phi.js)", "runtime/phi.js", "", "retained in every bundle (engine imports it unconditionally); no expectation in this program declares phi, so phiAccrual/phiThresholds never run");
  if (!features.hasParseDue) addModule("AI module (runtime/ai.js)", "runtime/ai.js", "", "no parse-due action in program (already eliminated by feature inference when absent)");
  // Engine segments (disjoint selection; aiParseBranch is a subset of applyParseDueCluster)
  if (!features.hasSlice) {
    const seg = SEGMENTS.sliceCluster;
    if (seg) items.push({ subsystem: "engine slice cluster (sliceKey/stepSlice/persistSlice/getSliceState/sliceActions)", kind: "segment-estimate", distBytes: seg.distBytes, estMinBytes: est(seg, engineRatio), countedInTotal: true, detail: "no slice action in any handler; segment = sliceKey..applyParseDue in dist engine.js (excludes buildIndexes sliceList + alarm/recompute continuation branches)" });
  }
  if (!features.hasParseDue) {
    const pd = SEGMENTS.parseDueText;
    if (pd) items.push({ subsystem: "engine MONTHS+parseDueText", kind: "segment-estimate", distBytes: pd.distBytes, estMinBytes: est(pd, engineRatio), countedInTotal: true, detail: "no parse-due action; deterministic date/amount extraction unreachable (AI module, when present, also only runs for parse-due)" });
    const ap = SEGMENTS.applyParseDueCluster;
    if (ap) items.push({ subsystem: "engine applyParseDue+applyParsed (incl. dead aiParse/aicache branch)", kind: "segment-estimate", distBytes: ap.distBytes, estMinBytes: est(ap, engineRatio), countedInTotal: true, detail: "no parse-due action; whole cluster unreachable" });
  } else {
    const ai = SEGMENTS.aiParseBranch;
    if (ai) items.push({ subsystem: "engine aiParse branch + aicache: logic inside applyParseDue", kind: "segment-estimate", distBytes: ai.distBytes, estMinBytes: est(ai, engineRatio), countedInTotal: true, detail: "DEAD IN EVERY GENERATED APP: the DO adapter never passes aiParse/neuronsEstimate to Engine (src/runtime/do-base.ts constructs Engine with onNotify/customAction only); AI fallback is done by maybeAiParse rewriting the payload instead. aicache: appears twice in AI bundles (this dead copy + ai.ts copy)" });
  }
  if (!features.hasDerived && !features.hasSetExpr) {
    const dv = SEGMENTS.derivedEval;
    if (dv) items.push({ subsystem: "engine derived evaluator (getDerived/evalDerived/evalExpr)", kind: "segment-estimate", distBytes: dv.distBytes, estMinBytes: est(dv, engineRatio), countedInTotal: true, detail: "no derived values and no setExpr actions; evaluator retained as class methods but never computes" });
  }
  if (!features.hasDeadline) {
    const dl = SEGMENTS.deadlineBranches;
    if (dl) items.push({ subsystem: "engine deadline branches in alarm()+recomputeNextAlarm()", kind: "segment-estimate", distBytes: dl.distBytes, estMinBytes: est(dl, engineRatio), countedInTotal: true, detail: "no deadline expectations; both branches unreachable (spans from conditionField check to flushCounters/nextAlarmAt assignment in dist engine.js)" });
  }
  if (!features.hasSlice) {
    const hp = SEGMENTS.hashPayload;
    if (hp) items.push({ subsystem: "engine hashPayload", kind: "segment-estimate", distBytes: hp.distBytes, estMinBytes: est(hp, engineRatio), countedInTotal: true, detail: "all three callers unreachable in generated apps: slice (absent here), coalescing (adapter never enables coalesceWindowMs), aiParse-aicache (dead branch above)" });
  }
  // Coalescing branches are discontinuous inside handleEvent: markers only, no byte segment.
  items.push({ subsystem: "engine coalescing cache branches in handleEvent", kind: "markers-only", bytesInOutputMin: null, estMinBytes: null, countedInTotal: false, detail: "DEAD IN EVERY GENERATED APP: adapter never passes coalesceWindowMs, so every event pays the `coalesceWindow > 0 ? ... : null` check and retains cache code; discontinuous sites, not segment-estimable (BUNDLE.md F5 estimates ~part of ~0.5KB combined with aiParse branch)" });
  if (!features.hasSliceViaWorkflow) {
    const seg = SEGMENTS.doBaseViaSliceDelegation;
    if (seg) items.push({ subsystem: "do-base workflow-slice delegation branch", kind: "segment-estimate", distBytes: seg.distBytes, estMinBytes: est(seg, doBaseRatio), countedInTotal: true, detail: "no `slice ... via workflow` action in program, yet handleStillEventInner searches handlers for one on EVERY event; segment = viaSlice..let text in dist do-base.js" });
  }
  const exactTotal = items.filter((i) => i.kind === "module-exact" && i.countedInTotal).reduce((n, i) => n + (i.bytesInOutputMin ?? 0), 0);
  const estTotal = items.filter((i) => i.kind === "segment-estimate" && i.countedInTotal).reduce((n, i) => n + (i.estMinBytes ?? 0), 0);
  const markers = Object.fromEntries(BUNDLE_MARKERS.map((m) => [m, countOccurrences(bundle.minCode, m)]));
  const unminAbsentChecks = {
    "class WriteBatcher": countOccurrences(bundle.unminCode, "class WriteBatcher"),
    "class Slicer": countOccurrences(bundle.unminCode, "class Slicer"),
    "class MemoryStore": countOccurrences(bundle.unminCode, "class MemoryStore"),
    "linesFromStream": countOccurrences(bundle.unminCode, "linesFromStream"),
  };
  return {
    features,
    engineMinifyRatio: +engineRatio.toFixed(4),
    doBaseMinifyRatio: +doBaseRatio.toFixed(4),
    items,
    totals: {
      moduleExactDeadMinBytes: exactTotal,
      segmentEstDeadMinBytes: estTotal,
      combinedDeadMinBytes: exactTotal + estTotal,
      bundleMinBytes: bundle.minBytes,
      percentOfBundle: +((((exactTotal + estTotal) / bundle.minBytes) * 100).toFixed(1)),
    },
    markersInMinifiedBundle: markers,
    alreadyTreeShakenAbsentInUnminifiedBundle: unminAbsentChecks,
    retainedButUsedNotDead: {
      "runtime/blobstore.js": byPath["runtime/blobstore.js"] ?? 0,
      note: "BlobKvStore is USED (1-row-per-event coalescing of state+meta). It is not dead code; a specialised single-object actor makes it unnecessary, which is listed as 'replaced by specialisation', not dead.",
    },
    segmentsUnmeasured: {
      phiCallSitesInEngine: "phiAccrual/phiThresholds call sites live inside handleEvent/alarm/recomputeNextAlarm (discontinuous); the phi module exact bytes above dominate",
      sliceListConstruction: "buildIndexes sliceList construction (small, discontinuous)",
      coalesceBranches: "see markers-only item",
    },
  };
}
const deadCode = { sentinel: deadCodeFor("sentinel"), e2e: deadCodeFor("e2e"), sentinelHome: deadCodeFor("sentinelHome") };

// ---------------------------------------------------------------------------
// Comparisons + report
// ---------------------------------------------------------------------------
function compare(curKey, specBundle, curBundle) {
  const dMin = parseMs[`specialized:${curKey}:min`].medianMs - parseMs[`current:${curKey}:min`].medianMs;
  const dUnmin = parseMs[`specialized:${curKey}:unmin`].medianMs - parseMs[`current:${curKey}:unmin`].medianMs;
  return {
    current: { minBytes: curBundle.minBytes, minGzipBytes: curBundle.minGzipBytes, unminBytes: curBundle.unminBytes, parseMsMinMedian: parseMs[`current:${curKey}:min`].medianMs, parseMsUnminMedian: parseMs[`current:${curKey}:unmin`].medianMs },
    specialized: { minBytes: specBundle.minBytes, minGzipBytes: specBundle.minGzipBytes, unminBytes: specBundle.unminBytes, parseMsMinMedian: parseMs[`specialized:${curKey}:min`].medianMs, parseMsUnminMedian: parseMs[`specialized:${curKey}:unmin`].medianMs },
    deltaMinBytes: specBundle.minBytes - curBundle.minBytes,
    deltaMinPct: +(((specBundle.minBytes - curBundle.minBytes) / curBundle.minBytes) * 100).toFixed(1),
    deltaGzipBytes: specBundle.minGzipBytes - curBundle.minGzipBytes,
    deltaUnminBytes: specBundle.unminBytes - curBundle.unminBytes,
    deltaParseMsMin: +dMin.toFixed(4),
    deltaParseMsUnmin: +dUnmin.toFixed(4),
  };
}
const comparisons = {
  e2e: compare("e2e", specE2e.bundle, current.e2e.bundle),
  sentinelHome: compare("sentinelHome", specSentinelHome.bundle, current.sentinelHome.bundle),
};

const report = {
  generatedAt: new Date().toISOString(),
  env: { node: process.version, platform: process.platform, arch: process.arch, esbuild: esbuildVersion },
  outBase,
  note: "minBytes/gzip = esbuild --minify bundle, gzip level 9. parseMs = Node vm.SourceTextModule constructor (parse + prepare; lazy function bodies are pre-parsed by V8, not fully compiled) median. warmUs = Node CPU only for the logic path (general: Engine over BlobKvStore over in-memory counting KV; specialised: hand mirror in this script), fake clock, excl. worker fetch/RPC/platform storage latency. coldUs = construct+init+first ping over a snapshot-restored store. Segment dead-code bytes are ESTIMATES (dist bytes x module minify ratio, ±~20%); module bytes are exact metafile bytesInOutput.",
  variants: {
    current: {
      sentinel: { label: current.sentinel.label, appDir: current.sentinel.appDir, bundle: publicBundle(current.sentinel.bundle) },
      e2e: { label: current.e2e.label, appDir: current.e2e.appDir, bundle: publicBundle(current.e2e.bundle) },
      sentinelHome: { label: current.sentinelHome.label, appDir: current.sentinelHome.appDir, bundle: publicBundle(current.sentinelHome.bundle) },
    },
    specialized: {
      e2e: {
        parityScope: "FULL-PROGRAM parity for examples/e2e.still: Home interval actor + HomeAreaWatch + worker routes used by this program (health, auth gate, /area/home/*, event RPC, stub.fetch fallback). Internal storage key differs (single 'main' object vs blob:main map) — externally visible state/notifications/alarm behaviour checked by parity sim.",
        appDir: specE2e.appDir, sourcePath: specE2e.srcPath, bundle: publicBundle(specE2e.bundle),
      },
      sentinelHome: {
        parityScope: "COMPONENT parity for sentinel's Home actor only (interval+area). Invoice (deadline expectations, parse-due, AI fallback, email handler) deliberately omitted — it is not interval-only. Compare ONLY against current:sentinelHome, never against current:sentinel.",
        appDir: specSentinelHome.appDir, sourcePath: specSentinelHome.srcPath, bundle: publicBundle(specSentinelHome.bundle),
      },
      sentinelFull: "NO specialised bundle built: sentinel-full mixes interval (Home) and deadline+parse-due (Invoice) shapes. The general engine is retained for Invoice unless a deadline template is also built, so specialising Home alone in the full program saves little — see docs/PROTO-SPECIALIZE.md.",
    },
  },
  comparisons,
  parseMs,
  microbench: {
    methodology: "General path = dist Engine + dist BlobKvStore over counting in-memory KV (production DO composition minus RPC/alarm-sync platform calls). Specialised path = makeSpecialized() in this script mirroring the specialised bundle source. Fake clock advances by the shape's everyMs per event (1000ms e2e / 60000ms sentinelHome) so finite daily budgets are never exhausted by the bench itself. Warm: discarded 15000-event JIT warmup on both paths (same shape), then per round fresh instance + 200-event warmup excluded, 7 rounds x 3000 events alternating order, median round µs/event. Cold: warmed store snapshot restored per iteration, construct+init+first ping timed, 101 iterations. Ops: fresh instance, counters reset after 100-event warmup, per 1000 pings.",
    parityChecks: parity,
    warm: warm,
    opsPer1000Pings: ops,
    cold: cold,
  },
  deadCode,
  caveats: [
    "Node vm.SourceTextModule parse is a PROXY for workerd module load parse, not a workerd cold-start measurement (no wrangler/workerd run in this script). V8 preparses (skips) inner function bodies at load, so dead code mostly costs a scan, not full compilation — parse deltas should be read as bytes-proportional load-scan costs.",
    "Production Cloudflare may amortise parse across isolates (public workerd code-cache / startup-snapshot work); this script measures none of that. See docs/PROTO-SPECIALIZE.md research section.",
    "Warmµs excludes worker fetch handling, DO RPC, and platform storage latency (all ms-scale in workerd vs µs-scale logic CPU). It measures only the CPU a specialised backend could plausibly save.",
    "CountingKV stores values by reference (like MemoryStore); put/get call counts are exact, per-op cost is a Map op, not a SQLite DO storage op.",
    "Dead-code segment estimates assume uniform minify ratio per module and disjoint segments; discontinuous branches (coalescing, phi call sites, sliceList construction) are marker-only.",
  ],
};

console.log(JSON.stringify(report, null, 2));
