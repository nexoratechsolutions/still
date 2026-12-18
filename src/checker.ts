/** Semantic checker: catches expectation/budget mistakes before deploy. */

import type { Action, ActorDecl, Expr, Program } from "./ast.js";

function walkExpr(expr: Expr, visit: (e: Expr) => void): void {
  // Iterative walk: flat expressions build left-deep trees that would
  // overflow the call stack under naive recursion.
  const stack: Expr[] = [expr];
  while (stack.length) {
    const e = stack.pop() as Expr;
    visit(e);
    if (e.kind === "bin" || e.kind === "cmp" || e.kind === "logic") stack.push(e.left, e.right);
    else if (e.kind === "not") stack.push(e.expr);
  }
}

export interface Diagnostic {
  severity: "error" | "warning";
  message: string;
  actor?: string;
  line?: number;
  col?: number;
}

const ZERO: Record<string, number | string | boolean> = {
  Time: 0,
  Number: 0,
  String: "",
  Bool: false,
};

// Reserved words (including strict-mode / module reserved words) cannot be
// emitted as generated `export class <name>` declarations.
const JS_RESERVED_WORDS = new Set([
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

export function zeroValue(type: string): number | string | boolean {
  return ZERO[type] ?? 0;
}

export function analyze(program: Program): Diagnostic[] {
  const diags: Diagnostic[] = [];
  const actorNames = new Set<string>();
  // Env bindings are worker-global: the same kind+name may be declared by
  // several actors (e.g. a queue producer and its consumer sharing JOBS) —
  // the compiler emits it once. Same name for a DIFFERENT kind collides in
  // env and stays an error; redeclaring within one actor is an error too.
  const bindingKinds = new Map<string, string>();

  for (const actor of program.actors) {
    const ownBindings = new Set<string>();
    for (const b of actor.bindings) {
      const upper = b.name.toUpperCase();
      const priorKind = bindingKinds.get(upper);
      if (ownBindings.has(upper) || (priorKind !== undefined && priorKind !== b.kind)) {
        diags.push({ severity: "error", message: priorKind !== undefined && priorKind !== b.kind ? `binding name '${b.name}' already used for kind '${priorKind}'` : `duplicate binding name '${b.name}'`, actor: actor.name, line: actor.span.line, col: actor.span.col });
      }
      ownBindings.add(upper);
      bindingKinds.set(upper, b.kind);
    }
    if (actorNames.has(actor.name)) {
      diags.push(err(actor, `duplicate actor '${actor.name}'`));
    }
    if (actor.name === "__proto__") {
      diags.push(err(actor, `actor name '__proto__' is reserved`));
    } else if (JS_RESERVED_WORDS.has(actor.name)) {
      diags.push(err(actor, `actor name '${actor.name}' is a JavaScript reserved word`));
    }
    actorNames.add(actor.name);
    analyzeActor(actor, diags);
    // Cost-certificate conditions (bounds the compiler can/cannot prove —
    // see src/cert.ts). Warnings, not errors: the program is still valid.
    const allActions = actor.handlers.flatMap((h) => h.actions);
    if (allActions.some((a) => a.kind === "slice")) {
      diags.push(warn(actor, `certificate: slice alarm bound is conditional on every chunk invocation completing without throwing (a throwing hook can pin the slice index)`));
    }
    if (allActions.some((a) => a.kind === "parseDue") && actor.budget.neuronsPerDay === undefined) {
      diags.push(warn(actor, `certificate: parse-due without a neurons budget — charged neurons are unbounded (add 'neurons N')`));
    }
    if (actor.handlers.length > 0 && actor.budget.requestsPerDay === undefined && actor.budget.writesPerDay === undefined) {
      diags.push(warn(actor, `certificate: no finite requests/writes budget — no finite invocation bound can be certified`));
    }
    if (actor.expectations.some((e) => e.kind === "interval" && e.phi)) {
      diags.push(warn(actor, `certificate: phi-accrual alarm bound uses the per-base rule only (looser than fixed-interval two-gap bound)`));
    }
  }
  return diags;
}

function err(actor: ActorDecl, message: string): Diagnostic {
  return { severity: "error", message, actor: actor.name, line: actor.span.line, col: actor.span.col };
}
function warn(actor: ActorDecl, message: string): Diagnostic {
  return { severity: "warning", message, actor: actor.name, line: actor.span.line, col: actor.span.col };
}

function analyzeActor(actor: ActorDecl, diags: Diagnostic[]): void {
  const stateByName = new Map(actor.states.map((s) => [s.name, s]));

  // Duplicate states.
  const seen = new Set<string>();
  for (const s of actor.states) {
    if (s.name === "__proto__") diags.push(err(actor, `state field name '__proto__' is reserved`));
    if (seen.has(s.name)) diags.push(err(actor, `duplicate state field '${s.name}'`));
    seen.add(s.name);
    if (s.initial !== undefined) {
      const t = typeof s.initial;
      const ok =
        (s.type === "Time" || s.type === "Number") ? t === "number"
        : s.type === "String" ? t === "string"
        : t === "boolean";
      if (!ok) diags.push(err(actor, `state '${s.name}' initial value does not match type ${s.type}`));
    }
  }

  // Derived values: name collisions, refs, cycles.
  const derivedByName = new Map(actor.derived.map((d) => [d.name, d]));
  for (const d of actor.derived) {
    if (d.name === "__proto__") diags.push(err(actor, `derived value name '__proto__' is reserved`));
    if (seen.has(d.name)) diags.push(err(actor, `duplicate derived/state name '${d.name}'`));
    seen.add(d.name);
    walkExpr(d.expr, (e) => {
      if (e.kind === "bin" && e.op === "/" && e.right.kind === "number" && e.right.value === 0) {
        diags.push(warn(actor, `derived '${d.name}': division by literal zero produces Infinity/NaN in JS semantics`));
      }
      if (e.kind === "string" || e.kind === "bool" || e.kind === "cmp" || e.kind === "logic" || e.kind === "not")
        diags.push(err(actor, `derived '${d.name}': only numbers, fields, now(), and + - * / are allowed`));
      if (e.kind === "ref") {
        const st = stateByName.get(e.name);
        if (!st && !derivedByName.has(e.name)) diags.push(err(actor, `derived '${d.name}': unknown ref '${e.name}'`));
        else if (st && st.type !== "Number" && st.type !== "Time")
          diags.push(err(actor, `derived '${d.name}': ref '${e.name}' must be Number/Time, got ${st.type}`));
      }
    });
  }
  // Cycle detection over derived->derived references.
  const edges = new Map<string, string[]>();
  for (const d of actor.derived) {
    const refs: string[] = [];
    walkExpr(d.expr, (e) => {
      if (e.kind === "ref" && derivedByName.has(e.name)) refs.push(e.name);
    });
    edges.set(d.name, refs);
  }
  const state = new Map<string, number>(); // 1=in stack, 2=done
  const visit = (n: string): void => {
    if (state.get(n) === 1) {
      diags.push(err(actor, `derived value cycle involving '${n}'`));
      return;
    }
    if (state.get(n) === 2) return;
    state.set(n, 1);
    for (const m of edges.get(n) ?? []) visit(m);
    state.set(n, 2);
  };
  for (const n of edges.keys()) visit(n);

  // Handler trigger map + emit graph validation. `emit <trigger>` runs the
  // target trigger's handlers inline within the same event, so the target
  // must exist in this actor and the emit graph must be acyclic. Programs
  // without any emit action skip the graph entirely (hot path for the
  // common case: no maps, no cycle walk).
  const hasEmit = actor.handlers.some((h) => h.actions.some((a) => a.kind === "emit"));
  const actionsByTrigger = new Map<string, Action[]>();
  if (hasEmit) {
    for (const h of actor.handlers) {
      const list = actionsByTrigger.get(h.trigger);
      if (list) list.push(...h.actions);
      else actionsByTrigger.set(h.trigger, [...h.actions]);
    }
    for (const h of actor.handlers) {
      for (const a of h.actions) {
        if (a.kind === "emit" && !actionsByTrigger.has(a.trigger)) {
          diags.push(err(actor, `on ${h.trigger}: emit '${a.trigger}' has no matching 'on ${a.trigger}' handler in this actor`));
        }
      }
    }
    const color = new Map<string, number>(); // 1 = in stack, 2 = done
    const stack: string[] = [];
    const visit = (t: string): void => {
      const c = color.get(t);
      if (c === 1) {
        const cycle = [...stack.slice(stack.indexOf(t)), t].join(" -> ");
        diags.push(err(actor, `emit cycle: ${cycle} (emitted events run inline and must be acyclic)`));
        return;
      }
      if (c === 2) return;
      color.set(t, 1);
      stack.push(t);
      for (const a of actionsByTrigger.get(t) ?? []) {
        if (a.kind === "emit") visit(a.trigger);
      }
      stack.pop();
      color.set(t, 2);
    };
    for (const t of actionsByTrigger.keys()) visit(t);
  }
  // Actions reachable from a trigger through emit edges (membership census
  // for the aggregate warning below; cyclic input stays total via `seen`).
  const reachableActions = (trigger: string): Action[] => {
    const out: Action[] = [];
    const seenTriggers = new Set<string>();
    const queue = [trigger];
    while (queue.length) {
      const t = queue.pop() as string;
      if (seenTriggers.has(t)) continue;
      seenTriggers.add(t);
      for (const a of actionsByTrigger.get(t) ?? []) {
        out.push(a);
        if (a.kind === "emit") queue.push(a.trigger);
      }
    }
    return out;
  };

  // Aggregates: field exists and is numeric; name must not collide with
  // state/derived/other aggregates; warn when the field is never written
  // (aggregate would be a constant — legal via initial push, still flagged).
  {
    const writtenFields = new Set<string>();
    let hasRunHook = false;
    if (hasEmit) {
      for (const h of actor.handlers) {
        for (const a of reachableActions(h.trigger)) {
          if (a.kind === "set" || a.kind === "setNow" || a.kind === "mark") writtenFields.add(a.field);
          else if (a.kind === "run") hasRunHook = true;
        }
      }
    } else {
      for (const h of actor.handlers) {
        for (const a of h.actions) {
          if (a.kind === "set" || a.kind === "setNow" || a.kind === "mark") writtenFields.add(a.field);
          else if (a.kind === "run") hasRunHook = true;
        }
      }
    }
    for (const agg of actor.aggregates) {
      if (agg.name === "__proto__") diags.push(err(actor, `aggregate name '__proto__' is reserved`));
      if (seen.has(agg.name)) diags.push(err(actor, `duplicate aggregate/state/derived name '${agg.name}'`));
      seen.add(agg.name);
      const st = stateByName.get(agg.field);
      if (!st) diags.push(err(actor, `aggregate '${agg.name}': unknown state field '${agg.field}'`));
      else if (st.type !== "Number" && st.type !== "Time")
        diags.push(err(actor, `aggregate '${agg.name}': field '${agg.field}' must be Number/Time, got ${st.type}`));
      else if (!writtenFields.has(agg.field) && !hasRunHook)
        diags.push(warn(actor, `aggregate '${agg.name}': field '${agg.field}' is never written by any handler (aggregate stays at initial values)`));
    }
  }

  if (actor.areaQuorum !== undefined && !actor.expectations.some((e) => e.kind === "interval")) {
    diags.push(warn(actor, `area quorum declared but no silence (interval) expectation feeds it; no AreaWatch will be generated`));
  }

  // CPU budget vs the free-tier wall.
  if (actor.budget.cpuMs !== undefined && actor.budget.cpuMs > 10) {
    diags.push(warn(actor, `cpu budget ${actor.budget.cpuMs}ms exceeds the Workers free-tier limit of 10ms per invocation`));
  }

  // Handlers reference real fields with matching types.
  const exprCategory = (e: Expr): string | null => {
    switch (e.kind) {
      case "now":
        return "Time";
      case "number":
        return "Number";
      case "string":
        return "String";
      case "bool":
        return "Bool";
      case "ref": {
        const st = stateByName.get(e.name);
        if (st) return st.type;
        if (derivedByName.has(e.name)) return "Number";
        diags.push(err(actor, `unknown ref '${e.name}'`));
        return null;
      }
      case "bin": {
        const lc = exprCategory(e.left);
        const rc = exprCategory(e.right);
        if (e.op === "/" && e.right.kind === "number" && e.right.value === 0) {
          diags.push(warn(actor, `division by literal zero produces Infinity/NaN in JS semantics`));
        }
        const numeric = (c: string | null) => c === "Number" || c === "Time";
        if ((lc && !numeric(lc)) || (rc && !numeric(rc))) {
          diags.push(err(actor, `binary operands must be Number/Time, got ${lc ?? "?"} and ${rc ?? "?"}`));
        }
        return "Number";
      }
      case "cmp": {
        const lc = exprCategory(e.left);
        const rc = exprCategory(e.right);
        const numeric = (c: string | null) => c === "Number" || c === "Time";
        if (e.op === "==" || e.op === "!=") {
          // Equality also works on String and Bool (JS-like `===`/`!==`):
          // both operands must be the same category (or numeric pair).
          const ok =
            (numeric(lc) && numeric(rc)) ||
            (lc !== null && lc === rc && (lc === "String" || lc === "Bool"));
          if (!ok) {
            diags.push(
              err(actor, `comparison '${e.op}' operands must be both Number/Time, both String, or both Bool, got ${lc ?? "?"} and ${rc ?? "?"}`),
            );
          }
        } else if ((lc && !numeric(lc)) || (rc && !numeric(rc))) {
          diags.push(err(actor, `comparison '${e.op}' operands must be Number/Time, got ${lc ?? "?"} and ${rc ?? "?"}`));
        }
        return "Bool";
      }
      case "logic": {
        const lc = exprCategory(e.left);
        const rc = exprCategory(e.right);
        if ((lc && lc !== "Bool") || (rc && rc !== "Bool")) {
          diags.push(err(actor, `logical '${e.op}' operands must be Bool, got ${lc ?? "?"} and ${rc ?? "?"}`));
        }
        return "Bool";
      }
      case "not": {
        const c = exprCategory(e.expr);
        if (c && c !== "Bool") diags.push(err(actor, `'!' operand must be Bool, got ${c}`));
        return "Bool";
      }
    }
  };
  const typeCompatible = (cat: string, fieldType: string): boolean =>
    cat === fieldType ||
    ((cat === "Number" || cat === "Time") && (fieldType === "Number" || fieldType === "Time"));
  for (const h of actor.handlers) {
    if (h.trigger === "queue") {
      if (!h.arg) {
        diags.push(err(actor, `on queue requires a binding name, e.g. on queue(JOBS)`));
      } else if (!actor.bindings.some((b) => b.kind === "queue" && b.name.toUpperCase() === (h.arg as string).toUpperCase())) {
        diags.push(err(actor, `on queue(${h.arg}): no matching 'uses queue ${h.arg}' declaration in this actor`));
      }
    }
    const viaSlices = h.actions.filter((a) => a.kind === "slice" && a.via === "workflow");
    if (viaSlices.length > 0 && h.actions.length > 1) {
      diags.push(err(actor, `on ${h.trigger}: 'slice ... via workflow' must be the only action in its handler in v1 (the adapter delegates the whole event)`));
    }
    for (const a of h.actions) {
      if (a.kind === "set" || a.kind === "setNow" || a.kind === "mark") {
        const decl = stateByName.get(a.field);
        if (!decl) {
          diags.push(err(actor, `on ${h.trigger}: unknown state field '${a.field}'`));
        } else if (a.kind === "setNow" && decl.type !== "Time" && decl.type !== "Number") {
          diags.push(err(actor, `on ${h.trigger}: state.${a.field} = now() requires Time, got ${decl.type}`));
        } else if (a.kind === "mark" && decl.type !== "Bool") {
          diags.push(err(actor, `on ${h.trigger}: mark ${a.field} requires Bool, got ${decl.type}`));
        } else if (a.kind === "set") {
          const cat = exprCategory(a.expr);
          if (cat && !typeCompatible(cat, decl.type))
            diags.push(err(actor, `on ${h.trigger}: cannot assign ${cat} to state.${a.field} (${decl.type})`));
        }
      }
      if (a.kind === "parseDue") {
        const amount = stateByName.get("amount");
        const due = stateByName.get("due");
        if (!amount || amount.type !== "Number")
          diags.push(err(actor, `parse-due needs a state field 'amount: Number'`));
        if (!due || due.type !== "Time")
          diags.push(err(actor, `parse-due needs a state field 'due: Time'`));
      }
    }
  }

  // Expectations reference real events/fields. Runtime expectation names
  // (interval: event; deadline: conditionField) are persisted under
  // `exp:<name>`, so duplicates within an actor would collide.
  const expectationKinds = new Map<string, string>();
  for (const e of actor.expectations) {
    const expName = e.kind === "interval" ? e.event : e.conditionField;
    const prevKind = expectationKinds.get(expName);
    if (prevKind !== undefined) {
      diags.push(err(actor, `duplicate expectation name '${expName}' collides with existing ${prevKind} expectation (persisted key exp:${expName})`));
    } else {
      expectationKinds.set(expName, e.kind);
    }
    if (e.kind === "interval") {
      if (e.everyMs <= 0) diags.push(err(actor, `expect ${e.event}: interval must be positive`));
      if (e.afterMs <= 0) diags.push(err(actor, `expect ${e.event}: timeout must be positive`));
      const fed = actor.handlers.some((h) => h.trigger === e.event);
      if (!fed)
        diags.push(err(actor, `expect ${e.event}: no 'on ${e.event}' handler feeds this expectation, so it can never be satisfied`));
      if (e.afterMs < e.everyMs)
        diags.push(warn(actor, `expect ${e.event}: timeout (${e.afterMs}ms) is shorter than the expected interval (${e.everyMs}ms); expect false alerts`));
      if (e.suspectAfterMs !== undefined && e.suspectAfterMs >= e.afterMs)
        diags.push(err(actor, `expect ${e.event}: suspect timeout must be shorter than the alert timeout`));
      if (e.phi) {
        if (e.phi.suspectPhi <= 0 || e.phi.alertPhi <= e.phi.suspectPhi)
          diags.push(err(actor, `expect ${e.event}: phi thresholds must satisfy 0 < suspect < alert`));
        if (e.phi.suspectPhi < 0.5 || e.phi.alertPhi < 1)
          diags.push(warn(actor, `expect ${e.event}: very low phi thresholds will false-alert frequently`));
      }
    } else {
      const cond = stateByName.get(e.conditionField);
      if (!cond) diags.push(err(actor, `expect ${e.conditionField}: unknown state field (condition must be a Bool field)`));
      else if (cond.type !== "Bool") diags.push(err(actor, `expect ${e.conditionField}: condition field must be Bool, got ${cond.type}`));
      const by = stateByName.get(e.byField);
      if (!by) diags.push(err(actor, `expect ${e.conditionField} by ${e.byField}: unknown state field (deadline must be a Time field)`));
      else if (by.type !== "Time") diags.push(err(actor, `expect ... by ${e.byField}: deadline field must be Time, got ${by.type}`));
      for (const r of e.reminders) {
        if (r.baseField !== e.byField)
          diags.push(err(actor, `remind offset base '${r.baseField}' does not match the deadline field '${e.byField}'`));
      }
    }
  }
}

export function hasErrors(diags: Diagnostic[]): boolean {
  return diags.some((d) => d.severity === "error");
}

const severityRank = (d: Diagnostic) => (d.severity === "error" ? 0 : 1);

/**
 * Format diagnostics in source order (line, then column, errors before
 * warnings at the same spot). The analyzer emits per-actor, so without the
 * sort a two-actor file interleaves later-line warnings above earlier ones.
 */
export function formatDiagnostics(diags: Diagnostic[]): string {
  return diags
    .map((d, i) => ({ d, i }))
    .sort((a, b) => {
      const la = a.d.line ?? Number.MAX_SAFE_INTEGER;
      const lb = b.d.line ?? Number.MAX_SAFE_INTEGER;
      if (la !== lb) return la - lb;
      const ca = a.d.col ?? 0;
      const cb = b.d.col ?? 0;
      if (ca !== cb) return ca - cb;
      const sa = severityRank(a.d);
      const sb = severityRank(b.d);
      if (sa !== sb) return sa - sb;
      return a.i - b.i;
    })
    .map(({ d }) => `${d.severity.toUpperCase()}${d.actor ? ` [${d.actor}]` : ""}${d.line ? ` line ${d.line}, col ${d.col}` : ""}: ${d.message}`)
    .join("\n");
}
