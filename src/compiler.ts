/**
 * Compiler: Still AST -> generated Cloudflare Worker + Durable Object
 * actor classes + wrangler config + a cost report.
 *
 * Design choice (learned from Penelope/Temporal): compile to plain
 * TypeScript, not a custom VM. Actor state is explicit DO storage, so
 * the "continuation" of a waiting program is just (state, nextAlarm) —
 * no call-stack capture needed. The runtime (src/runtime) does the
 * expectation/budget work; generated code is a thin config binding.
 */

import type {
  Action,
  ActorConfig,
  ActorDecl,
  Expr,
  Program,
  RuntimeAction,
  RuntimeExpectation,
  RuntimeExpr,
} from "./ast.js";

/**
 * Iterative, total conversion (never throws, never recurses):
 * long flat expressions build left-deep trees that would overflow a
 * recursive converter; string/bool leaves in numeric positions (a
 * checker error upstream) convert to 0 so compile() stays total over
 * parser-produced ASTs. Constant folding preserved.
 */
export function toRuntimeExpr(root: Expr): RuntimeExpr {
  const memo = new Map<Expr, RuntimeExpr>();
  const stack: [Expr, boolean][] = [[root, false]];
  while (stack.length) {
    const [node, visited] = stack.pop() as [Expr, boolean];
    if (node.kind === "cmp" || node.kind === "logic") {
      if (!visited) {
        stack.push([node, true]);
        stack.push([node.left, false]);
        stack.push([node.right, false]);
        continue;
      }
      memo.set(node, {
        kind: node.kind,
        op: node.op,
        left: memo.get(node.left) as RuntimeExpr,
        right: memo.get(node.right) as RuntimeExpr,
      } as RuntimeExpr);
      continue;
    }
    if (node.kind === "not") {
      if (!visited) {
        stack.push([node, true]);
        stack.push([node.expr, false]);
        continue;
      }
      memo.set(node, { kind: "not", expr: memo.get(node.expr) as RuntimeExpr });
      continue;
    }
    if (node.kind !== "bin") {
      memo.set(
        node,
        node.kind === "now"
          ? { kind: "now" }
          : node.kind === "number"
            ? { kind: "number", value: node.value }
            : node.kind === "string"
              ? { kind: "string", value: node.value }
              : node.kind === "bool"
                ? { kind: "bool", value: node.value }
                : node.kind === "ref"
                  ? { kind: "ref", name: node.name }
                  : { kind: "number", value: 0 },
      );
      continue;
    }
    if (!visited) {
      stack.push([node, true]);
      stack.push([node.left, false]);
      stack.push([node.right, false]);
      continue;
    }
    const left = memo.get(node.left) as RuntimeExpr;
    const right = memo.get(node.right) as RuntimeExpr;
    if (left.kind === "number" && right.kind === "number") {
      const v =
        node.op === "+" ? left.value + right.value
        : node.op === "-" ? left.value - right.value
        : node.op === "*" ? left.value * right.value
        : right.value !== 0 ? left.value / right.value : undefined;
      if (v !== undefined) {
        memo.set(node, { kind: "number", value: v });
        continue;
      }
    }
    memo.set(node, { kind: "bin", op: node.op, left, right });
  }
  return memo.get(root) as RuntimeExpr;
}
import { certificateFor } from "./cert.js";
import { zeroValue } from "./checker.js";

export interface CompileOptions {
  appName?: string;
  /** Import path used by generated code to reach the Still runtime. */
  runtimeImport?: string;
  compatibilityDate?: string;
  /** Emit a Workers Assets section (`public/` dir, ASSETS binding fallback). */
  assets?: boolean;
  /** Local Hyperdrive connection string for `wrangler dev` (never emitted by default — production uses the provisioned config id). */
  hyperdriveLocal?: string;
  /** Force `remote: true` on all Vectorize bindings (local dev against the account index; needs credentials). */
  vectorizeRemote?: boolean;
  /**
   * Compile-time feature elimination for the DO adapter bundle:
   * ai=false drops the AI fallback module, bindings=false drops the
   * bindings helper module. Default: both on. Deterministic parse-due
   * and core expectations are unaffected.
   */
  features?: { ai?: boolean; bindings?: boolean };
  /** Shared-secret gate in generated Worker. Default true; --no-auth opts out. */
  auth?: boolean;
  /**
   * Whole-program specialization: emit self-contained generated actor
   * classes (no Engine/do-base) when every actor qualifies (interval
   * expectations, simple actions, no bindings/derived/slice/queue/
   * parse-due/phi/area/aggregates). Same blob persistence format and
   * semantics for the qualifying subset; throws listing reasons when
   * the program does not qualify. Opt-in (--specialize).
   */
  specialize?: boolean;
  /** With --specialize: include durable webhook replay machinery (default off: specialized apps skip webhook dispatch). */
  specializeWebhook?: boolean;
  /** Per-shape specialized backend (implies specialize): compact single-row
   *  storage format, behavioral parity only (format differs — see SPEC). */
  specializeShape?: boolean;
  /**
   * Delegate `run` hook bodies to a user-owned `src/hooks.ts` module instead
   * of leaving the generated `customAction` no-op to be patched after each
   * build. Opt-in (--hooks); full backend only.
   */
  hooksFile?: boolean;
}

export function workflowClassName(binding: string): string {
  const pascal = binding
    .toLowerCase()
    .split("_")
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join("");
  return `${pascal}Workflow`;
}

/** Normalize an app name into a valid Workers service / npm package identifier. */
export function normalizeAppName(name: string): string {
  const normalized = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 63)
    .replace(/-+$/, "");
  return normalized || "still-app";
}

export interface CompiledProgram {
  actorsTs: string;
  workerTs: string;
  wrangler: Record<string, unknown>;
  costReport: CostReport;
  certificate: import("./cert.js").Certificate;
}

export interface ActorCost {
  actor: string;
  budget: ActorConfig["budget"];
  /** Events/day implied by interval expectations (e.g. ping every 1m -> 1440). */
  estimatedEventsPerDay: number;
  /** Checker invocations/day a cron-polling design would burn for the same watches. */
  pollingCheckerInvocationsPerDay: number;
  /** Deadline reminders scheduled (one-shot alarms when healthy). */
  scheduledReminders: number;
  estimatedWritesPerDay: number;
  estimatedCpuMsPerEvent: number;
  withinCpuBudget: boolean;
}

export interface CostReport {
  actors: ActorCost[];
}

const ACTION_CPU_MS: Record<string, number> = {
  setNow: 0.05,
  set: 0.05,
  mark: 0.05,
  parseDue: 1.5,
  alert: 0.1,
  log: 0.05,
  run: 0.5,
  slice: 0.5,
  emit: 0.1,
};

function toRuntimeAction(a: Action): RuntimeAction {
  switch (a.kind) {
    case "setNow":
      return { type: "setNow", field: a.field };
    case "mark":
      return { type: "mark", field: a.field };
    case "parseDue":
      return { type: "parseDue" };
    case "alert":
      return a.message !== undefined ? { type: "alert", message: a.message } : { type: "alert" };
    case "log":
      return { type: "log", message: a.message };
    case "run":
      return { type: "run", name: a.name };
    case "slice":
      return { type: "slice", chunkSize: a.chunkSize, name: a.name, ...(a.via ? { via: a.via } : {}) };
    case "emit":
      return { type: "emit", trigger: a.trigger };
    case "set":
      switch (a.expr.kind) {
        case "bin":
        case "cmp":
        case "logic":
        case "not":
          return { type: "setExpr", field: a.field, expr: toRuntimeExpr(a.expr) };
        case "now":
          return { type: "setNow", field: a.field };
        case "number":
          return { type: "set", field: a.field, value: a.expr.value };
        case "string":
          return { type: "set", field: a.field, value: a.expr.value };
        case "bool":
          return { type: "set", field: a.field, value: a.expr.value };
        case "ref":
          return { type: "set", field: a.field, value: { ref: a.expr.name } };
      }
  }
}

export function toActorConfig(actor: ActorDecl): ActorConfig {
  const expectations: RuntimeExpectation[] = actor.expectations.map((e) => {
    if (e.kind === "interval") {
      return {
        kind: "interval" as const,
        name: e.event,
        event: e.event,
        everyMs: e.everyMs,
        afterMs: e.afterMs,
        ...(e.suspectAfterMs !== undefined ? { suspectAfterMs: e.suspectAfterMs } : {}),
        ...(e.phi ? { phi: e.phi } : {}),
        escalateTo: e.escalateTo,
      };
    }
    const rem: { offsetMs: number }[] = e.reminders.map((r) => ({ offsetMs: r.offsetMs }));
    return {
      kind: "deadline" as const,
      name: e.conditionField,
      conditionField: e.conditionField,
      byField: e.byField,
      reminders: rem,
      ...(e.proof !== undefined ? { proof: e.proof } : {}),
    };
  });
  return {
    name: actor.name,
    budget: {
      // -1 means "unlimited" for runtime enforcement.
      cpuMs: actor.budget.cpuMs ?? 10,
      writesPerDay: actor.budget.writesPerDay ?? -1,
      requestsPerDay: actor.budget.requestsPerDay ?? -1,
      neuronsPerDay: actor.budget.neuronsPerDay ?? -1,
    },
    states: actor.states.map((s) => ({
      name: s.name,
      type: s.type,
      initial: s.initial ?? zeroValue(s.type),
    })),
    derived: actor.derived.map((d) => ({ name: d.name, expr: toRuntimeExpr(d.expr) })),
    handlers: actor.handlers.map((h) => ({
      trigger: h.trigger,
      actions: h.actions.map(toRuntimeAction),
    })),
    expectations,
    ...(actor.aggregates.length
      ? {
          aggregates: actor.aggregates.map((a) => ({
            name: a.name,
            op: a.op,
            field: a.field,
            ...(a.everyMs !== undefined ? { everyMs: a.everyMs } : {}),
            ...(a.idleMs !== undefined ? { idleMs: a.idleMs } : {}),
          })),
        }
      : {}),
  };
}

export function bindingName(actorName: string): string {
  return actorName.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

export function costReportFor(program: Program): CostReport {
  const actors: ActorCost[] = program.actors.map((actor) => {
    let eventsPerDay = 0;
    let pollingPerDay = 0;
    let reminders = 0;
    let metaWritesPerDay = 0;
    for (const e of actor.expectations) {
      if (e.kind === "interval") {
        const perDay = Math.round(86_400_000 / e.everyMs);
        eventsPerDay += perDay;
        pollingPerDay += perDay;
        metaWritesPerDay += perDay; // one expectation-meta write per fed event
      } else {
        reminders += e.reminders.length;
      }
    }
    const writesPerEvent = actor.handlers.reduce(
      (sum, h) => sum + h.actions.filter((a) => a.kind === "set" || a.kind === "setNow" || a.kind === "mark").length,
      0,
    );
    let cpuMs = 0.2;
    for (const h of actor.handlers) for (const a of h.actions) cpuMs += ACTION_CPU_MS[a.kind] ?? 0.1;
    cpuMs += 0.02 * actor.expectations.length;
    const budgetCpu = actor.budget.cpuMs ?? 10;
    return {
      actor: actor.name,
      budget: toActorConfig(actor).budget,
      estimatedEventsPerDay: eventsPerDay,
      pollingCheckerInvocationsPerDay: pollingPerDay,
      scheduledReminders: reminders,
      // Budget counters are buffered (flush per 100 bumps / on alarm), so they
      // are amortized to ~0 here; dominant writes are state + expectation meta.
      estimatedWritesPerDay: writesPerEvent * Math.max(1, eventsPerDay) + metaWritesPerDay + reminders,
      estimatedCpuMsPerEvent: Math.round(cpuMs * 100) / 100,
      withinCpuBudget: cpuMs <= budgetCpu,
    };
  });
  return { actors };
}

export function formatCostReport(report: CostReport): string {
  const lines: string[] = ["Still cost report (estimates; cpu is advisory, writes/requests are enforced at runtime):"];
  for (const a of report.actors) {
    lines.push(
      `  ${a.actor}: events~${a.estimatedEventsPerDay}/day, writes~${a.estimatedWritesPerDay}/day, cpu~${a.estimatedCpuMsPerEvent}ms/event (budget ${a.budget.cpuMs}ms, ${a.withinCpuBudget ? "OK" : "OVER"}), ` +
        `deadline reminders scheduled: ${a.scheduledReminders}, polling checkers avoided: ~${a.pollingCheckerInvocationsPerDay}/day`,
    );
  }
  return lines.join("\n");
}

/**
 * Whole-program specialization qualification: every actor must use only
 * the subset the generated minimal classes implement exactly (same blob
 * persistence format + semantics): states, simple actions
 * (set/setNow/mark/alert/log/run), fixed/suspect interval expectations,
 * requests/writes/cpu budgets. Anything else disqualifies with reasons.
 */
export function specializeQualification(program: Program): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const exprOk = (e: import("./ast.js").Expr): boolean => {
    switch (e.kind) {
      case "number":
        return Number.isFinite(e.value);
      case "string":
      case "bool":
      case "ref":
      case "now":
        return true;
      case "bin":
      case "cmp":
      case "logic":
        return exprOk(e.left) && exprOk(e.right);
      case "not":
        return exprOk(e.expr);
    }
  };
  const containsBoolExpr = (root: Expr): boolean => {
    const stack: Expr[] = [root];
    while (stack.length) {
      const e = stack.pop() as Expr;
      if (e.kind === "cmp" || e.kind === "logic" || e.kind === "not") return true;
      if (e.kind === "bin") stack.push(e.left, e.right);
    }
    return false;
  };
  for (const a of program.actors) {
    const tag = `actor ${a.name}`;
    if (a.derived.length) reasons.push(`${tag}: derived values not supported`);
    if (a.aggregates.length) reasons.push(`${tag}: aggregates not supported`);
    if (a.areaQuorum !== undefined) reasons.push(`${tag}: area quorum not supported`);
    if (a.bindings.length) reasons.push(`${tag}: bindings (uses) not supported`);
    if (a.budget.neuronsPerDay !== undefined) reasons.push(`${tag}: neurons budget not supported (no parse-due/AI in specialized backend)`);
    for (const e of a.expectations) {
      if (e.kind !== "interval") reasons.push(`${tag}: deadline expectations not supported`);
      else if (e.phi) reasons.push(`${tag}: phi-accrual expectations not supported`);
    }
    for (const h of a.handlers) {
      if (h.trigger === "queue") reasons.push(`${tag}: queue handlers not supported`);
      for (const act of h.actions) {
        if (act.kind === "parseDue") reasons.push(`${tag}: parse-due not supported`);
        else if (act.kind === "slice") reasons.push(`${tag}: slice not supported`);
        else if (act.kind === "emit") reasons.push(`${tag}: emit actions not supported in specialized backend`);
        else if (act.kind === "set" && containsBoolExpr(act.expr)) reasons.push(`${tag}: comparison/boolean expressions not supported in specialized backend`);
        else if (act.kind === "set" && !exprOk(act.expr)) reasons.push(`${tag}: non-finite literal in set expression`);
      }
    }
  }
  return { ok: reasons.length === 0, reasons };
}

function genExprJs(e: import("./ast.js").Expr): string {
  switch (e.kind) {
    case "number":
    case "string":
    case "bool":
      return JSON.stringify(e.value) as string;
    case "ref":
      return `Number(this._s[${JSON.stringify(e.name)}] ?? 0)`;
    case "now":
      return "this._now()";
    case "bin":
      return `(${genExprJs(e.left)} ${e.op} ${genExprJs(e.right)})`;
    case "cmp":
    case "logic":
      // Unreachable for qualified programs (specializeQualification rejects
      // comparisons/boolean expressions); kept total for defensive codegen.
      return `(${genExprJs(e.left)} ${e.op} ${genExprJs(e.right)})`;
    case "not":
      return `(!${genExprJs(e.expr)})`;
  }
}

/**
 * Specialized actors.ts: self-contained Durable Object classes (no
 * Engine/do-base) implementing the qualifying subset with identical
 * blob persistence format (state:/exp:/budget:/notif:/meta: keys via
 * BlobKvStore), identical budget/notification/alarm semantics, durable
 * webhook replay. Intentionally mirrors engine.ts + do-base.ts logic
 * for the subset — differential tests pin equivalence (tests/specialize.test.ts).
 */
/**
 * Inline lite blob store for specialized output: mirrors BlobKvStore
 * semantics exactly for the keyspaces the template uses (blob-prefixed
 * coalescing into blob:main, pass-through elsewhere, list merge,
 * authoritative migration + budget prune) in ~half the code, so
 * specialized bundles do not pay for the full runtime module.
 */
const SPEC_BLOB_LINES: string[] = [
  `const _BLOB_PREFIXES = ["state:", "exp:", "meta:", "alarm:", "budget:"];`,
  `const _oldBudget = (k: string) => k.startsWith("budget:") && k !== "budget:counters";`,
  `class _SpecBlob {`,
  `  private cache: Map<string, unknown> | null = null;`,
  `  private authoritative = false;`,
  `  private legacyKeys: string[] = [];`,
  `  private dirty = false;`,
  `  constructor(private kv: { get(k: string): unknown; put(k: string, v: unknown): void; delete(k: string): void; list(o: { prefix: string; limit?: number; startAfter?: string }): Iterable<[string, unknown]> }) {}`,
  `  private isBlob(k: string): boolean { return _BLOB_PREFIXES.some((p) => k.startsWith(p)); }`,
  `  private load(): Map<string, unknown> {`,
  `    if (this.cache) return this.cache;`,
  `    const raw = this.kv.get("blob:main") as string | Record<string, unknown> | Map<string, unknown> | undefined;`,
  `    const obj = typeof raw === "string" ? JSON.parse(raw) : raw;`,
  `    if (obj instanceof Map) { this.authoritative = obj.get("__v") === 1; this.cache = new Map([...obj].filter(([k]) => k !== "__v" && !_oldBudget(k))); }`,
  `    else if (obj && typeof obj === "object") { this.authoritative = obj["__v"] === 1; this.cache = new Map(Object.entries(obj).filter(([k]) => k !== "__v" && !_oldBudget(k))); }`,
  `    else this.cache = new Map();`,
  `    if (!this.authoritative) {`,
  `      for (const prefix of _BLOB_PREFIXES) for (const [k, v] of this.kv.list({ prefix })) { if (!_oldBudget(k) && !this.cache.has(k)) this.cache.set(k, v); this.legacyKeys.push(k); }`,
  `    }`,
  `    return this.cache;`,
  `  }`,
  `  get(key: string): unknown { return this.isBlob(key) ? this.load().get(key) : this.kv.get(key); }`,
  `  set(key: string, value: unknown): void { if (this.isBlob(key)) { this.load().set(key, value); this.dirty = true; } else this.kv.put(key, value); }`,
  `  delete(key: string): void { if (this.isBlob(key)) { this.load().delete(key); this.dirty = true; } else this.kv.delete(key); }`,
  `  list(prefix: string, opts?: { limit?: number; startAfter?: string }): [string, unknown][] {`,
  `    const blobPrefix = _BLOB_PREFIXES.some((p) => prefix.startsWith(p) || p.startsWith(prefix));`,
  `    const merged = new Map<string, unknown>();`,
  `    if (blobPrefix) {`,
  `      for (const [k, v] of this.load()) if (k.startsWith(prefix) && (opts?.startAfter === undefined || k > opts.startAfter)) merged.set(k, v);`,
  `    } else {`,
  `      for (const [k, v] of this.kv.list({ prefix, startAfter: opts?.startAfter, limit: opts?.limit })) merged.set(k, v);`,
  `      return [...merged.entries()];`,
  `    }`,
  `    const out = [...merged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));`,
  `    return opts?.limit !== undefined ? out.slice(0, opts.limit) : out;`,
  `  }`,
  `  flush(): void {`,
  `    if (!this.dirty && this.authoritative) return;`,
  `    const cache = this.load();`,
  `    if (!this.dirty && cache.size === 0) return;`,
  `    const out: Record<string, unknown> = {};`,
  `    for (const [k, v] of cache) out[k] = v;`,
  `    out["__v"] = 1;`,
  `    this.kv.put("blob:main", JSON.stringify(out));`,
  `    if (!this.authoritative) { for (const k of this.legacyKeys) this.kv.delete(k); this.legacyKeys = []; this.authoritative = true; }`,
  `    this.dirty = false;`,
  `  }`,
  `}`,
  ``,
];

function specializedActorsTs(
  program: Program,
  imports: { streamImport: string },
  opts: { webhook: boolean },
): string {
  const lines: string[] = [
    `// Generated by Still compiler (--specialize) — do not edit by hand.`,
    `import { DurableObject } from "cloudflare:workers";`,
    `import { collectStreamText } from "${imports.streamImport}";`,
    ``,
    `class _BudgetError extends Error {}`,
    ``,
    ...SPEC_BLOB_LINES,
  ];
  // Phase 4 E5: multi-actor shared helpers (single-actor emission unchanged).
  const shared = program.actors.length > 1;
  if (shared) {
    const anyFinite = program.actors.some((x) => (x.budget.requestsPerDay ?? -1) >= 0 || (x.budget.writesPerDay ?? -1) >= 0);
    const anyRun = program.actors.some((x) => x.handlers.some((h) => h.actions.some((act) => act.kind === "run")));
    lines.push(
      `function _shInit(self: any, states: { name: string; initial: unknown }[], intervals: any[] | null): void {`,
      `  if (self.initialized) return;`,
      `  self.initialized = true;`,
      `  if (self.store.get("meta:initialized")) { _shLoadCaches(self, states, intervals); if (intervals) _shRecompute(self, intervals); return; }`,
      `  for (const s of states) if (self.store.get("state:" + s.name) === undefined) self.store.set("state:" + s.name, s.initial);`,
      `  if (intervals) {`,
      `    const now = self._now();`,
      `    for (const e of intervals) if (self.store.get("exp:" + e.name) === undefined) self.store.set("exp:" + e.name, { createdAt: now, firedOffsets: [] });`,
      `  }`,
      `  self.store.set("meta:initialized", true);`,
      `  _shLoadCaches(self, states, intervals);`,
      `  if (intervals) _shRecompute(self, intervals);`,
      `}`,
      `function _shLoadCaches(self: any, states: { name: string; initial: unknown }[], intervals: any[] | null): void {`,
      `  if (self.cachesLoaded) return;`,
      `  self.cachesLoaded = true;`,
      `  const stored = new Map(self.store.list("state:"));`,
      `  for (const s of states) self._s[s.name] = stored.get("state:" + s.name) ?? s.initial;`,
      `  if (intervals) {`,
      `    const metas = new Map(self.store.list("exp:"));`,
      `    for (const e of intervals) if (!self.metas.has(e.name)) self.metas.set(e.name, metas.get("exp:" + e.name) ?? { createdAt: self._now(), firedOffsets: [] });`,
      `  }`,
      `}`,
      `function _shExpMeta(self: any, name: string): any {`,
      `  self._loadCaches();`,
      `  let m = self.metas.get(name);`,
      `  if (!m) { m = { createdAt: self._now(), firedOffsets: [] }; self.metas.set(name, m); self.store.set("exp:" + name, m); }`,
      `  return m;`,
      `}`,
      `function _shSaveExpMeta(self: any, name: string, meta: any): void { self.metas.set(name, meta); self.store.set("exp:" + name, meta); }`,
    );
    if (anyFinite) {
      lines.push(
        `function _shRollDay(self: any, reqLim: number, wrtLim: number): void {`,
        `  const idx = Math.floor(self._now() / 86400000);`,
        `  if (idx === self.dayIdx) return;`,
        `  if (self.dayIdx === -1) {`,
        `    const raw = self.store.get("budget:counters");`,
        `    if (Array.isArray(raw) && Number(raw[0]) === idx) {`,
        `      self.dayIdx = idx;`,
        `      self.reqCount = reqLim >= 0 ? Number(raw[1]) || 0 : 0;`,
        `      self.wrtCount = wrtLim >= 0 ? Number(raw[2]) || 0 : 0;`,
        `      return;`,
        `    }`,
        `  }`,
        `  self.dayIdx = idx;`,
        `  self.reqCount = 0;`,
        `  self.wrtCount = 0;`,
        `  self.reqDirty = true;`,
        `}`,
        `function _shBump(self: any, kind: "requests" | "writes", reqLim: number, wrtLim: number): void {`,
        `  _shRollDay(self, reqLim, wrtLim);`,
        `  if (kind === "requests") { if (reqLim < 0) return; self.reqCount++; self.reqDirty = true; }`,
        `  else { if (wrtLim < 0) return; self.wrtCount++; self.reqDirty = true; }`,
        `}`,
        `function _shFlushCounters(self: any, reqLim: number, wrtLim: number): void {`,
        `  if (!self.reqDirty) return;`,
        `  self.store.set("budget:counters", [self.dayIdx, self.reqCount, self.wrtCount, 0]);`,
        `  self.reqDirty = false;`,
        `}`,
      );
    }
    lines.push(
      `function _shSetState(self: any, field: string, value: unknown, wrtLim: number): void {`,
      `  if (wrtLim >= 0) {`,
      `    self._rollDay();`,
      `    if (wrtLim >= 0 && self.wrtCount >= wrtLim) throw new _BudgetError("writes budget exceeded (" + wrtLim + "/day)");`,
      `    self._bump("writes");`,
      `  }`,
      `  self._loadCaches();`,
      `  self._s[field] = value;`,
      `  self.store.set("state:" + field, value);`,
      `}`,
      `function _shNotify(self: any, n: any): void {`,
      `  if (self.notifSeqCache === null) self.notifSeqCache = Number(self.store.get("meta:notifSeq") ?? 0);`,
      `  const seq = ++self.notifSeqCache;`,
      `  n.seq = seq;`,
      `  self.store.set("meta:notifSeq", seq);`,
      `  self.store.set("notif:" + String(seq).padStart(8, "0"), n);`,
      `  if (seq > 1000) self.store.delete("notif:" + String(seq - 1000).padStart(8, "0"));`,
      `  self.collector?.push(n);`,
      `  self._dispatchWebhook?.(n);`,
      `}`,
    );
    if (opts.webhook) {
      lines.push(
        `function _shWebhookUrl(self: any): string | undefined {`,
        `  const u = (self.env as Record<string, unknown>)?.["STILL_WEBHOOK_URL"];`,
        `  return typeof u === "string" && u ? u : undefined;`,
        `}`,
        `async function _shDispatchWebhook(self: any, n: any): Promise<void> {`,
        `  const url = _shWebhookUrl(self);`,
        `  if (!url) return;`,
        `  if (n.seq !== undefined) self.webhookInFlight.add(n.seq);`,
        `  try {`,
        `    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(n) });`,
        `    if (!res.ok) throw new Error("webhook " + res.status);`,
        `    if (n.seq !== undefined && n.seq > self.webhookCursor) { self.webhookCursor = n.seq; self.store.set("meta:webhookCursor", self.webhookCursor); }`,
        `  } catch { /* stays pending for replay */ } finally { if (n.seq !== undefined) self.webhookInFlight.delete(n.seq); }`,
        `}`,
        `async function _shReplayWebhooks(self: any): Promise<void> {`,
        `  const url = _shWebhookUrl(self);`,
        `  if (!url) return;`,
        `  if (self.webhookScanned && Number(self.store.get("meta:notifSeq") ?? 0) <= self.webhookCursor) return;`,
        `  const after = "notif:" + String(self.webhookCursor).padStart(8, "0");`,
        `  const pending = self.store.list("notif:", { startAfter: after, limit: 1000 }).map(([, v]: any) => v as any).filter((n: any) => n.seq !== undefined && n.kind !== "log" && !self.webhookInFlight.has(n.seq));`,
        `  for (const n of pending) {`,
        `    try {`,
        `      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(n) });`,
        `      if (!res.ok) break;`,
        `      self.webhookCursor = n.seq;`,
        `      self.store.set("meta:webhookCursor", self.webhookCursor);`,
        `    } catch { break; }`,
        `  }`,
        `  self.webhookScanned = true;`,
        `  self.store.flush();`,
        `}`,
      );
    }
    lines.push(
      `function _shRecompute(self: any, intervals: any[]): number | null {`,
      `  self._loadCaches();`,
      `  let best: number | null = null;`,
      `  const consider = (t: number) => { if (best === null || t < best) best = t; };`,
      `  for (const e of intervals) {`,
      `    const meta = self._expMeta(e.name);`,
      `    const base = meta.lastAt ?? meta.createdAt;`,
      `    if (!meta.alerted) {`,
      `      consider(base + e.afterMs);`,
      `      if (e.suspectAfterMs !== undefined && !meta.suspectFired) consider(base + e.suspectAfterMs);`,
      `    } else if (meta.lastFiredAt !== undefined) consider(meta.lastFiredAt + e.afterMs);`,
      `  }`,
      `  self.nextAlarmAt = best;`,
      `  return best;`,
      `}`,
      `function _shSyncAlarm(self: any): Promise<void> | void {`,
      `  const next = self.nextAlarmAt;`,
      `  if (self.lastSyncedAlarm === next) return;`,
      `  if (next !== null && self.lastSyncedAlarm !== undefined && self.lastSyncedAlarm !== null && self.lastSyncedAlarm <= next) return;`,
      `  if (self.lastSyncedAlarm === undefined && next !== null && self.store.get("alarm:next") === next) { self.lastSyncedAlarm = next; return; }`,
      `  return _shApplyAlarm(self, next);`,
      `}`,
      `async function _shApplyAlarm(self: any, next: number | null): Promise<void> {`,
      `  try {`,
      `    if (next === null) await self.ctx.storage.deleteAlarm(); else await self.ctx.storage.setAlarm(next);`,
      `    self.lastSyncedAlarm = next;`,
      `    self.store.set("alarm:next", next);`,
      `  } catch { self.lastSyncedAlarm = undefined; }`,
      `}`,
    );
    if (anyRun) {
      lines.push(
        `function _shCallHook(self: any, name: string, payload: string): void {`,
        `  const r = self.customAction(name, payload);`,
        `  if (r && typeof (r as { then?: unknown }).then === "function") self.hooks.push(r as Promise<unknown>);`,
        `}`,
        `async function _shDrainHooks(self: any): Promise<void> {`,
        `  if (!self.hooks.length) return;`,
        `  const pending = self.hooks.splice(0);`,
        `  const settled = await Promise.allSettled(pending);`,
        `  const rejected = settled.find((s) => s.status === "rejected") as PromiseRejectedResult | undefined;`,
        `  if (rejected) throw rejected.reason;`,
        `}`,
      );
    }
    lines.push(
      `async function _shAlarmInner(self: any, intervals: any[], finiteBudget: boolean, webhook: boolean): Promise<void> {`,
      `  self.lastSyncedAlarm = undefined;`,
      `  self._init();`,
      `  const fired: any[] = [];`,
      `  const prevCollector = self.collector;`,
      `  self.collector = fired;`,
      `  try {`,
      `    const now = self._now();`,
      `    for (const e of intervals) {`,
      `      const meta = self._expMeta(e.name);`,
      `      const base = meta.lastAt ?? meta.createdAt;`,
      `      const elapsed = now - base;`,
      `      if (!meta.alerted && elapsed >= e.afterMs) {`,
      `        meta.suspectFired = true; meta.alerted = true; meta.alertCount = 1; meta.lastFiredAt = now;`,
      `        self._saveExpMeta(e.name, meta);`,
      `        const n: any = { ts: now, kind: "alert", expectation: e.name, message: "silence: no '" + e.event + "' for " + elapsed + "ms", targets: e.escalateTo, alertCount: 1 };`,
      `        self._notify(n);`,
      `        if (e.escalateTo.length > 0) self._notify({ ...n, kind: "escalate", ts: now });`,
      `      } else if (!meta.alerted && !meta.suspectFired && e.suspectAfterMs !== undefined && elapsed >= e.suspectAfterMs) {`,
      `        meta.suspectFired = true;`,
      `        self._saveExpMeta(e.name, meta);`,
      `        self._notify({ ts: now, kind: "suspect", expectation: e.name, message: "suspect silence: no '" + e.event + "' for " + elapsed + "ms", targets: e.escalateTo });`,
      `      } else if (meta.alerted && meta.lastFiredAt !== undefined && now - meta.lastFiredAt >= e.afterMs) {`,
      `        meta.alertCount = (meta.alertCount ?? 0) + 1;`,
      `        meta.lastFiredAt = now;`,
      `        self._saveExpMeta(e.name, meta);`,
      `        self._notify({ ts: now, kind: "alert", expectation: e.name, message: "still silent: no '" + e.event + "'", targets: e.escalateTo, alertCount: meta.alertCount });`,
      `      }`,
      `    }`,
      `    if (finiteBudget) self._flushCounters();`,
      `    self._recompute();`,
      `    if (webhook) await self._replayWebhooks();`,
      `    self.store.flush();`,
      `  } catch {`,
      `    self.store.flush();`,
      `    try {`,
      `      const retryAt = Date.now() + 1000;`,
      `      await self.ctx.storage.setAlarm(retryAt);`,
      `      self.lastSyncedAlarm = retryAt;`,
      `    } catch { self.lastSyncedAlarm = undefined; }`,
      `    return;`,
      `  } finally {`,
      `    self.collector = prevCollector;`,
      `  }`,
      `  await self._syncAlarm();`,
      `}`,
      `function _shGetState(self: any): Record<string, unknown> {`,
      `  self._loadCaches();`,
      `  return { ...self._s };`,
      `}`,
      `async function _shFetch(self: any, request: Request, actorName: string): Promise<Response> {`,
      `  const url = new URL(request.url);`,
      `  const parts = url.pathname.split("/").filter(Boolean);`,
      `  if (request.method === "POST" && parts[0] === "event" && parts[1]) {`,
      `    let text = "";`,
      `    if (request.body) {`,
      `      try { text = await collectStreamText(request.body, 8 * 1024 * 1024); }`,
      `      catch { return new Response("payload too large", { status: 413 }); }`,
      `    }`,
      `    const result = await self.handleStillEvent(parts[1], text) as { ok: boolean };`,
      `    return Response.json(result, { status: result.ok ? 200 : 429 });`,
      `  }`,
      `  if (request.method === "GET" && parts[0] === "state") {`,
      `    return Response.json({ actor: actorName, state: self._getState(), trace: null });`,
      `  }`,
      `  if (request.method === "GET" && parts[0] === "notifications") {`,
      `    const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") ?? 100) || 100));`,
      `    const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);`,
      `    const entries = self.store.list("notif:", { limit: offset + limit });`,
      `    return Response.json({ notifications: entries.slice(offset).map(([, v]: any) => v) });`,
      `  }`,
      `  return new Response("Still actor. POST /event/<trigger>, GET /state, GET /notifications", { status: 404 });`,
      `}`,
      ``,
    );
  }
  for (const a of program.actors) {
    const N = a.name;
    const reqLim = a.budget.requestsPerDay ?? -1;
    const wrtLim = a.budget.writesPerDay ?? -1;
    const cpuMs = a.budget.cpuMs ?? 10;
    const states = a.states.map((s) => ({ name: s.name, initial: s.initial ?? zeroValue(s.type) }));
    const intervals = a.expectations
      .filter((e) => e.kind === "interval")
      .map((e) => ({
        name: e.event,
        event: e.event,
        afterMs: e.afterMs,
        ...(e.suspectAfterMs !== undefined ? { suspectAfterMs: e.suspectAfterMs } : {}),
        escalateTo: e.escalateTo,
      }));
    const zero = intervals.length === 0;
    // Single-interval unroll measured bundle-neutral (24.09KiB both ways,
    // 2026-12-13) — disabled; generic loop path retained for all counts ≥1.
    const one = false && intervals.length === 1;
    const finiteBudget = reqLim >= 0 || wrtLim >= 0;
    const ev1 = one ? intervals[0] : null;
    const hasRun = a.handlers.some((h) => h.actions.some((x) => x.kind === "run"));
    const chain = hasRun || opts.webhook;
    lines.push(
      `const ${N}_STATES: { name: string; initial: unknown }[] = ${JSON.stringify(states)};`,
      `const ${N}_REQ = ${reqLim};`,
      `const ${N}_WRT = ${wrtLim};`,
      `const ${N}_CPU = ${cpuMs};`,
    );
    if (one) {
      lines.push(
        `const ${N}_EV = ${JSON.stringify(ev1!.event)};`,
        `const ${N}_AFTER = ${ev1!.afterMs};`,
        `const ${N}_SUSPECT = ${ev1!.suspectAfterMs ?? -1};`,
        `const ${N}_ESCALATE = ${JSON.stringify(ev1!.escalateTo)};`,
      );
    } else if (!zero) {
      lines.push(
        `const ${N}_INTERVALS: { name: string; event: string; afterMs: number; suspectAfterMs?: number; escalateTo: string[] }[] = ${JSON.stringify(intervals)};`,
      );
    }
    lines.push(
      `export class ${N} extends DurableObject {`,
      `  private store: _SpecBlob;`,
      `  private _s: Record<string, unknown> = {};`,
      ...(one
        ? [
            `  private _mCreatedAt = 0;`,
            `  private _mLastAt: number | undefined;`,
            `  private _mAlerted: boolean | undefined;`,
            `  private _mAlertCount: number | undefined;`,
            `  private _mLastFiredAt: number | undefined;`,
            `  private _mSuspectFired: boolean | undefined;`,
          ]
        : zero
          ? []
          : [`  private metas = new Map<string, any>();`]),
      ...(finiteBudget
        ? [
      `  private dayIdx = -1;`,
      `  private reqCount = 0;`,
      `  private wrtCount = 0;`,
      `  private reqDirty = false;`,
      `  private wrtDirty = false;`,
          ]
        : []),
      `  private notifSeqCache: number | null = null;`,
      `  private collector: any[] | null = null;`,
      ...(hasRun ? [`  private hooks: Promise<unknown>[] = [];`] : []),
      `  private cachesLoaded = false;`,
      `  private initialized = false;`,
      ...(zero ? [] : [`  private nextAlarmAt: number | null = null;`, `  private lastSyncedAlarm: number | null | undefined = undefined;`]),
      ...(chain ? [`  private tail: Promise<unknown> = Promise.resolve();`] : []),
      `  private webhookCursor = 0;`,
      `  private webhookInFlight = new Set<number>();`,
      `  private webhookScanned = false;`,
      `  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {`,
      `    super(ctx, env as never);`,
      `    this.store = new _SpecBlob(ctx.storage.kv);`,
      `    this._init();`,
      `    this.store.flush();`,
      ...(zero
        ? []
        : [
            `    const seeded = this.store.get("alarm:next");`,
            `    if (typeof seeded === "number") this.lastSyncedAlarm = seeded;`,
          ]),
      ...(opts.webhook
        ? [
            `    const cur = this.store.get("meta:webhookCursor");`,
            `    if (typeof cur === "number") this.webhookCursor = cur;`,
            `    void this._replayWebhooks();`,
          ]
        : []),
      ...(zero ? [] : [`    void this._syncAlarm();`]),
      `  }`,
      `  protected _now(): number { return Date.now(); }`,
      `  protected async customAction(_name: string, _payload: string): Promise<void> {}`,
      `  private _init(): void {`,
      `    if (this.initialized) return;`,
      `    this.initialized = true;`,
      `    if (this.store.get("meta:initialized")) { this._loadCaches();${zero ? "" : " this._recompute();"}`,
      `      return; }`,
      `    for (const s of ${N}_STATES) if (this.store.get("state:" + s.name) === undefined) this.store.set("state:" + s.name, s.initial);`,
      ...(one
        ? [
            `    if (this.store.get("exp:" + ${N}_EV) === undefined) this.store.set("exp:" + ${N}_EV, { createdAt: this._now(), firedOffsets: [] });`,
          ]
        : zero
          ? []
          : [
              `    const now = this._now();`,
              `    for (const e of ${N}_INTERVALS) if (this.store.get("exp:" + e.name) === undefined) this.store.set("exp:" + e.name, { createdAt: now, firedOffsets: [] });`,
            ]),
      `    this.store.set("meta:initialized", true);`,
      `    this._loadCaches();`,
      ...(zero ? [] : [`    this._recompute();`]),
      `  }`,
      `  private _loadCaches(): void {`,
      `    if (this.cachesLoaded) return;`,
      `    this.cachesLoaded = true;`,
      `    const stored = new Map(this.store.list("state:"));`,
      `    for (const s of ${N}_STATES) this._s[s.name] = stored.get("state:" + s.name) ?? s.initial;`,
      ...(one
        ? [
            `    const mOne: any = new Map(this.store.list("exp:")).get("exp:" + ${N}_EV) ?? { createdAt: this._now(), firedOffsets: [] };`,
            `    this._mCreatedAt = mOne.createdAt;`,
            `    this._mLastAt = mOne.lastAt;`,
            `    this._mAlerted = mOne.alerted;`,
            `    this._mAlertCount = mOne.alertCount;`,
            `    this._mLastFiredAt = mOne.lastFiredAt;`,
            `    this._mSuspectFired = mOne.suspectFired;`,
          ]
        : zero
          ? []
          : [
              `    const metas = new Map(this.store.list("exp:"));`,
              `    for (const e of ${N}_INTERVALS) if (!this.metas.has(e.name)) this.metas.set(e.name, metas.get("exp:" + e.name) ?? { createdAt: this._now(), firedOffsets: [] });`,
            ]),
      `  }`,
    );
    if (one) {
      lines.push(
        `  private _saveMeta(): void {`,
        `    const o: any = { createdAt: this._mCreatedAt, firedOffsets: [] };`,
        `    if (this._mLastAt !== undefined) o.lastAt = this._mLastAt;`,
        `    if (this._mAlerted !== undefined) o.alerted = this._mAlerted;`,
        `    if (this._mAlertCount !== undefined) o.alertCount = this._mAlertCount;`,
        `    if (this._mLastFiredAt !== undefined) o.lastFiredAt = this._mLastFiredAt;`,
        `    if (this._mSuspectFired !== undefined) o.suspectFired = this._mSuspectFired;`,
        `    this.store.set("exp:" + ${N}_EV, o);`,
        `  }`,
      );
    } else if (!zero) {
      lines.push(
        `  private _expMeta(name: string): any {`,
        `    this._loadCaches();`,
        `    let m = this.metas.get(name);`,
        `    if (!m) { m = { createdAt: this._now(), firedOffsets: [] }; this.metas.set(name, m); this.store.set("exp:" + name, m); }`,
        `    return m;`,
        `  }`,
        `  private _saveExpMeta(name: string, meta: any): void { this.metas.set(name, meta); this.store.set("exp:" + name, meta); }`,
      );
    }
    lines.push(
      ...(finiteBudget
        ? [
      `  private _rollDay(): void {`,
      `    const idx = Math.floor(this._now() / 86400000);`,
      `    if (idx === this.dayIdx) return;`,
      `    if (this.dayIdx === -1) {`,
      `      const raw = this.store.get("budget:counters");`,
      `      if (Array.isArray(raw) && Number(raw[0]) === idx) {`,
      `        this.dayIdx = idx;`,
      `        this.reqCount = ${N}_REQ >= 0 ? Number(raw[1]) || 0 : 0;`,
      `        this.wrtCount = ${N}_WRT >= 0 ? Number(raw[2]) || 0 : 0;`,
      `        return;`,
      `      }`,
      `    }`,
      `    this.dayIdx = idx;`,
      `    this.reqCount = 0;`,
      `    this.wrtCount = 0;`,
      `    this.reqDirty = true;`,
      `  }`,
      `  private _bump(kind: "requests" | "writes"): void {`,
      `    this._rollDay();`,
      `    if (kind === "requests") { if (${N}_REQ < 0) return; this.reqCount++; this.reqDirty = true; }`,
      `    else { if (${N}_WRT < 0) return; this.wrtCount++; this.reqDirty = true; }`,
      `  }`,
      `  private _flushCounters(): void {`,
      `    if (!this.reqDirty) return;`,
      `    this.store.set("budget:counters", [this.dayIdx, this.reqCount, this.wrtCount, 0]);`,
      `    this.reqDirty = false;`,
      `  }`,
          ]
        : []),
      `  private _setState(field: string, value: unknown): void {`,
      ...(wrtLim >= 0
        ? [
            `    this._rollDay();`,
            `    if (${N}_WRT >= 0 && this.wrtCount >= ${N}_WRT) throw new _BudgetError("writes budget exceeded (" + ${N}_WRT + "/day)");`,
            `    this._bump("writes");`,
          ]
        : []),
      `    this._loadCaches();`,
      `    this._s[field] = value;`,
      `    this.store.set("state:" + field, value);`,
      `  }`,
      `  private _getField(name: string): unknown { this._loadCaches(); return this._s[name]; }`,
      ...(shared
        ? [`  private _notify(n: any): void { _shNotify(this, n); }`]
        : [
            `  private _notify(n: any): void {`,
            `    if (this.notifSeqCache === null) this.notifSeqCache = Number(this.store.get("meta:notifSeq") ?? 0);`,
            `    const seq = ++this.notifSeqCache;`,
            `    n.seq = seq;`,
            `    this.store.set("meta:notifSeq", seq);`,
            `    this.store.set("notif:" + String(seq).padStart(8, "0"), n);`,
            `    if (seq > 1000) this.store.delete("notif:" + String(seq - 1000).padStart(8, "0"));`,
            `    this.collector?.push(n);`,
            ...(opts.webhook ? [`    void this._dispatchWebhook(n);`] : []),
            `  }`,
          ]),
    );
    if (opts.webhook && shared) {
      lines.push(
        `  private _webhookUrl(): string | undefined { return _shWebhookUrl(this); }`,
        `  private async _dispatchWebhook(n: any): Promise<void> { return _shDispatchWebhook(this, n); }`,
        `  private async _replayWebhooks(): Promise<void> { return _shReplayWebhooks(this); }`,
      );
    } else if (opts.webhook) {
      lines.push(
        `  private _webhookUrl(): string | undefined {`,
        `    const u = (this.env as Record<string, unknown>)?.["STILL_WEBHOOK_URL"];`,
        `    return typeof u === "string" && u ? u : undefined;`,
        `  }`,
        `  private async _dispatchWebhook(n: any): Promise<void> {`,
        `    const url = this._webhookUrl();`,
        `    if (!url) return;`,
        `    if (n.seq !== undefined) this.webhookInFlight.add(n.seq);`,
        `    try {`,
        `      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(n) });`,
        `      if (!res.ok) throw new Error("webhook " + res.status);`,
        `      if (n.seq !== undefined && n.seq > this.webhookCursor) { this.webhookCursor = n.seq; this.store.set("meta:webhookCursor", this.webhookCursor); }`,
        `    } catch { /* stays pending for replay */ } finally { if (n.seq !== undefined) this.webhookInFlight.delete(n.seq); }`,
        `  }`,
        `  private async _replayWebhooks(): Promise<void> {`,
        `    const url = this._webhookUrl();`,
        `    if (!url) return;`,
        `    if (this.webhookScanned && Number(this.store.get("meta:notifSeq") ?? 0) <= this.webhookCursor) return;`,
        `    const after = "notif:" + String(this.webhookCursor).padStart(8, "0");`,
        `    const pending = this.store.list("notif:", { startAfter: after, limit: 1000 }).map(([, v]) => v as any).filter((n) => n.seq !== undefined && n.kind !== "log" && !this.webhookInFlight.has(n.seq));`,
        `    for (const n of pending) {`,
        `      try {`,
        `        const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(n) });`,
        `        if (!res.ok) break;`,
        `        this.webhookCursor = n.seq;`,
        `        this.store.set("meta:webhookCursor", this.webhookCursor);`,
        `      } catch { break; }`,
        `    }`,
        `    this.webhookScanned = true;`,
        `    this.store.flush();`,
        `  }`,
      );
    }
    if (one) {
      lines.push(
        `  private _recompute(): number | null {`,
        `    this._loadCaches();`,
        `    const base = this._mLastAt ?? this._mCreatedAt;`,
        `    let best: number | null = null;`,
        `    if (!this._mAlerted) {`,
        `      best = base + ${N}_AFTER;`,
        `      if (${N}_SUSPECT >= 0 && !this._mSuspectFired) best = Math.min(best, base + ${N}_SUSPECT);`,
        `    } else if (this._mLastFiredAt !== undefined) best = this._mLastFiredAt + ${N}_AFTER;`,
        `    this.nextAlarmAt = best;`,
        `    return best;`,
        `  }`,
      );
    } else if (!zero && shared) {
      lines.push(
        `  private _recompute(): number | null { return _shRecompute(this, ${N}_INTERVALS); }`,
      );
    } else if (!zero) {
      lines.push(
        `  private _recompute(): number | null {`,
        `    this._loadCaches();`,
        `    let best: number | null = null;`,
        `    const consider = (t: number) => { if (best === null || t < best) best = t; };`,
        `    for (const e of ${N}_INTERVALS) {`,
        `      const meta = this._expMeta(e.name);`,
        `      const base = meta.lastAt ?? meta.createdAt;`,
        `      if (!meta.alerted) {`,
        `        consider(base + e.afterMs);`,
        `        if (e.suspectAfterMs !== undefined && !meta.suspectFired) consider(base + e.suspectAfterMs);`,
        `      } else if (meta.lastFiredAt !== undefined) consider(meta.lastFiredAt + e.afterMs);`,
        `    }`,
        `    this.nextAlarmAt = best;`,
        `    return best;`,
        `  }`,
      );
    }
    if (!zero && shared) {
      lines.push(
        `  private _syncAlarm(): Promise<void> | void { return _shSyncAlarm(this); }`,
      );
    } else if (!zero) {
      lines.push(
        `  private async _syncAlarm(): Promise<void> {`,
        `    const next = this.nextAlarmAt;`,
        `    if (this.lastSyncedAlarm === next) return;`,
        `    if (next !== null && this.lastSyncedAlarm !== undefined && this.lastSyncedAlarm !== null && this.lastSyncedAlarm <= next) return;`,
        `    if (this.lastSyncedAlarm === undefined && next !== null && this.store.get("alarm:next") === next) { this.lastSyncedAlarm = next; return; }`,
        `    try {`,
        `      if (next === null) await this.ctx.storage.deleteAlarm(); else await this.ctx.storage.setAlarm(next);`,
        `      this.lastSyncedAlarm = next;`,
        `      this.store.set("alarm:next", next);`,
        `    } catch { this.lastSyncedAlarm = undefined; }`,
        `  }`,
      );
    }
    if (hasRun && shared) {
      lines.push(
        `  private _callHook(name: string, payload: string): void { _shCallHook(this, name, payload); }`,
        `  private async _drainHooks(): Promise<void> { return _shDrainHooks(this); }`,
      );
    } else if (hasRun) {
      lines.push(
        `  private _callHook(name: string, payload: string): void {`,
        `    const r = this.customAction(name, payload);`,
        `    if (r && typeof (r as { then?: unknown }).then === "function") this.hooks.push(r as Promise<unknown>);`,
        `  }`,
        `  private async _drainHooks(): Promise<void> {`,
        `    if (!this.hooks.length) return;`,
        `    const pending = this.hooks.splice(0);`,
        `    const settled = await Promise.allSettled(pending);`,
        `    const rejected = settled.find((s) => s.status === "rejected") as PromiseRejectedResult | undefined;`,
        `    if (rejected) throw rejected.reason;`,
        `  }`,
      );
    }
    lines.push(
      `  async handleStillEvent(trigger: string, payloadText: string): Promise<unknown> {`,
    );
    if (chain) {
      lines.push(
        `    const result = this.tail.then(() => this._inner(trigger, payloadText), () => this._inner(trigger, payloadText));`,
        `    this.tail = result.catch(() => {});`,
        `    return result;`,
      );
    } else {
      lines.push(`    return this._inner(trigger, payloadText);`);
    }
    lines.push(
      `  }`,
      `  private async _inner(trigger: string, payloadText: string): Promise<unknown> {`,
      `    this._init();`,
      `    const notifications: any[] = [];`,
      `    const prevCollector = this.collector;`,
      `    this.collector = notifications;`,
      `    try {`,
      ...(reqLim >= 0
        ? [
            `      this._rollDay();`,
            `      if (${N}_REQ >= 0 && this.reqCount >= ${N}_REQ) {`,
            `        return { ok: false, error: "requests budget exceeded (" + ${N}_REQ + "/day)", notifications };`,
            `      }`,
            `      this._bump("requests");`,
          ]
        : []),
      `      const now = this._now();`,
      `      this._loadCaches();`,
    );
    if (one) {
      lines.push(
        `      if (trigger === ${N}_EV) {`,
        `        this._mLastAt = now; this._mAlerted = false; this._mAlertCount = 0; this._mSuspectFired = false;`,
        `        this._saveMeta();`,
        `      }`,
      );
    } else if (!zero) {
      lines.push(
        `      for (const e of ${N}_INTERVALS) {`,
        `        if (e.event !== trigger) continue;`,
        `        const meta = this._expMeta(e.name);`,
        `        meta.lastAt = now; meta.alerted = false; meta.alertCount = 0; meta.suspectFired = false;`,
        `        this._saveExpMeta(e.name, meta);`,
        `      }`,
      );
    }
    lines.push(
      `      const startedAt = now;`,
      `      let budgetError: string | null = null;`,
      `      try {`,
    );
    let firstHandler = true;
    for (const h of a.handlers) {
      const kw = firstHandler ? "      if" : "      else if";
      firstHandler = false;
      lines.push(`        ${kw} (trigger === ${JSON.stringify(h.trigger)}) {`);
      for (const act of h.actions) {
        if (act.kind === "setNow") lines.push(`          this._setState(${JSON.stringify(act.field)}, now);`);
        else if (act.kind === "set") lines.push(`          this._setState(${JSON.stringify(act.field)}, ${genExprJs(act.expr)});`);
        else if (act.kind === "mark") lines.push(`          this._setState(${JSON.stringify(act.field)}, true);`);
        else if (act.kind === "alert")
          lines.push(
            `          this._notify({ ts: now, kind: "alert"${act.message !== undefined ? `, message: ${JSON.stringify(act.message)}` : ""} });`,
          );
        else if (act.kind === "log") lines.push(`          this._notify({ ts: now, kind: "log", message: ${JSON.stringify(act.message)} });`);
        else if (act.kind === "run") lines.push(`          this._callHook(${JSON.stringify(act.name)}, payloadText);`);
      }
      lines.push(`        }`);
    }
    lines.push(
      `      } catch (e) {`,
      `        if (e instanceof _BudgetError) budgetError = e.message;`,
      `        else throw e;`,
      `      }`,
      `      const elapsed = this._now() - startedAt;`,
      `      if (budgetError === null && ${N}_CPU > 0 && elapsed > ${N}_CPU) this._notify({ ts: this._now(), kind: "log", message: "cpu budget approx exceeded: ~" + elapsed + "ms > " + ${N}_CPU + "ms budget" });`,
      ...(finiteBudget ? [`      this._flushCounters();`,] : []),
    );
    if (!zero) lines.push(`      this._recompute();`);
    if (hasRun) {
      lines.push(
        `      try {`,
        `        await this._drainHooks();`,
        `      } catch (e) {`,
        `        this.store.flush();`,
        ...(zero ? [] : [`        const _sa = this._syncAlarm(); if (_sa) void _sa;`]),
        `        return { ok: false, error: e instanceof Error ? e.message : String(e), notifications };`,
        `      }`,
      );
    }
    if (opts.webhook) lines.push(`      await this._replayWebhooks();`);
    lines.push(
      `      this.store.flush();`,
      ...(zero ? [] : [`      const _sa = this._syncAlarm(); if (_sa) void _sa;`]),
      `      if (budgetError !== null) return { ok: false, error: budgetError, notifications };`,
      `      return { ok: true, notifications };`,
      `    } finally {`,
      `      this.collector = prevCollector;`,
      `    }`,
      `  }`,
    );
    if (!zero) {
      lines.push(
        `  async alarm(): Promise<void> {`,
      );
      if (chain) {
        lines.push(
          `    const run = this.tail.then(() => this._alarmInner(), () => this._alarmInner());`,
          `    this.tail = run.catch(() => {});`,
          `    await run;`,
        );
      } else {
        lines.push(`    await this._alarmInner();`);
      }
    if (shared) {
      lines.push(
        `  }`,
        `  private async _alarmInner(): Promise<void> { return _shAlarmInner(this, ${N}_INTERVALS, ${finiteBudget}, ${opts.webhook}); }`,
      );
    } else {
      lines.push(
        `  }`,
        `  private async _alarmInner(): Promise<void> {`,
        `    this.lastSyncedAlarm = undefined;`,
        `    this._init();`,
        `    const fired: any[] = [];`,
        `    const prevCollector = this.collector;`,
        `    this.collector = fired;`,
        `    try {`,
        `      const now = this._now();`,
      );
    if (one) {
      lines.push(
        `      {`,
        `        const base = this._mLastAt ?? this._mCreatedAt;`,
        `        const elapsed = now - base;`,
        `        if (!this._mAlerted && elapsed >= ${N}_AFTER) {`,
        `          this._mSuspectFired = true; this._mAlerted = true; this._mAlertCount = 1; this._mLastFiredAt = now;`,
        `          this._saveMeta();`,
        `          const n: any = { ts: now, kind: "alert", expectation: ${N}_EV, message: "silence: no '" + ${N}_EV + "' for " + elapsed + "ms", targets: ${N}_ESCALATE, alertCount: 1 };`,
        `          this._notify(n);`,
        `          if (${N}_ESCALATE.length > 0) this._notify({ ...n, kind: "escalate", ts: now });`,
        `        } else if (!this._mAlerted && !this._mSuspectFired && ${N}_SUSPECT >= 0 && elapsed >= ${N}_SUSPECT) {`,
        `          this._mSuspectFired = true;`,
        `          this._saveMeta();`,
        `          this._notify({ ts: now, kind: "suspect", expectation: ${N}_EV, message: "suspect silence: no '" + ${N}_EV + "' for " + elapsed + "ms", targets: ${N}_ESCALATE });`,
        `        } else if (this._mAlerted && this._mLastFiredAt !== undefined && now - this._mLastFiredAt >= ${N}_AFTER) {`,
        `          this._mAlertCount = (this._mAlertCount ?? 0) + 1;`,
        `          this._mLastFiredAt = now;`,
        `          this._saveMeta();`,
        `          this._notify({ ts: now, kind: "alert", expectation: ${N}_EV, message: "still silent: no '" + ${N}_EV + "'", targets: ${N}_ESCALATE, alertCount: this._mAlertCount });`,
        `        }`,
        `      }`,
      );
    } else {
      lines.push(
        `      for (const e of ${N}_INTERVALS) {`,
        `        const meta = this._expMeta(e.name);`,
        `        const base = meta.lastAt ?? meta.createdAt;`,
        `        const elapsed = now - base;`,
        `        if (!meta.alerted && elapsed >= e.afterMs) {`,
        `          meta.suspectFired = true; meta.alerted = true; meta.alertCount = 1; meta.lastFiredAt = now;`,
        `          this._saveExpMeta(e.name, meta);`,
        `          const n: any = { ts: now, kind: "alert", expectation: e.name, message: "silence: no '" + e.event + "' for " + elapsed + "ms", targets: e.escalateTo, alertCount: 1 };`,
        `          this._notify(n);`,
        `          if (e.escalateTo.length > 0) this._notify({ ...n, kind: "escalate", ts: now });`,
        `        } else if (!meta.alerted && !meta.suspectFired && e.suspectAfterMs !== undefined && elapsed >= e.suspectAfterMs) {`,
        `          meta.suspectFired = true;`,
        `          this._saveExpMeta(e.name, meta);`,
        `          this._notify({ ts: now, kind: "suspect", expectation: e.name, message: "suspect silence: no '" + e.event + "' for " + elapsed + "ms", targets: e.escalateTo });`,
        `        } else if (meta.alerted && meta.lastFiredAt !== undefined && now - meta.lastFiredAt >= e.afterMs) {`,
        `          meta.alertCount = (meta.alertCount ?? 0) + 1;`,
        `          meta.lastFiredAt = now;`,
        `          this._saveExpMeta(e.name, meta);`,
        `          this._notify({ ts: now, kind: "alert", expectation: e.name, message: "still silent: no '" + e.event + "'", targets: e.escalateTo, alertCount: meta.alertCount });`,
        `        }`,
        `      }`,
      );
    }
    lines.push(
        ...(finiteBudget ? [`      this._flushCounters();`,] : []),
        `      this._recompute();`,
      );
      if (opts.webhook) lines.push(`      await this._replayWebhooks();`);
      lines.push(
        `      this.store.flush();`,
        `    } catch {`,
        `      this.store.flush();`,
        `      try {`,
        `        const retryAt = Date.now() + 1000;`,
        `        await this.ctx.storage.setAlarm(retryAt);`,
        `        this.lastSyncedAlarm = retryAt;`,
        `      } catch { this.lastSyncedAlarm = undefined; }`,
        `      return;`,
        `    } finally {`,
        `      this.collector = prevCollector;`,
        `    }`,
        `    await this._syncAlarm();`,
        `  }`,
      );
    }
    }
    if (shared) {
      lines.push(
        `  private _getState(): Record<string, unknown> { return _shGetState(this); }`,
        `  async fetch(request: Request): Promise<Response> {`,
        `    return _shFetch(this, request, ${JSON.stringify(N)});`,
        `  }`,
        `}`,
        ``,
      );
    } else {
    lines.push(
      `  private _getState(): Record<string, unknown> {`,
      `    this._loadCaches();`,
      `    return { ...this._s };`,
      `  }`,
      `  async fetch(request: Request): Promise<Response> {`,
      `    const url = new URL(request.url);`,
      `    const parts = url.pathname.split("/").filter(Boolean);`,
      `    if (request.method === "POST" && parts[0] === "event" && parts[1]) {`,
      `      let text = "";`,
      `      if (request.body) {`,
      `        try { text = await collectStreamText(request.body, 8 * 1024 * 1024); }`,
      `        catch { return new Response("payload too large", { status: 413 }); }`,
      `      }`,
      `      const result = await this.handleStillEvent(parts[1], text) as { ok: boolean };`,
      `      return Response.json(result, { status: result.ok ? 200 : 429 });`,
      `    }`,
      `    if (request.method === "GET" && parts[0] === "state") {`,
      `      return Response.json({ actor: ${JSON.stringify(N)}, state: this._getState(), trace: null });`,
      `    }`,
      `    if (request.method === "GET" && parts[0] === "notifications") {`,
      `      const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") ?? 100) || 100));`,
      `      const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);`,
      `      const entries = this.store.list("notif:", { limit: offset + limit });`,
      `      return Response.json({ notifications: entries.slice(offset).map(([, v]) => v) });`,
      `    }`,
      `    return new Response("Still actor. POST /event/<trigger>, GET /state, GET /notifications", { status: 404 });`,
      `  }`,
      `}`,
      ``,
    );
    }
  }
  return lines.join("\n") + "\n";
}



/** Minimal worker shell for specialized apps: health + auth + direct
 *  env routing + RPC/stream-through event fast paths + fetch fallback.
 *  No routesCache, no queue/email/workflow/area/aggregate handlers
 *  (specialization qualification excludes those features). */
function specializedWorkerTs(
  program: Program,
  imports: { streamImport: string; securityImport: string },
  opts: { authOn: boolean },
): string {
  const names = program.actors.map((a) => a.name);
  const routesChain = program.actors
    .map((a) => `part0 === ${JSON.stringify(a.name.toLowerCase())} ? env.${bindingName(a.name)}`)
    .join(" : ") + " : undefined";
  const lines: string[] = [
    `// Generated by Still compiler (--specialize) — do not edit by hand.`,
    `import { collectStreamText } from "${imports.streamImport}";`,
  ];
  if (opts.authOn) {
    // Inlined security helpers (identical semantics to runtime/security.ts)
    // so specialized bundles do not pay the module wrapper.
    lines.push(
      `function _timingSafeEqual(a: string, b: string): boolean {`,
      `  let diff = a.length ^ b.length;`,
      `  const len = Math.max(a.length, b.length);`,
      `  for (let i = 0; i < len; i++) {`,
      `    const ca = i < a.length ? a.charCodeAt(i) : 0;`,
      `    const cb = i < b.length ? b.charCodeAt(i) : 0;`,
      `    diff |= ca ^ cb;`,
      `  }`,
      `  return diff === 0;`,
      `}`,
      `function isAuthorized(input: { authorization: string | null; tokenHeader: string | null }, secret: string | undefined): boolean {`,
      `  if (!secret) return true;`,
      `  if (input.tokenHeader !== null) return _timingSafeEqual(input.tokenHeader, secret);`,
      `  if (input.authorization === null || !input.authorization.startsWith("Bearer ")) return false;`,
      `  return _timingSafeEqual(input.authorization.slice(7), secret);`,
      `}`,
      `function contentLengthOk(contentLength: string | null): boolean {`,
      `  if (contentLength === null) return true;`,
      `  const trimmed = contentLength.trim();`,
      `  if (trimmed === "") return true;`,
      `  const n = Number(trimmed);`,
      `  return !Number.isFinite(n) || n <= 8388608;`,
      `}`,
    );
  }
  lines.push(
    `import { ${names.join(", ")} } from "./actors.js";`,
    `export { ${names.join(", ")} };`,
    `type ActorNamespace = { getByName(name: string): any };`,
    `export default {`,
    `  async fetch(request: Request, env: Record<string, any>, _ctx: ExecutionContext) {`,
    `    try {`,
    `    const url = new URL(request.url);`,
    `    const parts = url.pathname.split("/").filter(Boolean);`,
    `    const search = url.search;`,
    `    if (parts[0] === "__health") return Response.json({ ok: true, still: 1 });`,
    `    if (parts.length < 2) return new Response("Still app. POST /<actor>/<instance>/event/<trigger>", { status: 200 });`,
  );
  if (opts.authOn) {
    lines.push(
      `    const secret = env["STILL_ACTOR_TOKEN"] as string | undefined;`,
      `    if (!isAuthorized({ authorization: request.headers.get("authorization"), tokenHeader: request.headers.get("x-still-token") }, secret)) return new Response("unauthorized", { status: 401 });`,
    );
  }
  lines.push(
    `    const part0 = (parts[0] ?? "").toLowerCase();`,
    `    const ns = ${routesChain};`,
    `    if (!ns) return new Response("unknown actor", { status: 404 });`,
    `    const instance = decodeURIComponent(parts[1] ?? "default");`,
    `    const stub = (ns as ActorNamespace).getByName(instance);`,
    `    const evLen = Number(request.headers.get("content-length") ?? 0);`,
    `    if (parts[2] === "event" && parts[3] && evLen > 262144) {`,
    `      const rest = "/" + parts.slice(2).join("/") + search;`,
    `      return stub.fetch("https://still.internal" + rest, request);`,
    `    }`,
    // No typeof guard: every generated specialized/shape class defines
    // handleStillEvent, so the check is always true in this tier
    // (stub-measured -39B minified on the minimal shape). The full
    // generic worker keeps its guard.
    `    if (parts[2] === "event" && parts[3]) {`,
  );
  if (opts.authOn) lines.push(`      if (!contentLengthOk(request.headers.get("content-length"))) return new Response("payload too large", { status: 413 });`);
  lines.push(
    `      let text = "";`,
    `      if (request.body) {`,
    `        try { text = await collectStreamText(request.body, 8 * 1024 * 1024); }`,
    `        catch { return new Response("payload too large", { status: 413 }); }`,
    `      }`,
    `      const result = await stub.handleStillEvent(decodeURIComponent(parts[3]), text) as { ok: boolean };`,
    `      return Response.json(result, { status: result.ok ? 200 : 429 });`,
    `    }`,
    `    const rest = "/" + parts.slice(2).join("/") + search;`,
    `    return stub.fetch("https://still.internal" + rest, request);`,
    `    } catch (e) { if (e instanceof URIError) return new Response("invalid URL encoding", { status: 400 }); throw e; }`,
    `  },`,
    `};`,
    ``,
  );
  return lines.join("\n") + "\n";
}

/**
 * Per-shape qualification: the base specialized subset PLUS at most one
 * interval expectation per actor and no `run` actions (no async hooks —
 * the per-shape template is fully synchronous). Storage format is the
 * compact single-row "main" object, NOT the shared blob format:
 * switching between full/specialized/per-shape backends on existing DO
 * storage is unsupported (documented tradeoff for bundle size).
 */
export function specializeShapeQualification(program: Program): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  for (const a of program.actors) {
    const intervals = a.expectations.filter((e) => e.kind === "interval");
    if (intervals.length > 1) reasons.push(`actor ${a.name}: per-shape backend supports at most one interval expectation`);
    for (const h of a.handlers) {
      for (const act of h.actions) {
        if (act.kind === "run") reasons.push(`actor ${a.name}: run actions not supported in per-shape backend`);
      }
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * Per-shape specialized actors.ts: self-contained Durable Object classes
 * in the prototype's compact style (single "main" storage row with state
 * fields inline, constants folded, no generic engine/adapter/blob-store
 * machinery). Behavioral parity with the full engine is pinned by
 * differential tests (tests/specialize.test.ts, shape mode); storage
 * FORMAT intentionally differs (documented tradeoff).
 */
function specializedShapeActorsTs(program: Program, imports: { streamImport: string }): string {
  const lines: string[] = [
    `// Generated by Still compiler (--specialize --specialize-shape) — do not edit by hand.`,
    `// Per-shape backend: compact single-row storage format (see SPEC).`,
    `import { DurableObject } from "cloudflare:workers";`,
    `import { collectStreamText } from "${imports.streamImport}";`,
    `const _shNk = (s: number) => "notif:" + String(s).padStart(8, "0");`,
    ``,
  ];
  // Phase 4 E5: multi-actor shared helpers. Single-actor programs keep
  // the original inline emission byte-for-byte (perf-gate baselines).
  const shared = program.actors.length > 1;
  if (shared) {
    const anyNotify = program.actors.some(
      (x) =>
        x.expectations.some((e) => e.kind === "interval") ||
        x.handlers.some((h) => h.actions.some((act) => act.kind === "alert" || act.kind === "log")) ||
        (x.budget.cpuMs ?? 10) > 0,
    );
    const anyFinite = program.actors.some((x) => (x.budget.requestsPerDay ?? -1) >= 0 || (x.budget.writesPerDay ?? -1) >= 0);
    const anyInterval = program.actors.some((x) => x.expectations.some((e) => e.kind === "interval"));
    lines.push(
      `function _shPersist(self: any): void { if (self._dirty) { self.kv.put("main", self.m); self._dirty = false; } }`,
      `function _shInit(self: any, defaults: Record<string, unknown>, hasInterval: boolean): void {`,
      `  let m = self.kv.get("main");`,
      `  if (!m || typeof m !== "object") { m = defaults; self.kv.put("main", m); }`,
      `  if (Array.isArray(m.notifications)) {`,
      `    for (const entry of m.notifications) if (entry && typeof entry.seq === "number") self.kv.put(_shNk(entry.seq), entry);`,
      `    delete m.notifications; self.kv.put("main", m);`,
      `  }`,
      `  if (hasInterval && !m.lastAt) m.lastAt = m.createdAt;`,
      `  self.m = m;`,
      `  if (hasInterval) { self._synced = typeof m.alarmNext === "number" && m.alarmNext ? m.alarmNext : undefined; void self._syncAlarm(); }`,
      `}`,
    );
    if (anyNotify) {
      lines.push(
        `function _shNotify(self: any, n: any): void {`,
        `  const m = self.m;`,
        `  m.notifSeq++;`,
        `  n.seq = m.notifSeq;`,
        `  self.kv.put(_shNk(m.notifSeq), n);`,
        `  if (m.notifSeq > 1000) self.kv.delete(_shNk(m.notifSeq - 1000));`,
        `  self._dirty = true;`,
        `  self._collector?.push(n);`,
        `  const url = (self.env as Record<string, unknown>)?.["STILL_WEBHOOK_URL"];`,
        `  if (typeof url === "string" && url) void fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(n) }).catch(() => {});`,
        `}`,
      );
    }
    if (anyFinite) {
      lines.push(
        `function _shDayRoll(self: any, now: number): void {`,
        `  const idx = Math.floor(now / 86400000);`,
        `  if (self.m.dayIdx !== idx) { self.m.dayIdx = idx; self.m.req = 0; self.m.writes = 0; self._dirty = true; }`,
        `}`,
      );
    }
    if (anyInterval) {
      lines.push(
        `function _shNextAlarm(self: any, afterMs: number, suspectAfterMs: number | undefined): number | null {`,
        `  const m = self.m;`,
        `  if (m.alerted) return m.lastFiredAt ? m.lastFiredAt + afterMs : null;`,
        `  const base = m.lastAt ?? m.createdAt;`,
        `  let best = base + afterMs;`,
        `  if (suspectAfterMs !== undefined && !m.suspectFired) best = Math.min(best, base + suspectAfterMs);`,
        `  return best;`,
        `}`,
        `async function _shSyncAlarm(self: any): Promise<void> {`,
        `  const next = self._nextAlarm();`,
        `  if (self._synced === next) return;`,
        `  if (next !== null && typeof self._synced === "number" && self._synced <= next) return;`,
        `  try {`,
        `    if (next === null) await self.ctx.storage.deleteAlarm(); else await self.ctx.storage.setAlarm(next);`,
        `    self._synced = next === null ? undefined : next;`,
        `    self.m.alarmNext = next ?? 0;`,
        `  } catch { self._synced = undefined; }`,
        `}`,
        `async function _shAlarm(self: any, ev: string, afterMs: number, suspectAfterMs: number | undefined, targets: string[]): Promise<void> {`,
        `  self._synced = undefined;`,
        `  const now = self._now();`,
        `  const m = self.m;`,
        `  const base = m.lastAt ?? m.createdAt;`,
        `  const elapsed = now - base;`,
        `  if (!m.alerted && elapsed >= afterMs) {`,
        `    m.suspectFired = true; m.alerted = true; m.alertCount = 1; m.lastFiredAt = now;`,
        `    const n: any = { ts: now, kind: "alert", expectation: ev, message: "silence: no '" + ev + "' for " + elapsed + "ms", targets, alertCount: 1 };`,
        `    self._notify(n);`,
        `    if (targets.length > 0) self._notify({ ...n, kind: "escalate", ts: now });`,
        `  } else if (suspectAfterMs !== undefined && !m.alerted && !m.suspectFired && elapsed >= suspectAfterMs) {`,
        `    m.suspectFired = true;`,
        `    self._notify({ ts: now, kind: "suspect", expectation: ev, message: "suspect silence: no '" + ev + "' for " + elapsed + "ms", targets });`,
        `  } else if (m.alerted && m.lastFiredAt && now - m.lastFiredAt >= afterMs) {`,
        `    m.alertCount++;`,
        `    m.lastFiredAt = now;`,
        `    self._notify({ ts: now, kind: "alert", expectation: ev, message: "still silent: no '" + ev + "'", targets, alertCount: m.alertCount });`,
        `  }`,
        `  self._persist();`,
        `  await self._syncAlarm();`,
        `}`,
      );
    }
    lines.push(
      `async function _shFetch(self: any, request: Request, actorName: string, stateOf: (s: any) => Record<string, unknown>): Promise<Response> {`,
      `  const url = new URL(request.url);`,
      `  const parts = url.pathname.split("/").filter(Boolean);`,
      `  if (request.method === "POST" && parts[0] === "event" && parts[1]) {`,
      `    let text = "";`,
      `    if (request.body) {`,
      `      try { text = await collectStreamText(request.body, 8 * 1024 * 1024); }`,
      `      catch { return new Response("payload too large", { status: 413 }); }`,
      `    }`,
      `    const result = await self.handleStillEvent(parts[1], text) as { ok: boolean };`,
      `    return Response.json(result, { status: result.ok ? 200 : 429 });`,
      `  }`,
      `  if (request.method === "GET" && parts[0] === "state") {`,
      `    return Response.json({ actor: actorName, state: stateOf(self), trace: null });`,
      `  }`,
      `  if (request.method === "GET" && parts[0] === "notifications") {`,
      `    const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") ?? 100) || 100));`,
      `    const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);`,
      `    const rows: any[] = [];`,
      `    for (const e of self.kv.list({ prefix: "notif:" }) as Iterable<[string, any]>) rows.push(e[1]);`,
      `    rows.sort((x: any, y: any) => x.seq - y.seq);`,
      `    return Response.json({ notifications: rows.slice(offset, offset + limit) });`,
      `  }`,
      `  return new Response("Still actor. POST /event/<trigger>, GET /state, GET /notifications", { status: 404 });`,
      `}`,
      ``,
    );
  }
  const genExprShape = (e: import("./ast.js").Expr): string => {
    switch (e.kind) {
      case "number":
      case "string":
      case "bool":
        return JSON.stringify(e.value) as string;
      case "ref":
        return `Number(this.m.${e.name} ?? 0)`;
      case "now":
        return "this._now()";
      case "bin":
        return `(${genExprShape(e.left)} ${e.op} ${genExprShape(e.right)})`;
      case "cmp":
      case "logic":
        // Unreachable for qualified programs (specializeQualification rejects comparisons/boolean expressions).
        return `(${genExprShape(e.left)} ${e.op} ${genExprShape(e.right)})`;
      case "not":
        return `(!${genExprShape(e.expr)})`;
    }
  };
  for (const a of program.actors) {
    const N = a.name;
    const reqLim = a.budget.requestsPerDay ?? -1;
    const wrtLim = a.budget.writesPerDay ?? -1;
    const cpuMs = a.budget.cpuMs ?? 10;
    const finite = reqLim >= 0 || wrtLim >= 0;
    const interval = a.expectations.find((e) => e.kind === "interval") as
      | { event: string; afterMs: number; suspectAfterMs?: number; escalateTo: string[] }
      | undefined;
    const hasNotify = !!interval || a.handlers.some((h) => h.actions.some((x) => x.kind === "alert" || x.kind === "log")) || cpuMs > 0;
    const fieldInits = a.states.map((s) => `${s.name}: ${JSON.stringify(s.initial ?? zeroValue(s.type))}`).join(", ");
    const mainFields = [
      `v: 1`,
      ...(fieldInits ? [fieldInits] : []),
      `notifSeq: 0`,
      ...(interval
        ? [`createdAt: this._now()`, `lastAt: 0`, `alerted: false`, `alertCount: 0`, `lastFiredAt: 0`, `suspectFired: false`, `alarmNext: 0`]
        : []),
      ...(finite ? [`dayIdx: 0`, `req: 0`, `writes: 0`] : []),
    ].join(", ");
    lines.push(`export class ${N} extends DurableObject {`);
    lines.push(
      `  private kv: any;`,
      `  private m: any;`,
      `  private _dirty = false;`,
      `  private _collector: any[] | null = null;`,
      ...(interval ? [`  private _synced: number | undefined;`] : []),
      `  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {`,
      `    super(ctx, env as never);`,
      `    this.kv = ctx.storage.kv;`,
      ...(shared
        ? [`    _shInit(this, { ${mainFields} }, ${interval ? "true" : "false"});`]
        : [
            `    let m = this.kv.get("main");`,
            `    if (!m || typeof m !== "object") {`,
            `      m = { ${mainFields} };`,
            `      this.kv.put("main", m);`,
            `    }`,
            `    if (Array.isArray(m.notifications)) {`,
            `      for (const entry of m.notifications) if (entry && typeof entry.seq === "number") this.kv.put(_shNk(entry.seq), entry);`,
            `      delete m.notifications; this.kv.put("main", m);`,
            `    }`,
            ...(interval
              ? [
                  `    if (!m.lastAt) m.lastAt = m.createdAt;`,
                  `    this.m = m;`,
                  `    this._synced = typeof m.alarmNext === "number" && m.alarmNext ? m.alarmNext : undefined;`,
                  `    void this._syncAlarm();`,
                ]
              : [`    this.m = m;`]),
          ]),
    );
    lines.push(
      `  }`,
      `  protected _now(): number { return Date.now(); }`,
      shared
        ? `  private _persist(): void { _shPersist(this); }`
        : `  private _persist(): void { if (this._dirty) { this.kv.put("main", this.m); this._dirty = false; } }`,
    );
    if (finite && shared) {
      lines.push(`  private _dayRoll(now: number): void { _shDayRoll(this, now); }`);
    } else if (finite) {
      lines.push(
        `  private _dayRoll(now: number): void {`,
        `    const idx = Math.floor(now / 86400000);`,
        `    if (this.m.dayIdx !== idx) { this.m.dayIdx = idx; this.m.req = 0; this.m.writes = 0; this._dirty = true; }`,
        `  }`,
      );
    }
    if (hasNotify && shared) {
      lines.push(`  private _notify(n: any): void { _shNotify(this, n); }`);
    } else if (hasNotify) {
      lines.push(
        `  private _notify(n: any): void {`,
        `    const m = this.m;`,
        `    m.notifSeq++;`,
        `    n.seq = m.notifSeq;`,
        `    this.kv.put(_shNk(m.notifSeq), n);`,
        `    if (m.notifSeq > 1000) this.kv.delete(_shNk(m.notifSeq - 1000));`,
        `    this._dirty = true;`,
        `    this._collector?.push(n);`,
        `    const url = (this.env as Record<string, unknown>)?.["STILL_WEBHOOK_URL"];`,
        `    if (typeof url === "string" && url) void fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(n) }).catch(() => {});`,
        `  }`,
      );
    }
    if (interval && shared) {
      lines.push(
        `  private _nextAlarm(): number | null { return _shNextAlarm(this, ${interval.afterMs}, ${interval.suspectAfterMs !== undefined ? interval.suspectAfterMs : "undefined"}); }`,
        `  private _syncAlarm(): Promise<void> | void { return _shSyncAlarm(this); }`,
      );
    } else if (interval) {
      lines.push(
        `  private _nextAlarm(): number | null {`,
        `    const m = this.m;`,
        `    if (m.alerted) return m.lastFiredAt ? m.lastFiredAt + ${interval.afterMs} : null;`,
        `    const base = m.lastAt ?? m.createdAt;`,
        `    let best = base + ${interval.afterMs};`,
        ...(interval.suspectAfterMs !== undefined
          ? [`        if (!m.suspectFired) best = Math.min(best, base + ${interval.suspectAfterMs});`]
          : []),
        `    return best;`,
        `  }`,
        `  private _syncAlarm(): Promise<void> | void {`,
        `    const next = this._nextAlarm();`,
        `    if (this._synced === next) return;`,
        `    if (next !== null && typeof this._synced === "number" && this._synced <= next) return;`,
        `    return this._applyAlarm(next);`,
        `  }`,
        `  private async _applyAlarm(next: number | null): Promise<void> {`,
        `    try {`,
        `      if (next === null) await this.ctx.storage.deleteAlarm(); else await this.ctx.storage.setAlarm(next);`,
        `      this._synced = next === null ? undefined : next;`,
        `      this.m.alarmNext = next ?? 0;`,
        `    } catch { this._synced = undefined; }`,
        `  }`,
      );
    }
    // handleStillEvent (flattened: no separate _inner async layer —
    // stub-measured -52B minified and one less promise per event on
    // the minimal shape; try/finally preserves collector restore on
    // every early return and on throw, exactly as the wrapper did)
    lines.push(
      `  async handleStillEvent(trigger: string, payloadText: string): Promise<unknown> {`,
      `    const notifications: any[] = [];`,
      `    const prevCollector = this._collector;`,
      `    this._collector = notifications;`,
      `    try {`,
      `    const t0 = this._now();`,
      `    const now = t0;`,
      `    const m = this.m;`,
    );
    if (finite && reqLim >= 0) {
      lines.push(
        `    this._dayRoll(now);`,
        `    if (m.req >= ${reqLim}) { this._persist(); return { ok: false, error: "requests budget exceeded (${reqLim}/day)", notifications }; }`,
        `    m.req++; this._dirty = true;`,
      );
    } else if (finite) {
      lines.push(`    this._dayRoll(now);`);
    }
    if (interval) {
      lines.push(
        `    if (trigger === ${JSON.stringify(interval.event)}) { m.lastAt = now; m.alerted = false; m.alertCount = 0; m.suspectFired = false; this._dirty = true; }`,
      );
    }
    let firstHandler = true;
    for (const h of a.handlers) {
      const kw = firstHandler ? "    if" : "    else if";
      firstHandler = false;
      lines.push(`    ${kw} (trigger === ${JSON.stringify(h.trigger)}) {`);
      for (const act of h.actions) {
        const gate =
          finite && wrtLim >= 0
            ? `      if (m.writes >= ${wrtLim}) { this._persist(); return { ok: false, error: "writes budget exceeded (${wrtLim}/day)", notifications }; } m.writes++; this._dirty = true;\n`
            : "";
        if (act.kind === "setNow") lines.push(`${gate}      m.${act.field} = now; this._dirty = true;`);
        else if (act.kind === "set") {
          const v = act.expr.kind === "ref" ? `m.${act.expr.name}` : genExprShape(act.expr);
          lines.push(`${gate}      m.${act.field} = ${v}; this._dirty = true;`);
        } else if (act.kind === "mark") lines.push(`${gate}      m.${act.field} = true; this._dirty = true;`);
        else if (act.kind === "alert")
          lines.push(
            `      this._notify({ ts: now, kind: "alert"${act.message !== undefined ? `, message: ${JSON.stringify(act.message)}` : ""} });`,
          );
        else if (act.kind === "log") lines.push(`      this._notify({ ts: now, kind: "log", message: ${JSON.stringify(act.message)} });`);
      }
      lines.push(`    }`);
    }
    lines.push(
      ...(cpuMs > 0 ? [`    if (this._now() - t0 > ${cpuMs}) this._notify({ ts: this._now(), kind: "log", message: "cpu budget approx exceeded: ~" + (this._now() - t0) + "ms > " + ${cpuMs} + "ms budget" });`] : []),
      `    this._persist();`,
    );
    if (interval) lines.push(`    const _sa = this._syncAlarm(); if (_sa) void _sa;`);
    lines.push(
      `    return { ok: true, notifications: ${hasNotify ? "notifications" : "[]"} };`,
      `    } finally { this._collector = prevCollector; }`,
      `  }`,
    );
    if (hasNotify) {
      // _notify collects into m.notifications; per-event return must be the
      // events fired during THIS event — track via length snapshot instead:
      // (handled by _notify pushing to collector when set below)
    }
    if (interval && shared) {
      lines.push(
        `  async alarm(): Promise<void> {`,
        `    return _shAlarm(this, ${JSON.stringify(interval.event)}, ${interval.afterMs}, ${interval.suspectAfterMs !== undefined ? interval.suspectAfterMs : "undefined"}, ${JSON.stringify(interval.escalateTo)});`,
        `  }`,
      );
    } else if (interval) {
      lines.push(
        `  async alarm(): Promise<void> {`,
        `    this._synced = undefined;`,
        `    const now = this._now();`,
        `    const m = this.m;`,
        `    const base = m.lastAt ?? m.createdAt;`,
        `    const elapsed = now - base;`,
        `    if (!m.alerted && elapsed >= ${interval.afterMs}) {`,
        `      m.suspectFired = true; m.alerted = true; m.alertCount = 1; m.lastFiredAt = now;`,
        `      const n: any = { ts: now, kind: "alert", expectation: ${JSON.stringify(interval.event)}, message: "silence: no '" + ${JSON.stringify(interval.event)} + "' for " + elapsed + "ms", targets: ${JSON.stringify(interval.escalateTo)}, alertCount: 1 };`,
        `      this._notify(n);`,
        `      if (${JSON.stringify(interval.escalateTo)}.length > 0) this._notify({ ...n, kind: "escalate", ts: now });`,
        `    }`,
      );
      if (interval.suspectAfterMs !== undefined) {
        lines.push(
          `    else if (!m.alerted && !m.suspectFired && elapsed >= ${interval.suspectAfterMs}) {`,
          `      m.suspectFired = true;`,
          `      this._notify({ ts: now, kind: "suspect", expectation: ${JSON.stringify(interval.event)}, message: "suspect silence: no '" + ${JSON.stringify(interval.event)} + "' for " + elapsed + "ms", targets: ${JSON.stringify(interval.escalateTo)} });`,
          `    }`,
        );
      }
      lines.push(
        `    else if (m.alerted && m.lastFiredAt && now - m.lastFiredAt >= ${interval.afterMs}) {`,
        `      m.alertCount++;`,
        `      m.lastFiredAt = now;`,
        `      this._notify({ ts: now, kind: "alert", expectation: ${JSON.stringify(interval.event)}, message: "still silent: no '" + ${JSON.stringify(interval.event)} + "'", targets: ${JSON.stringify(interval.escalateTo)}, alertCount: m.alertCount });`,
        `    }`,
        `    this._persist();`,
        `    await this._syncAlarm();`,
        `  }`,
      );
    }
    const stateFields = a.states.map((s) => `${s.name}: this.m.${s.name}`).join(", ");
    if (shared) {
      lines.push(
        `  async fetch(request: Request): Promise<Response> {`,
        `    return _shFetch(this, request, ${JSON.stringify(N)}, (s: any) => ({ ${a.states.map((s) => `${s.name}: s.m.${s.name}`).join(", ")} }));`,
        `  }`,
        `}`,
        ``,
      );
    } else lines.push(
      `  async fetch(request: Request): Promise<Response> {`,
      `    const url = new URL(request.url);`,
      `    const parts = url.pathname.split("/").filter(Boolean);`,
      `    if (request.method === "POST" && parts[0] === "event" && parts[1]) {`,
      `      let text = "";`,
      `      if (request.body) {`,
      `        try { text = await collectStreamText(request.body, 8 * 1024 * 1024); }`,
      `        catch { return new Response("payload too large", { status: 413 }); }`,
      `      }`,
      `      const result = await this.handleStillEvent(parts[1], text) as { ok: boolean };`,
      `      return Response.json(result, { status: result.ok ? 200 : 429 });`,
      `    }`,
      `    if (request.method === "GET" && parts[0] === "state") {`,
      `      return Response.json({ actor: ${JSON.stringify(N)}, state: { ${stateFields} }, trace: null });`,
      `    }`,
      `    if (request.method === "GET" && parts[0] === "notifications") {`,
      `      const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") ?? 100) || 100));`,
      `      const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);`,
      `      const rows: any[] = [];`,
      `      for (const e of this.kv.list({ prefix: "notif:" }) as Iterable<[string, any]>) rows.push(e[1]);`,
      `      rows.sort((x: any, y: any) => x.seq - y.seq);`,
      `      return Response.json({ notifications: rows.slice(offset, offset + limit) });`,
      `    }`,
      `    return new Response("Still actor. POST /event/<trigger>, GET /state, GET /notifications", { status: 404 });`,
      `  }`,
      `}`,
      ``,
    );
  }
  return lines.join("\n") + "\n";
}


export function compile(program: Program, opts: CompileOptions = {}): CompiledProgram {
  // Feature inference defaults: AI only when a parse-due action exists,
  // bindings only when the program declares `uses` bindings. Explicit
  // features always win. (Bundle audit: sentinel full->lite measured.)
  const hasParseDue = program.actors.some((a) => a.handlers.some((h) => h.actions.some((x) => x.kind === "parseDue")));
  const hasUses = program.actors.some((a) => a.bindings.length > 0);
  const aiOn = opts.features?.ai ?? hasParseDue;
  const bindingsOn = opts.features?.bindings ?? hasUses;
  const authOn = opts.auth !== false;
  const variantFile = aiOn && bindingsOn ? "do.js" : aiOn ? "do-ai.js" : bindingsOn ? "do-bindings.js" : "do-lite.js";
  const runtimeImport = opts.runtimeImport
    ? opts.runtimeImport.replace(/do(?:-lite|-ai|-bindings)?\.js$/, variantFile)
    : `../runtime/${variantFile}`;
  const engineImport = opts.runtimeImport
    ? opts.runtimeImport.replace(/do(?:-lite|-ai|-bindings)?\.js$/, "engine.js")
    : "../runtime/engine.js";
  const securityImport = opts.runtimeImport
    ? opts.runtimeImport.replace(/do(?:-lite|-ai|-bindings)?\.js$/, "security.js")
    : "../runtime/security.js";
  const streamImport = opts.runtimeImport
    ? opts.runtimeImport.replace(/do(?:-lite|-ai|-bindings)?\.js$/, "stream.js")
    : "../runtime/stream.js";
  const blobstoreImport = opts.runtimeImport
    ? opts.runtimeImport.replace(/do(?:-lite|-ai|-bindings)?\.js$/, "blobstore.js")
    : "../runtime/blobstore.js";
  const workflowBindings = [
    ...new Map(
      program.actors.flatMap((a) => a.bindings.filter((b) => b.kind === "workflow")).map((b) => [b.name.toUpperCase(), b.name.toUpperCase()]),
    ).values(),
  ];
  const workflowClassNames = workflowBindings.map(workflowClassName);
  // Implicit bindings for `slice ... via workflow` actions: `<ACTOR>_SLICE`.
  const sliceWorkflowBindings: string[] = [];
  {
    const seen = new Set<string>();
    for (const a of program.actors) {
      const hasVia = a.handlers.some((h) => h.actions.some((x) => x.kind === "slice" && x.via === "workflow"));
      if (!hasVia) continue;
      const b = `${bindingName(a.name)}_SLICE`;
      if (!seen.has(b)) {
        seen.add(b);
        sliceWorkflowBindings.push(b);
      }
    }
  }
  const sliceWorkflowClassNames = sliceWorkflowBindings.map(workflowClassName);
  const workflowSliceImport = opts.runtimeImport
    ? opts.runtimeImport.replace(/do(?:-lite|-ai|-bindings)?\.js$/, "workflowSlice.js")
    : "../runtime/workflowSlice.js";
  const configs = program.actors.map(toActorConfig);

  const areaActors = program.actors.filter(
    (a) => a.areaQuorum !== undefined && a.expectations.some((e) => e.kind === "interval"),
  );
  const aggregateActors = program.actors.filter((a) => a.aggregates.length > 0);
  const phiActors = new Set(
    program.actors.filter((a) => a.expectations.some((e) => e.kind === "interval" && e.phi)).map((a) => a.name),
  );
  const phiImport = opts.runtimeImport
    ? opts.runtimeImport.replace(/do(?:-lite|-ai|-bindings)?\.js$/, "phi.js")
    : "../runtime/phi.js";
  const parseDueActors = new Set(
    program.actors.filter((a) => a.handlers.some((h) => h.actions.some((x) => x.kind === "parseDue"))).map((a) => a.name),
  );
  const parseDueImport = opts.runtimeImport
    ? opts.runtimeImport.replace(/do(?:-lite|-ai|-bindings)?\.js$/, "parseDue.js")
    : "../runtime/parseDue.js";
  const sliceActors = new Set(
    program.actors
      .filter((a) => a.handlers.some((h) => h.actions.some((x) => x.kind === "slice" && x.via !== "workflow")))
      .map((a) => a.name),
  );
  const sliceImport = opts.runtimeImport
    ? opts.runtimeImport.replace(/do(?:-lite|-ai|-bindings)?\.js$/, "slice.js")
    : "../runtime/slice.js";
  // Phase 4 E6 capability injection sets: derived evaluation is needed
  // when an actor declares derived values OR uses setExpr actions.
  const derivedActors = new Set(
    program.actors
      .filter(
        (a) =>
          (a.derived?.length ?? 0) > 0 ||
          a.handlers.some((h) => h.actions.some((x) => x.kind === "set" && (x.expr.kind === "bin" || x.expr.kind === "cmp" || x.expr.kind === "logic" || x.expr.kind === "not"))),
      )
      .map((a) => a.name),
  );
  const derivedImport = opts.runtimeImport
    ? opts.runtimeImport.replace(/do(?:-lite|-ai|-bindings)?\.js$/, "derived.js")
    : "../runtime/derived.js";
  const aggregateImport = opts.runtimeImport
    ? opts.runtimeImport.replace(/do(?:-lite|-ai|-bindings)?\.js$/, "aggregate.js")
    : "../runtime/aggregate.js";
  const specOn = opts.specialize === true || opts.specializeShape === true;
  if (specOn && opts.hooksFile) {
    throw new Error("--hooks: the specialized backends inline action bodies and do not call src/hooks.ts; drop --hooks or the specialize flag");
  }
  // The delegation is only emitted for programs that actually declare a
  // `run` action; without one the generic no-op stays in the base class.
  const hooksOn =
    opts.hooksFile === true &&
    program.actors.some((a) => a.handlers.some((h) => h.actions.some((x) => x.kind === "run")));
  const actorsTs = specOn
    ? (() => {
        const q = specializeQualification(program);
        if (!q.ok) throw new Error(`--specialize: program does not qualify: ${q.reasons.join("; ")}`);
        if (opts.specializeShape) {
          const sq = specializeShapeQualification(program);
          if (!sq.ok) throw new Error(`--specialize-shape: program does not qualify: ${sq.reasons.join("; ")}`);
          return specializedShapeActorsTs(program, { streamImport });
        }
        return specializedActorsTs(program, { streamImport }, { webhook: opts.specializeWebhook === true });
      })()
    : [
    `// Generated by Still compiler — do not edit by hand. Source of truth: your .still file.`,
    ...(workflowBindings.length || sliceWorkflowBindings.length ? [`import { WorkflowEntrypoint } from "cloudflare:workers";`] : []),
    ...(sliceWorkflowBindings.length ? [`import { runSliceChunks } from "${workflowSliceImport}";`] : []),
    ...(phiActors.size ? [`import { phiAccrual, phiThresholds } from "${phiImport}";`] : []),
    ...(parseDueActors.size ? [`import { parseDueText, applyParsedImpl } from "${parseDueImport}";`] : []),
    ...(derivedActors.size ? [`import { createDerivedImpl } from "${derivedImport}";`] : []),
    ...(aggregateActors.length ? [`import { createAggEngineImpl, createAggregatePushImpl } from "${aggregateImport}";`] : []),
    ...(sliceActors.size ? [`import { createSliceImpl } from "${sliceImport}";`] : []),
    `import { StillActor } from "${runtimeImport}";`,
    ...(hooksOn ? [`import { customAction as stillUserHook } from "./hooks.js";`] : []),
    ...(areaActors.length || aggregateActors.length
      ? [
          `import { ${[...(areaActors.length ? ["AreaWatch"] : []), ...(aggregateActors.length ? ["AggregateWatch"] : [])].join(", ")} } from "${runtimeImport}";`,
        ]
      : []),
    `import type { ActorConfig } from "${engineImport}";`,
    ``,
    ...configs.flatMap((c) => {
      const actor = program.actors.find((a) => a.name === c.name);
      const interval = actor?.expectations.find((e) => e.kind === "interval");
      const lines = [
        `export const ${c.name}_CONFIG: ActorConfig = ${JSON.stringify(c, null, 2)};`,
        `export class ${c.name} extends StillActor {`,
        `  static readonly __stillConfig: ActorConfig = ${c.name}_CONFIG;`,
        ...(phiActors.has(c.name) ? [`  protected override phiImpl() { return { phiAccrual, phiThresholds }; }`] : []),
        ...(parseDueActors.has(c.name)
          ? [
              `  protected override parseDueImpl() { return parseDueText; }`,
              `  protected override parseDueApply() { return applyParsedImpl; }`,
            ]
          : []),
        ...(derivedActors.has(c.name) ? [`  protected override derivedImpl() { return createDerivedImpl(); }`] : []),
        ...(actor && actor.aggregates.length > 0
          ? [
              `  protected override aggEngineImpl() { return createAggEngineImpl(); }`,
              `  protected override aggregatePushImpl() { return createAggregatePushImpl(); }`,
            ]
          : []),
        ...(sliceActors.has(c.name) ? [`  protected override sliceImplFactory() { return createSliceImpl; }`] : []),
        ...(hooksOn
          ? [`  protected override async customAction(name: string, payload: string): Promise<void> { return stillUserHook("${c.name}", name, payload); }`]
          : []),
        `}`,
        ``,
      ];
      if (interval && interval.kind === "interval" && actor?.areaQuorum !== undefined) {
        lines.push(
          `export class ${c.name}AreaWatch extends AreaWatch {`,
          `  static readonly __areaConfig = { actor: "${c.name}", event: "${interval.event}", timeoutMs: ${interval.afterMs}, quorum: ${actor?.areaQuorum ?? 3} };`,
          `}`,
          ``,
        );
      }
      if (actor && actor.aggregates.length > 0) {
        const fieldMap = new Map<string, number | undefined>();
        for (const agg of actor.aggregates) {
          const prev = fieldMap.get(agg.field);
          fieldMap.set(agg.field, prev === undefined ? agg.idleMs : agg.idleMs !== undefined ? Math.min(prev ?? agg.idleMs, agg.idleMs) : prev);
        }
        const fields = [...fieldMap.entries()].map(([field, idleMs]) => (idleMs !== undefined ? { field, idleMs } : { field }));
        lines.push(
          `export class ${c.name}AggregateWatch extends AggregateWatch {`,
          `  static readonly __aggregateConfig = ${JSON.stringify({ actor: c.name, fields })};`,
          `}`,
          ``,
        );
      }
      return lines;
    }),
    ...sliceWorkflowBindings.flatMap((b) => [
      `// Slice workflow for "${b}": override processLine(item, hook) with your per-item logic.`,
      `// Each chunk is one step.do: completed chunks are persisted by the workflow`,
      `// engine and never re-run on resume (vs the DO backend's 16-item checkpoints).`,
      `export class ${workflowClassName(b)} extends WorkflowEntrypoint {`,
      `  async processLine(item: string, _hook: string) { return item; }`,
      `  async run(event: Readonly<{ payload: unknown }>, step: { do<T>(name: string, fn: () => Promise<T>): Promise<T> }) {`,
      `    const payload = event.payload as { items: string[]; chunkSize: number; hook: string };`,
      `    return runSliceChunks(payload.items, payload.chunkSize, (n, fn) => step.do(n, fn), (item) => this.processLine(item, payload.hook));`,
      `  }`,
      `}`,
      ``,
    ]),
    ...workflowBindings.flatMap((b) => [
      `// Workflow "${b}": override run() with your steps (step.do is idempotent + retry-safe).`,
      `export class ${workflowClassName(b)} extends WorkflowEntrypoint {`,
      `  async run(event: { payload: unknown }, step: { do<T>(name: string, fn: () => Promise<T>): Promise<T> }) {`,
      `    return step.do("echo", async () => ({ received: event.payload }));`,
      `  }`,
      `}`,
      ``,
    ]),
  ].join("\n");

  const routes = configs
    .map((c) => `      "${c.name.toLowerCase()}": env.${bindingName(c.name)},`)
    .join("\n");
  const areaBlockLarge = areaActors.length
    ? `       const areaEvent = AREA_EVENTS[(parts[0] ?? "").toLowerCase()];
       const areaNs = env[\`\${(parts[0] ?? "").toUpperCase()}_AREA\`];
       if (areaEvent && trigger === areaEvent && areaNs) {
         const akey = (parts[0] ?? "").toLowerCase() + ":" + instance;
         const throttleMs = Math.min(60_000, Math.max(250, Math.floor((AREA_TIMEOUTS[(parts[0] ?? "").toLowerCase()] ?? 600_000) / 4)));
         const nowMs = Date.now();
         if (nowMs - (areaLastPing.get(akey) ?? 0) >= throttleMs) {
           areaLastPing.set(akey, nowMs);
           const areaStub = areaNs.getByName("default");
           if (typeof areaStub.handleAreaPing === "function") ctx.waitUntil(areaStub.handleAreaPing(instance).catch(() => {}));
         }
       }
`
    : "";
  const queueRouteEntries: Record<string, { binding: string; trigger: string }[]> = {};
  for (const a of program.actors) {
    for (const h of a.handlers) {
      if (h.trigger !== "queue" || !h.arg) continue;
      const q = h.arg.toLowerCase();
      (queueRouteEntries[q] ??= []).push({ binding: bindingName(a.name), trigger: "queue" });
    }
  }
  const queueRoutesTs = JSON.stringify(queueRouteEntries);
  const emailBindings = program.actors
    .filter((a) => a.handlers.some((h) => h.trigger === "email"))
    .map((a) => `env.${bindingName(a.name)}`)
    .join(", ");

  if (specOn && opts.assets) throw new Error("--specialize does not support --assets (v1 minimal worker shell)");
  const workerTs = specOn
    ? specializedWorkerTs(program, { streamImport, securityImport }, { authOn })
    : [
    `// Generated by Still compiler — do not edit by hand.`,
    ...(authOn ? [`import { isAuthorized, contentLengthOk } from "${securityImport}";`] : []),
    `import { collectStreamText } from "${streamImport}";`,
    `import { ${[...program.actors.map((a) => a.name), ...areaActors.map((a) => `${a.name}AreaWatch`), ...aggregateActors.map((a) => `${a.name}AggregateWatch`), ...workflowClassNames, ...sliceWorkflowClassNames].join(", ")} } from "./actors.js";`,
    `export { ${[...program.actors.map((a) => a.name), ...areaActors.map((a) => `${a.name}AreaWatch`), ...aggregateActors.map((a) => `${a.name}AggregateWatch`), ...workflowClassNames, ...sliceWorkflowClassNames].join(", ")} };`,
    ...(areaActors.length
      ? [
          `const AREA_EVENTS: Record<string, string> = { ${areaActors.map((a) => `"${a.name.toLowerCase()}": "${(a.expectations.find((e) => e.kind === "interval") as { event: string }).event}"`).join(", ")} };`,
          `const AREA_TIMEOUTS: Record<string, number> = { ${areaActors.map((a) => `"${a.name.toLowerCase()}": ${(a.expectations.find((e) => e.kind === "interval") as { afterMs: number }).afterMs}`).join(", ")} };`,
          `const areaLastPing = new Map<string, number>();`,
        ]
      : []),
    ...(Object.keys(queueRouteEntries).length ? [`const QUEUE_ROUTES: Record<string, { binding: string; trigger: string }[]> = ${queueRoutesTs};`] : []),
    ``,
    `const _dp = (s: string): string | null => { try { return decodeURIComponent(s); } catch { return null; } };`,
    `const _bad = () => new Response("invalid URL encoding", { status: 400 });`,
    `type ActorStub = { fetch(input: string | Request, init?: RequestInit): Promise<Response>; handleStillEvent?(trigger: string, payload: string, fx?: string): Promise<unknown>; handleStillEventBatch?(events: unknown[]): Promise<unknown>; handleAreaPing?(instance: string): Promise<unknown> };`,
    `type ActorNamespace = { getByName(name: string): ActorStub };`,
    `const routesCache = new WeakMap<object, Record<string, ActorNamespace | undefined>>();`,
    ``,
    ``,
    `export default {`,
    `  async fetch(request: Request, env: Record<string, ActorNamespace>, ctx: { waitUntil(p: Promise<unknown>): void }) {`,
    `    // Fast pathname parse (string scan beats new URL()+split on the hot path; measured ~4x).`,
    `    const rawUrl = request.url;`,
    `    const schemeIdx = rawUrl.indexOf("://");`,
    `    const pathStart = schemeIdx === -1 ? 0 : rawUrl.indexOf("/", schemeIdx + 3);`,
    `    const parts: string[] = [];`,
    `    if (pathStart !== -1) {`,
    `      let i = pathStart;`,
    `      while (i < rawUrl.length) {`,
    `        const j = rawUrl.indexOf("/", i + 1);`,
    `        const q = rawUrl.indexOf("?", i + 1);`,
    `        let end = j === -1 ? rawUrl.length : j;`,
    `        if (q !== -1 && q < end) end = q;`,
    `        if (end > i + 1) parts.push(rawUrl.slice(i + 1, end));`,
    `        if (end >= rawUrl.length || q === end) break;`,
    `        i = j;`,
    `      }`,
    `    }`,
    `    const search = (() => { const q = rawUrl.indexOf("?"); return q === -1 ? "" : rawUrl.slice(q); })();`,
    `    // /<actor>/<instance>/<rest...>  e.g. /home/kitchen/event/ping`,
    `    if (parts[0] === "__health") return Response.json({ ok: true, still: 1 });`,
    `    if (parts.length < 2) {`,
    ...(opts.assets ? [
    `      const assets = (env as unknown as Record<string, { fetch(req: Request): Promise<Response> } | undefined>)["ASSETS"];`,
    `      if (assets) return assets.fetch(request);`,
    ] : []),
    `      return new Response("Still app. POST /<actor>/<instance>/event/<trigger>", { status: 200 });`,
    `    }`,
    ...(authOn ? [
    `    // Optional shared-secret gate: set env STILL_ACTOR_TOKEN to require`,
    `    // header 'x-still-token: <secret>' or 'Authorization: Bearer <secret>'.`,
    `    const secret = (env as unknown as Record<string, string | undefined>)["STILL_ACTOR_TOKEN"];`,
    `    if (!isAuthorized({ authorization: request.headers.get("authorization"), tokenHeader: request.headers.get("x-still-token") }, secret)) return new Response("unauthorized", { status: 401 });`,
    ] : []),
    ...(workflowBindings.length || sliceWorkflowBindings.length ? [
    `    // /__workflow/<BINDING>/<id> — trigger (POST JSON params) / inspect (GET) a Workflow instance`,
    `    if (parts[0] === "__workflow" && parts[1] && parts[2]) {`,
    `      const wb = _dp(parts[1]);`,
    `      const widRaw = _dp(parts[2]);`,
    `      if (wb === null || widRaw === null) return _bad();`,
    `      const wf = (env as unknown as Record<string, { create(o: { id: string; params?: unknown }): Promise<{ id: string }>; get(id: string): Promise<{ status(): Promise<unknown> }> } | undefined>)[wb.toUpperCase()];`,
    `      if (!wf) return new Response("unknown workflow binding", { status: 404 });`,
    `      const wid = widRaw;`,
    `      if (request.method === "POST") {`,
    `        let text = "";`,
    `        if (request.body) {`,
    `          try { text = await collectStreamText(request.body, 8 * 1024 * 1024); } catch { return new Response("payload too large", { status: 413 }); }`,
    `        }`,
    `        let params: unknown = null;`,
    `        if (text.trim() !== "") {`,
    `          try { params = JSON.parse(text); } catch { return new Response("invalid JSON body", { status: 400 }); }`,
    `        }`,
    `        const inst = await wf.create({ id: wid, params });`,
    `        return Response.json({ id: inst.id });`,
    `      }`,
    `      try { const inst = await wf.get(wid); return Response.json(await inst.status()); } catch { return new Response("unknown workflow instance", { status: 404 }); }`,
    `    }`,
    ] : []),
    ...(aggregateActors.length
      ? [
          `    // /aggregate/<actor>/state — cross-actor aggregate companion DO`,
          `    if (parts[0] === "aggregate" && parts[1]) {`,
          `      const aggActor = _dp(parts[1]);`,
          `      if (aggActor === null) return _bad();`,
          `      const aggNs = env[\`\${aggActor.toUpperCase()}_AGGREGATE\`];`,
          `      if (!aggNs) return new Response("unknown aggregate", { status: 404 });`,
          `      const rest = "/" + parts.slice(2).join("/") + search;`,
          `      return aggNs.getByName("default").fetch("https://still.internal" + rest, request);`,
          `    }`,
        ]
      : []),
    ...(areaActors.length
      ? [
          `    // /area/<actor>/state|notifications — area-quorum companion DO`,
          `    if (parts[0] === "area" && parts[1]) {`,
          `      const areaActor = _dp(parts[1]);`,
          `      if (areaActor === null) return _bad();`,
          `      const areaNs = env[\`\${areaActor.toUpperCase()}_AREA\`];`,
          `      if (!areaNs) return new Response("unknown area", { status: 404 });`,
          `      const rest = "/" + parts.slice(2).join("/") + search;`,
          `      return areaNs.getByName("default").fetch("https://still.internal" + rest, request);`,
          `    }`,
        ]
      : []),
    `    let routes = routesCache.get(env);`,
    `    if (!routes) { routes = {`,
    routes,
    `    }; routesCache.set(env, routes); }`,
    `    const ns = routes[(parts[0] ?? "").toLowerCase()];`,
    `    if (!ns) {`,
    ...(opts.assets ? [
    `      const assets = (env as unknown as Record<string, { fetch(req: Request): Promise<Response> } | undefined>)["ASSETS"];`,
    `      if (assets) return assets.fetch(request);`,
    ] : []),
    `      return new Response("unknown actor", { status: 404 });`,
    `    }`,
    `    const instance = _dp(parts[1] ?? "default");`,
    `    if (instance === null) return _bad();`,
    `    let trigger = "";`,
    `    if (parts[2] === "event" && parts[3]) {`,
    `      const decodedTrigger = _dp(parts[3]);`,
    `      if (decodedTrigger === null) return _bad();`,
    `      trigger = decodedTrigger;`,
    `    }`,
    `    const stub = ns.getByName(instance);`,
    `    // Large-body path: stream the Request straight into the DO (no worker-side
     // collect + RPC string serialization copy). DO fetch enforces the same
     // 8MiB cap. Chunked bodies without Content-Length take the RPC path.
     const evLen = Number(request.headers.get("content-length") ?? 0);
     if (parts[2] === "event" && parts[3] && evLen > 262144) {
${areaBlockLarge}       const rest = "/" + parts.slice(2).join("/") + search;
       return stub.fetch("https://still.internal" + rest, request);
     }
     // RPC fast path for events: direct method call, no subrequest serialization.`,
    `    if (parts[2] === "event" && parts[3] && typeof stub.handleStillEvent === "function") {`,
    ...(authOn ? [`      if (!contentLengthOk(request.headers.get("content-length"))) return new Response("payload too large", { status: 413 });`] : []),
    `      // Streamed body read with a hard cap (chunked bodies have no Content-Length).`,
    `      let text = "";`,
    `      if (request.body) {`,
    `        try { text = await collectStreamText(request.body, 8 * 1024 * 1024); }`,
    `        catch { return new Response("payload too large", { status: 413 }); }`,
    `      }`,
    `      const result = await stub.handleStillEvent(trigger, text) as { ok: boolean };`,
    ...(areaActors.length
      ? [
          `      const areaEvent = AREA_EVENTS[(parts[0] ?? "").toLowerCase()];`,
          `      const areaNs = env[\`\${(parts[0] ?? "").toUpperCase()}_AREA\`];`,
          `      if (areaEvent && trigger === areaEvent && areaNs) {`,
          `        // Throttle area pings per instance (area detection is quorum-heuristic;`,
          `        // per-instance silence alerts stay exact). One DO hop per window max.`,
          `        const akey = (parts[0] ?? "").toLowerCase() + ":" + instance;`,
          `        const throttleMs = Math.min(60_000, Math.max(250, Math.floor((AREA_TIMEOUTS[(parts[0] ?? "").toLowerCase()] ?? 600_000) / 4)));`,
          `        const nowMs = Date.now();`,
          `        if (nowMs - (areaLastPing.get(akey) ?? 0) >= throttleMs) {`,
          `          areaLastPing.set(akey, nowMs);`,
          `          const areaStub = areaNs.getByName("default");`,
          `          if (typeof areaStub.handleAreaPing === "function") ctx.waitUntil(areaStub.handleAreaPing(instance).catch(() => {}));`,
          `        }`,
          `      }`,
        ]
      : []),
    `      return Response.json(result, { status: result.ok ? 200 : 429 });`,
    `    }`,
    `    // Batch events: POST /<actor>/<instance>/events with {"events":[{"trigger":"ping","payload":"..."}]} or a JSON array.`,
    `    // One RPC, one serialized unit of work in the actor (one blob flush / alarm sync).`,
    `    if (parts[2] === "events" && request.method === "POST" && typeof stub.handleStillEventBatch === "function") {`,
    ...(authOn ? [`      if (!contentLengthOk(request.headers.get("content-length"))) return new Response("payload too large", { status: 413 });`] : []),
    `      if (evLen > 262144) {`,
    `        const rest = "/" + parts.slice(2).join("/") + search;`,
    `        return stub.fetch("https://still.internal" + rest, request);`,
    `      }`,
    `      let text = "";`,
    `      if (request.body) {`,
    `        try { text = await collectStreamText(request.body, 8 * 1024 * 1024); } catch { return new Response("payload too large", { status: 413 }); }`,
    `      }`,
    `      let parsed: unknown;`,
    `      try { parsed = JSON.parse(text); } catch { return new Response("invalid JSON body", { status: 400 }); }`,
    `      const events = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? (parsed as { events?: unknown }).events : undefined;`,
    `      if (!Array.isArray(events)) return new Response('expected {"events":[...]} or a JSON array of events', { status: 400 });`,
    `      const result = await stub.handleStillEventBatch(events) as { ok: boolean };`,
    `      return Response.json(result, { status: result.ok ? 200 : 429 });`,
    `    }`,
    `    const rest = "/" + parts.slice(2).join("/") + search;`,
    `    return stub.fetch("https://still.internal" + rest, request);`,
    `  },`,
    ...(emailBindings ? [
    `  async email(message: { to: string; raw: ReadableStream }, env: Record<string, ActorNamespace>, ctx: { waitUntil(p: Promise<unknown>): void }) {`,
    `    // Forward inbound mail to every actor that declares an 'on email' handler.`,
    `    // Instance name = local part of the recipient address (shop@your-domain -> "shop").`,
    `    // Read the single-consumption stream ONCE (capped), then fan out via RPC in parallel.`,
    `    let text: string;`,
    `    try { text = await collectStreamText(message.raw, 8 * 1024 * 1024); }`,
    `    catch { return; } // oversized mail dropped, not dispatched to actors`,
    `    const instance = (message.to.split("@")[0] || "").split("+")[0] || "default";`,
    `    const targets: ActorNamespace[] = [${emailBindings}];`,
    `    ctx.waitUntil(Promise.allSettled(targets.map((ns) => {`,
    `      const stub = ns.getByName(instance);`,
    `      return typeof stub.handleStillEvent === "function"`,
    `        ? stub.handleStillEvent("email", text)`,
    `        : stub.fetch("https://still.internal/event/email", { method: "POST", body: text });`,
    `    })));`,
    `  },`,
    ] : []),
    ...(Object.keys(queueRouteEntries).length ? [
    `  async queue(batch: { queue: string; messages: { body: unknown; ack(): void; retry(): void }[] }, env: Record<string, ActorNamespace>) {`,
    `    const routes = QUEUE_ROUTES[batch.queue] ?? [];`,
    `    for (const message of batch.messages) {`,
    `      const fxRaw = message.body && typeof message.body === "object" ? (message.body as Record<string, unknown>)["__stillFx"] : undefined;`,
    `      const fx = typeof fxRaw === "string" ? fxRaw : undefined;`,
    `      const bodyObj = message.body && typeof message.body === "object" ? { ...(message.body as Record<string, unknown>) } : null;`,
    `      if (bodyObj) delete bodyObj["__stillFx"];`,
    `      const instance = bodyObj && typeof bodyObj["instance"] === "string" ? (bodyObj["instance"] as string) : "default";`,
    `      const payload = bodyObj && "body" in bodyObj ? JSON.stringify(bodyObj["body"]) : JSON.stringify(bodyObj ?? message.body ?? "");`,
    `      let failed = false;`,
    `      for (const r of routes) {`,
    `        const stub = env[r.binding]!.getByName(instance);`,
    `        if (typeof stub.handleStillEvent === "function") {`,
    `          const result = await stub.handleStillEvent(r.trigger, payload, fx) as { ok: boolean } | undefined;`,
    `          if (result && result.ok === false) failed = true;`,
    `        }`,
    `      }`,
    `      // Per-message settlement: failures retry (or DLQ per wrangler config),`,
    `      // successes ack — never silently drop a failed delivery.`,
    `      if (failed && typeof message.retry === "function") message.retry();`,
    `      else if (typeof message.ack === "function") message.ack();`,
    `    }`,
    `  },`,
    ] : []),
    `};`,
    ``,
  ].join("\n");

  const appName = normalizeAppName(opts.appName ?? "still-app");
  const wrangler: Record<string, unknown> = {
    $schema: "node_modules/wrangler/config-schema.json",
    name: appName,
    main: "src/index.ts",
    compatibility_date: opts.compatibilityDate ?? "2025-01-01",
    // nodejs_compat makes wrangler inject ~12.5KiB of unenv polyfills, so
    // it is emitted only when the bundle graph actually imports node:*
    // builtins. Specialized output has none (template + stream/security).
    // Full builds: the sole node:* import is AsyncLocalStorage, which
    // lives in do-fx.ts only (Phase 4 E1) — bindings variants (do.ts /
    // do-bindings.ts, which extend StillActorFx) keep the flag; lite/ai
    // variants (do-lite.ts / do-ai.ts) have zero node:* imports and omit
    // it. Measured stub delta: 41.75->29.29KiB minimal-full upload.
    ...(specOn || !bindingsOn ? {} : { compatibility_flags: ["nodejs_compat"] }),
    // Minified upload ~40% smaller (measured); entry exports (DO classes,
    // RPC method names as properties) are preserved by the bundler.
    minify: true,
    // Specialized builds skip source-map upload (measured -34B JS comment
    // on the minimal shape; maps already skipped by default without
    // observability). Full builds keep the default for stack mapping.
    ...(specOn ? { upload_source_maps: false } : {}),
    // AI binding only when a parse-due handler exists (or --ai forced):
    // the runtime fallback is optional (env.AI absent => deterministic only).
    ...(aiOn ? { ai: { binding: "AI" } } : {}),
    durable_objects: {
      bindings: [
        ...configs.map((c) => ({ name: bindingName(c.name), class_name: c.name })),
        ...areaActors.map((a) => ({ name: `${bindingName(a.name)}_AREA`, class_name: `${a.name}AreaWatch` })),
        ...aggregateActors.map((a) => ({ name: `${bindingName(a.name)}_AGGREGATE`, class_name: `${a.name}AggregateWatch` })),
      ],
    },
    migrations: [
      {
        tag: "v1",
        new_sqlite_classes: [
          ...configs.map((c) => c.name),
          ...areaActors.map((a) => `${a.name}AreaWatch`),
          ...aggregateActors.map((a) => `${a.name}AggregateWatch`),
        ],
      },
    ],
  };

  // Opt-in platform bindings declared via `uses ...;` in actors.
  // KV/D1 ids are placeholders: replace with real ids before `wrangler deploy`
  // (local `wrangler dev` works with placeholders). R2 buckets/queues are
  // created by name on deploy when using wrangler v4 resource provisioning.
  const declared = new Map<string, string>();
  for (const a of program.actors) for (const b of a.bindings) declared.set(b.name.toUpperCase(), b.kind);
  const byKind = (kind: string) => [...declared.entries()].filter(([, k]) => k === kind).map(([name]) => name);
  const kvNames = byKind("kv");
  if (kvNames.length) wrangler["kv_namespaces"] = kvNames.map((binding) => ({ binding, id: "REPLACE_WITH_KV_NAMESPACE_ID" }));
  const r2Names = byKind("r2");
  if (r2Names.length) wrangler["r2_buckets"] = r2Names.map((binding) => ({ binding, bucket_name: binding.toLowerCase() }));
  const d1Names = byKind("d1");
  if (d1Names.length)
    wrangler["d1_databases"] = d1Names.map((binding) => ({
      binding,
      database_name: binding.toLowerCase(),
      database_id: "REPLACE_WITH_D1_DATABASE_ID",
    }));
  const queueNames = byKind("queue");
  if (queueNames.length) {
    const dlqByQueue = new Map<string, string>();
    for (const a of program.actors) {
      for (const b of a.bindings) {
        if (b.kind === "queue" && b.dlq) dlqByQueue.set(b.name.toUpperCase(), b.dlq.toLowerCase());
      }
    }
    wrangler["queues"] = {
      producers: queueNames.map((binding) => ({ binding, queue: binding.toLowerCase() })),
      consumers: queueNames.map((binding) => {
        const dlq = dlqByQueue.get(binding);
        return { queue: binding.toLowerCase(), max_batch_size: 10, ...(dlq ? { dead_letter_queue: dlq } : {}) };
      }),
    };
  }
  const analyticsNames = byKind("analytics");
  if (analyticsNames.length) wrangler["analytics_engine_datasets"] = analyticsNames.map((binding) => ({ binding }));
  const vectorizeNames = byKind("vectorize");
  if (vectorizeNames.length) {
    const remoteNames = new Set(
      program.actors.flatMap((a) => a.bindings.filter((b) => b.kind === "vectorize" && b.remote).map((b) => b.name.toUpperCase())),
    );
    wrangler["vectorize"] = vectorizeNames.map((binding) => ({
      binding,
      index_name: binding.toLowerCase(),
      ...(opts.vectorizeRemote || remoteNames.has(binding) ? { remote: true } : {}),
    }));
  }
  const hyperdriveNames = byKind("hyperdrive");
  if (hyperdriveNames.length)
    wrangler["hyperdrive"] = hyperdriveNames.map((binding) => ({
      binding,
      id: "REPLACE_WITH_HYPERDRIVE_ID",
      // No committed credentials: local connection string only when the
      // user explicitly passes hyperdriveLocal (dev-only convenience).
      ...(opts.hyperdriveLocal ? { localConnectionString: opts.hyperdriveLocal } : {}),
    }));
  const allWorkflowBindings = [...workflowBindings, ...sliceWorkflowBindings.filter((b) => !workflowBindings.includes(b))];
  if (allWorkflowBindings.length)
    wrangler["workflows"] = allWorkflowBindings.map((binding) => ({
      binding,
      name: binding.toLowerCase(),
      class_name: workflowClassName(binding),
    }));
  const serviceNames = byKind("service");
  if (serviceNames.length)
    wrangler["services"] = serviceNames.map((binding) => ({ binding, service: appName }));
  if (opts.assets) wrangler["assets"] = { directory: "./public", binding: "ASSETS" };

  return { actorsTs, workerTs, wrangler, costReport: costReportFor(program), certificate: certificateFor(program) };
}
