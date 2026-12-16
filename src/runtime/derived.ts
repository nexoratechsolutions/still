/**
 * Derived-value evaluation (extracted from engine.ts, Phase 4 E6).
 *
 * Programs without `derived` declarations (and without setExpr actions)
 * should not bundle this module: the generated adapter subclass returns
 * createDerivedImpl() only when needed (same injection pattern as phi /
 * slice). Engine delegates getDerived/evalExpr/evalBool/invalidation
 * through this impl with primitive args (no per-call context objects);
 * semantics (memoization, cycle detection, stats) unchanged from the
 * in-engine version.
 *
 * Hot-path note: evaluation is a direct recursive walk (no per-node Map
 * memo or [node, visited] tuple stack). Parser-produced expressions are
 * bounded (500 nodes / 200 nesting), and a depth guard keeps handcrafted
 * configs from overflowing the stack.
 */
import type { RuntimeExpr } from "./engine.js";

export type DerivedStats = { computations: number; cacheHits: number };

export interface DerivedImpl {
  getDerived(
    name: string,
    byName: Map<string, RuntimeExpr>,
    cache: Map<string, number>,
    stats: DerivedStats,
    getField: (name: string) => unknown,
    now: () => number,
  ): number;
  evalExpr(
    expr: RuntimeExpr,
    byName: Map<string, RuntimeExpr>,
    cache: Map<string, number>,
    stats: DerivedStats,
    getField: (name: string) => unknown,
    now: () => number,
  ): number;
  /** Evaluate a boolean expression (`cmp` root) for setExpr on Bool fields. */
  evalBool(
    expr: RuntimeExpr,
    byName: Map<string, RuntimeExpr>,
    cache: Map<string, number>,
    stats: DerivedStats,
    getField: (name: string) => unknown,
    now: () => number,
  ): boolean;
  invalidate(cache: Map<string, number>, dependents: Map<string, Set<string>>, field: string): void;
}

const MAX_EVAL_DEPTH = 1000;
const EMPTY_VISITING: Set<string> = new Set();

function evalDerived(
  name: string,
  byName: Map<string, RuntimeExpr>,
  cache: Map<string, number>,
  stats: DerivedStats,
  getField: (name: string) => unknown,
  now: () => number,
  visiting: Set<string>,
): number {
  const cached = cache.get(name);
  if (cached !== undefined) {
    stats.cacheHits++;
    return cached;
  }
  const expr = byName.get(name);
  if (!expr) throw new Error(`unknown derived value '${name}'`);
  if (visiting.has(name)) throw new Error(`derived value cycle involving '${name}'`);
  visiting.add(name);
  const v = evalNum(expr, byName, cache, stats, getField, now, visiting, 0);
  visiting.delete(name);
  cache.set(name, v);
  stats.computations++;
  return v;
}

function evalNum(
  node: RuntimeExpr,
  byName: Map<string, RuntimeExpr>,
  cache: Map<string, number>,
  stats: DerivedStats,
  getField: (name: string) => unknown,
  now: () => number,
  visiting: Set<string>,
  depth: number,
): number {
  if (depth > MAX_EVAL_DEPTH) throw new Error("expression too deep to evaluate");
  switch (node.kind) {
    case "number":
      return node.value;
    case "string":
    case "bool":
      // Checker rejects non-numeric operands; kept total for handcrafted configs.
      return 0;
    case "now":
      return now();
    case "ref":
      return byName.has(node.name)
        ? evalDerived(node.name, byName, cache, stats, getField, now, visiting)
        : Number(getField(node.name) ?? 0);
    case "bin": {
      const l = evalNum(node.left, byName, cache, stats, getField, now, visiting, depth + 1);
      const r = evalNum(node.right, byName, cache, stats, getField, now, visiting, depth + 1);
      return node.op === "+" ? l + r : node.op === "-" ? l - r : node.op === "*" ? l * r : l / r;
    }
    case "cmp":
    case "logic":
    case "not":
      return evalBoolNode(node, byName, cache, stats, getField, now, visiting, depth + 1) ? 1 : 0;
  }
}

/** Evaluate a leaf/expression as its raw JS value (used by `==`/`!=` on String/Bool fields). */
function evalValue(
  node: RuntimeExpr,
  byName: Map<string, RuntimeExpr>,
  cache: Map<string, number>,
  stats: DerivedStats,
  getField: (name: string) => unknown,
  now: () => number,
  visiting: Set<string>,
  depth: number,
): unknown {
  if (depth > MAX_EVAL_DEPTH) throw new Error("expression too deep to evaluate");
  switch (node.kind) {
    case "string":
      return node.value;
    case "bool":
      return node.value;
    case "number":
      return node.value;
    case "now":
      return now();
    case "ref":
      return byName.has(node.name)
        ? evalDerived(node.name, byName, cache, stats, getField, now, visiting)
        : getField(node.name);
    default:
      return evalNum(node, byName, cache, stats, getField, now, visiting, depth + 1);
  }
}

function evalBoolNode(
  node: RuntimeExpr,
  byName: Map<string, RuntimeExpr>,
  cache: Map<string, number>,
  stats: DerivedStats,
  getField: (name: string) => unknown,
  now: () => number,
  visiting: Set<string>,
  depth: number,
): boolean {
  if (depth > MAX_EVAL_DEPTH) throw new Error("expression too deep to evaluate");
  switch (node.kind) {
    case "logic": {
      // Short-circuit like JS: the right operand is only evaluated when needed.
      if (node.op === "&&") {
        return evalBoolNode(node.left, byName, cache, stats, getField, now, visiting, depth + 1)
          ? evalBoolNode(node.right, byName, cache, stats, getField, now, visiting, depth + 1)
          : false;
      }
      return evalBoolNode(node.left, byName, cache, stats, getField, now, visiting, depth + 1)
        ? true
        : evalBoolNode(node.right, byName, cache, stats, getField, now, visiting, depth + 1);
    }
    case "not":
      return !evalBoolNode(node.expr, byName, cache, stats, getField, now, visiting, depth + 1);
    case "cmp": {
      if (node.op === "==" || node.op === "!=") {
        const l = evalValue(node.left, byName, cache, stats, getField, now, visiting, depth + 1);
        const r = evalValue(node.right, byName, cache, stats, getField, now, visiting, depth + 1);
        return node.op === "==" ? l === r : l !== r;
      }
      const l = evalNum(node.left, byName, cache, stats, getField, now, visiting, depth + 1);
      const r = evalNum(node.right, byName, cache, stats, getField, now, visiting, depth + 1);
      switch (node.op) {
        case "<":
          return l < r;
        case "<=":
          return l <= r;
        case ">":
          return l > r;
        case ">=":
          return l >= r;
      }
      return false;
    }
    default:
      if (node.kind === "bool") return node.value;
      if (node.kind === "number") return node.value !== 0;
      if (node.kind === "string") return node.value.length > 0;
      return evalNum(node, byName, cache, stats, getField, now, visiting, depth) !== 0;
  }
}

export function createDerivedImpl(): DerivedImpl {
  return {
    getDerived(name, byName, cache, stats, getField, now) {
      // Cache hits return before allocating the cycle-detection set.
      const cached = cache.get(name);
      if (cached !== undefined) {
        stats.cacheHits++;
        return cached;
      }
      return evalDerived(name, byName, cache, stats, getField, now, byName.size ? new Set() : EMPTY_VISITING);
    },
    evalExpr(expr, byName, cache, stats, getField, now) {
      return evalNum(expr, byName, cache, stats, getField, now, byName.size ? new Set() : EMPTY_VISITING, 0);
    },
    evalBool(expr, byName, cache, stats, getField, now) {
      return evalBoolNode(expr, byName, cache, stats, getField, now, byName.size ? new Set() : EMPTY_VISITING, 0);
    },
    invalidate(cache, dependents, field) {
      const affected = dependents.get(field);
      if (affected) for (const name of affected) cache.delete(name);
    },
  };
}
