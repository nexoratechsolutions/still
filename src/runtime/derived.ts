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

function exprUsesNow(
  node: RuntimeExpr,
  byName: Map<string, RuntimeExpr>,
  memo: Map<string, boolean>,
  visiting: Set<string>,
): boolean {
  switch (node.kind) {
    case "now":
      return true;
    case "ref":
      return byName.has(node.name) ? derivedUsesNow(node.name, byName, memo, visiting) : false;
    case "bin":
    case "cmp":
    case "logic":
      return (
        exprUsesNow(node.left, byName, memo, visiting) ||
        exprUsesNow(node.right, byName, memo, visiting)
      );
    case "not":
      return exprUsesNow(node.expr, byName, memo, visiting);
    default:
      return false;
  }
}

// Time-dependency analysis is cached per derived-expression map (one per
// Engine instance): the graph is immutable after construction, so repeated
// reads only pay one Map lookup instead of re-walking expressions.
const TIME_DEP_MEMO = new WeakMap<Map<string, RuntimeExpr>, Map<string, boolean>>();
function timeMemoFor(byName: Map<string, RuntimeExpr>): Map<string, boolean> {
  let memo = TIME_DEP_MEMO.get(byName);
  if (memo === undefined) {
    memo = new Map<string, boolean>();
    TIME_DEP_MEMO.set(byName, memo);
  }
  return memo;
}
function usesNowCached(name: string, byName: Map<string, RuntimeExpr>, memo: Map<string, boolean>): boolean {
  const known = memo.get(name);
  return known !== undefined ? known : derivedUsesNow(name, byName, memo, new Set<string>());
}

function derivedUsesNow(
  name: string,
  byName: Map<string, RuntimeExpr>,
  memo: Map<string, boolean>,
  visiting: Set<string>,
): boolean {
  const known = memo.get(name);
  if (known !== undefined) return known;
  // Handcrafted/cyclic maps: treat a back-edge as not time-dependent here;
  // evaluation itself still raises the cycle error.
  if (visiting.has(name)) return false;
  const expr = byName.get(name);
  if (!expr) return false;
  visiting.add(name);
  const result = exprUsesNow(expr, byName, memo, visiting);
  visiting.delete(name);
  memo.set(name, result);
  return result;
}

function evalDerived(
  name: string,
  byName: Map<string, RuntimeExpr>,
  cache: Map<string, number>,
  stats: DerivedStats,
  getField: (name: string) => unknown,
  now: () => number,
  visiting: Set<string>,
  timeMemo: Map<string, boolean>,
): number {
  const timeDependent = usesNowCached(name, byName, timeMemo);
  if (!timeDependent) {
    const cached = cache.get(name);
    if (cached !== undefined) {
      stats.cacheHits++;
      return cached;
    }
  }
  const expr = byName.get(name);
  if (!expr) throw new Error(`unknown derived value '${name}'`);
  if (visiting.has(name)) throw new Error(`derived value cycle involving '${name}'`);
  visiting.add(name);
  const v = evalNum(expr, byName, cache, stats, getField, now, visiting, 0, timeMemo);
  visiting.delete(name);
  if (!timeDependent) cache.set(name, v);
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
  timeMemo: Map<string, boolean>,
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
        ? evalDerived(node.name, byName, cache, stats, getField, now, visiting, timeMemo)
        : Number(getField(node.name) ?? 0);
    case "bin": {
      const l = evalNum(node.left, byName, cache, stats, getField, now, visiting, depth + 1, timeMemo);
      const r = evalNum(node.right, byName, cache, stats, getField, now, visiting, depth + 1, timeMemo);
      return node.op === "+" ? l + r : node.op === "-" ? l - r : node.op === "*" ? l * r : l / r;
    }
    case "cmp":
    case "logic":
    case "not":
      return evalBoolNode(node, byName, cache, stats, getField, now, visiting, depth + 1, timeMemo) ? 1 : 0;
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
  timeMemo: Map<string, boolean>,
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
        ? evalDerived(node.name, byName, cache, stats, getField, now, visiting, timeMemo)
        : getField(node.name);
    default:
      return evalNum(node, byName, cache, stats, getField, now, visiting, depth + 1, timeMemo);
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
  timeMemo: Map<string, boolean>,
): boolean {
  if (depth > MAX_EVAL_DEPTH) throw new Error("expression too deep to evaluate");
  switch (node.kind) {
    case "logic": {
      // Short-circuit like JS: the right operand is only evaluated when needed.
      if (node.op === "&&") {
        return evalBoolNode(node.left, byName, cache, stats, getField, now, visiting, depth + 1, timeMemo)
          ? evalBoolNode(node.right, byName, cache, stats, getField, now, visiting, depth + 1, timeMemo)
          : false;
      }
      return evalBoolNode(node.left, byName, cache, stats, getField, now, visiting, depth + 1, timeMemo)
        ? true
        : evalBoolNode(node.right, byName, cache, stats, getField, now, visiting, depth + 1, timeMemo);
    }
    case "not":
      return !evalBoolNode(node.expr, byName, cache, stats, getField, now, visiting, depth + 1, timeMemo);
    case "cmp": {
      if (node.op === "==" || node.op === "!=") {
        const l = evalValue(node.left, byName, cache, stats, getField, now, visiting, depth + 1, timeMemo);
        const r = evalValue(node.right, byName, cache, stats, getField, now, visiting, depth + 1, timeMemo);
        return node.op === "==" ? l === r : l !== r;
      }
      const l = evalNum(node.left, byName, cache, stats, getField, now, visiting, depth + 1, timeMemo);
      const r = evalNum(node.right, byName, cache, stats, getField, now, visiting, depth + 1, timeMemo);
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
      return evalNum(node, byName, cache, stats, getField, now, visiting, depth, timeMemo) !== 0;
  }
}

export function createDerivedImpl(): DerivedImpl {
  return {
    getDerived(name, byName, cache, stats, getField, now) {
      const timeMemo = timeMemoFor(byName);
      const timeDependent = usesNowCached(name, byName, timeMemo);
      if (!timeDependent) {
        // Cache hits return before allocating the cycle-detection set.
        const cached = cache.get(name);
        if (cached !== undefined) {
          stats.cacheHits++;
          return cached;
        }
      }
      return evalDerived(
        name,
        byName,
        cache,
        stats,
        getField,
        now,
        byName.size ? new Set() : EMPTY_VISITING,
        timeMemo,
      );
    },
    evalExpr(expr, byName, cache, stats, getField, now) {
      return evalNum(expr, byName, cache, stats, getField, now, byName.size ? new Set() : EMPTY_VISITING, 0, timeMemoFor(byName));
    },
    evalBool(expr, byName, cache, stats, getField, now) {
      return evalBoolNode(expr, byName, cache, stats, getField, now, byName.size ? new Set() : EMPTY_VISITING, 0, timeMemoFor(byName));
    },
    invalidate(cache, dependents, field) {
      const affected = dependents.get(field);
      if (affected) for (const name of affected) cache.delete(name);
    },
  };
}
