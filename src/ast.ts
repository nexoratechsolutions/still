/** AST for the Still declaration file. See SPEC.md for the grammar. */

export interface Span {
  line: number;
  col: number;
  offset: number;
}

export interface Budget {
  cpuMs?: number;
  writesPerDay?: number;
  requestsPerDay?: number;
  neuronsPerDay?: number;
}

export type StateType = "Time" | "Number" | "String" | "Bool";

export interface StateDecl {
  kind: "state";
  name: string;
  type: StateType;
  /** Literal default, or undefined for the type's zero value. */
  initial?: number | string | boolean;
  span: Span;
}

export type CmpOp = "<" | "<=" | ">" | ">=" | "==" | "!=";

export type Expr =
  | { kind: "now" }
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  | { kind: "bool"; value: boolean }
  | { kind: "ref"; name: string }
  | { kind: "bin"; op: "+" | "-" | "*" | "/"; left: Expr; right: Expr }
  | { kind: "cmp"; op: CmpOp; left: Expr; right: Expr }
  | { kind: "logic"; op: "&&" | "||"; left: Expr; right: Expr }
  | { kind: "not"; expr: Expr };

export interface DerivedDecl {
  kind: "derived";
  name: string;
  expr: Expr;
  span: Span;
}

export type Action =
  | { kind: "set"; field: string; expr: Expr }
  | { kind: "setNow"; field: string }
  | { kind: "mark"; field: string }
  | { kind: "parseDue" }
  | { kind: "alert"; message?: string }
  | { kind: "log"; message: string }
  | { kind: "run"; name: string }
  | { kind: "slice"; chunkSize: number; name: string; via?: "workflow" }
  | { kind: "emit"; trigger: string };

export interface OnDecl {
  kind: "on";
  trigger: string;
  /** Optional argument name, e.g. `on email(e)`. */
  arg?: string;
  actions: Action[];
  span: Span;
}

export interface IntervalExpect {
  kind: "interval";
  /** Event whose absence is being watched, e.g. `expect ping every 1m ...` */
  event: string;
  everyMs: number;
  /** Hard alert timeout. In phi mode this is the synthesized hard cap (everyMs*10). */
  afterMs: number;
  /** Optional two-stage suspect fires at this elapsed silence before alerting. */
  suspectAfterMs?: number;
  /** Optional phi-accrual thresholds (suspect < alert). */
  phi?: { suspectPhi: number; alertPhi: number };
  escalateTo: string[];
  span: Span;
}

export interface RemindOffset {
  /** Field the offset is relative to (the deadline field), e.g. `due-3d`. */
  baseField: string;
  offsetMs: number;
}

export interface DeadlineExpect {
  kind: "deadline";
  /** Boolean field that must become true (proof of completion). */
  conditionField: string;
  /** Time field holding the deadline. */
  byField: string;
  reminders: RemindOffset[];
  /** Free-form proof description, e.g. "receipt matches amount". */
  proof?: string;
  span: Span;
}

export type ExpectDecl = IntervalExpect | DeadlineExpect;

export type BindingKind = "kv" | "r2" | "d1" | "queue" | "analytics" | "vectorize" | "hyperdrive" | "workflow" | "service";

export interface BindingDecl {
  kind: BindingKind;
  /** Environment binding name, e.g. CACHE, FILES, DB, JOBS, METRICS. */
  name: string;
  /** Queue only: dead-letter queue name for failed deliveries. */
  dlq?: string;
  /** Vectorize only: bind the account index remotely in local dev (`remote: true`). */
  remote?: boolean;
}

export type AggOp = "mean" | "sum" | "count" | "max" | "min";

export interface AggregateDecl {
  kind: "aggregate";
  name: string;
  op: AggOp;
  /** Numeric state field aggregated over all instances of this actor. */
  field: string;
  /** Optional push coalescing window: at most one push per member per window. */
  everyMs?: number;
  /** Optional: companion drops members silent past this (subtracts contribution). */
  idleMs?: number;
  span: Span;
}

export interface ActorDecl {
  kind: "actor";
  name: string;
  /** Opt-in area quorum: >= this many instances silent at once = area outage. */
  areaQuorum?: number;
  bindings: BindingDecl[];
  budget: Budget;
  states: StateDecl[];
  derived: DerivedDecl[];
  handlers: OnDecl[];
  expectations: ExpectDecl[];
  aggregates: AggregateDecl[];
  span: Span;
}

export interface Program {
  kind: "program";
  actors: ActorDecl[];
  span: Span;
}

/** Serializable runtime config types live with the runtime (self-containment). */
export type { ActorConfig, ActorBudget, RuntimeAction, RuntimeAggregate, RuntimeExpectation, RuntimeExpr } from "./runtime/engine.js";
