/** Recursive-descent parser for Still. See SPEC.md for the grammar. */

import type {
  Action,
  ActorDecl,
  AggregateDecl,
  BindingDecl,
  BindingKind,
  Budget,
  DeadlineExpect,
  DerivedDecl,
  ExpectDecl,
  Expr,
  IntervalExpect,
  OnDecl,
  Program,
  RemindOffset,
  StateDecl,
  StateType,
} from "./ast.js";
import { tokenize, type Token } from "./lexer.js";

export class ParseError extends Error {
  readonly line: number;
  readonly col: number;
  constructor(message: string, tok: Token) {
    super(`${message} (line ${tok.span.line}, col ${tok.span.col})`);
    this.line = tok.span.line;
    this.col = tok.span.col;
  }
}

const MEMBER_KEYWORDS = new Set(["actor", "budget", "state", "derived", "on", "expect", "area", "uses", "aggregate"]);

export class Parser {
  private pos = 0;
  private depth = 0;
  private exprNodes = 0;
  constructor(private readonly tokens: Token[]) {
    if (tokens.length > 200_000) {
      const last = tokens[tokens.length - 1];
      throw new ParseError("program exceeds maximum size (200k tokens)", last);
    }
  }

  private peek(): Token {
    return this.tokens[this.pos];
  }
  private next(): Token {
    return this.tokens[this.pos++];
  }
  private atEof(): boolean {
    return this.peek().type === "eof";
  }
  private fail(message: string, tok: Token = this.peek()): never {
    throw new ParseError(message, tok);
  }
  private expectType(type: Token["type"], what: string): Token {
    const tok = this.next();
    if (tok.type !== type) this.fail(`expected ${what}, found '${tok.text || tok.type}'`, tok);
    return tok;
  }
  private expectKeyword(word: string): Token {
    const tok = this.next();
    if (tok.type !== "ident" || tok.text !== word)
      this.fail(`expected '${word}', found '${tok.text}'`, tok);
    return tok;
  }
  private acceptType(type: Token["type"]): boolean {
    if (this.peek().type === type) {
      this.next();
      return true;
    }
    return false;
  }
  private acceptKeyword(word: string): boolean {
    const tok = this.peek();
    if (tok.type === "ident" && tok.text === word) {
      this.next();
      return true;
    }
    return false;
  }
  private optionalSemicolon(): void {
    this.acceptType("semicolon");
  }

  parseProgram(): Program {
    const first = this.peek();
    const actors: ActorDecl[] = [];
    while (!this.atEof()) {
      actors.push(this.parseActor());
    }
    if (actors.length === 0) this.fail("expected at least one `actor` declaration", first);
    return { kind: "program", actors, span: first.span };
  }

  private parseActor(): ActorDecl {
    const kw = this.expectKeyword("actor");
    const nameTok = this.expectType("ident", "actor name");
    this.expectType("lbrace", "'{'");
    const actor: ActorDecl = {
      kind: "actor",
      name: nameTok.text,
      bindings: [],
      budget: {},
      states: [],
      derived: [],
      handlers: [],
      expectations: [],
      aggregates: [],
      span: kw.span,
    };
    while (this.peek().type !== "rbrace") {
      if (this.atEof()) this.fail(`unterminated actor '${actor.name}'`, this.peek());
      const tok = this.peek();
      if (tok.type !== "ident") this.fail("expected member declaration, found '" + tok.text + "'", tok);
      switch (tok.text) {
        case "budget":
          this.parseBudget(actor);
          break;
        case "state":
          actor.states.push(this.parseState());
          break;
        case "derived":
          actor.derived.push(this.parseDerived());
          break;
        case "on":
          actor.handlers.push(this.parseOn());
          break;
        case "expect":
          actor.expectations.push(this.parseExpect());
          break;
        case "uses": {
          this.next();
          const kinds: BindingKind[] = ["kv", "r2", "d1", "queue", "analytics", "vectorize", "hyperdrive", "workflow", "service"];
          do {
            const kindTok = this.expectType("ident", "binding kind (kv, r2, d1, queue, analytics, vectorize, hyperdrive, workflow, service)");
            if (!kinds.includes(kindTok.text as BindingKind))
              this.fail(`unknown binding kind '${kindTok.text}' (expected kv, r2, d1, queue, analytics, vectorize, hyperdrive, workflow, service)`, kindTok);
            const nameTok = this.expectType("ident", "binding name (SCREAMING_CASE)");
            let dlq: string | undefined;
            if (kindTok.text === "queue" && this.acceptKeyword("dlq")) {
              dlq = this.expectType("ident", "dead-letter queue name").text;
            }
            let remote = false;
            if (kindTok.text === "vectorize" && this.acceptKeyword("remote")) {
              remote = true;
            }
            actor.bindings.push({
              kind: kindTok.text as BindingKind,
              name: nameTok.text,
              ...(dlq !== undefined ? { dlq } : {}),
              ...(remote ? { remote: true } : {}),
            });
          } while (this.acceptType("comma"));
          this.optionalSemicolon();
          break;
        }
        case "area": {
          this.next();
          this.expectKeyword("quorum");
          const n = this.expectType("number", "quorum (instances)");
          if (n.value < 1) this.fail("area quorum must be at least 1", n);
          if (actor.areaQuorum !== undefined) this.fail("duplicate area declaration", n);
          actor.areaQuorum = n.value;
          this.optionalSemicolon();
          break;
        }
        case "aggregate": {
          actor.aggregates.push(this.parseAggregate());
          break;
        }
        default:
          this.fail(`unknown member '${tok.text}' (expected budget, state, on, or expect)`, tok);
      }
    }
    this.expectType("rbrace", "'}'");
    return actor;
  }

  private parseBudget(actor: ActorDecl): void {
    this.expectKeyword("budget");
    let itemCount = 0;
    const seen = new Set<string>();
    const setOnce = (key: keyof Budget, label: string, value: number, tok: Token) => {
      if (seen.has(key)) this.fail(`duplicate budget item '${label}'`, tok);
      seen.add(key);
      actor.budget[key] = value;
    };
    do {
      const tok = this.next();
      if (tok.type !== "ident") this.fail("expected budget item (cpu, writes, requests, neurons)", tok);
      if (tok.text === "cpu") {
        const n = this.expectType("number", "CPU milliseconds");
        this.expectKeyword("ms");
        if (n.value <= 0) this.fail("cpu budget must be positive", tok);
        setOnce("cpuMs", "cpu", n.value, tok);
      } else if (tok.text === "writes" || tok.text === "requests" || tok.text === "neurons") {
        const n = this.expectType("number", `${tok.text} per day`);
        // Every day-budget accepts the same two spellings: `requests 1500`
        // and `requests 1500/day`. The suffix is documentation, not syntax.
        if (this.acceptType("slash")) this.expectKeyword("day");
        if (n.value <= 0) this.fail(`${tok.text} budget must be positive`, tok);
        const key = tok.text === "writes" ? "writesPerDay" : tok.text === "requests" ? "requestsPerDay" : "neuronsPerDay";
        setOnce(key, tok.text, n.value, tok);
      } else {
        this.fail(`unknown budget item '${tok.text}' (expected cpu, writes, requests, neurons)`, tok);
      }
      itemCount++;
    } while (this.acceptType("comma"));
    if (itemCount === 0) this.fail("budget declaration needs at least one item");
    this.optionalSemicolon();
  }

  private parseState(): StateDecl {
    const kw = this.expectKeyword("state");
    const nameTok = this.expectType("ident", "state field name");
    this.expectType("colon", "':'");
    const typeTok = this.expectType("ident", "type (Time, Number, String, Bool)");
    const valid: StateType[] = ["Time", "Number", "String", "Bool"];
    if (!valid.includes(typeTok.text as StateType))
      this.fail(`unknown type '${typeTok.text}' (expected Time, Number, String, or Bool)`, typeTok);
    let initial: StateDecl["initial"];
    if (this.acceptType("equals")) {
      initial = this.parseLiteral();
    }
    this.optionalSemicolon();
    return { kind: "state", name: nameTok.text, type: typeTok.text as StateType, initial, span: kw.span };
  }

  private parseAggregate(): AggregateDecl {
    const kw = this.expectKeyword("aggregate");
    const nameTok = this.expectType("ident", "aggregate name");
    this.expectType("colon", "':'");
    const typeTok = this.expectType("ident", "aggregate type (Number)");
    if (typeTok.text !== "Number") this.fail(`aggregate type must be Number, found '${typeTok.text}'`, typeTok);
    this.expectType("equals", "'='");
    const opTok = this.expectType("ident", "aggregate op (mean, sum, count, max, min)");
    const ops = ["mean", "sum", "count", "max", "min"];
    if (!ops.includes(opTok.text)) this.fail(`unknown aggregate op '${opTok.text}' (expected mean, sum, count, max, min)`, opTok);
    this.expectType("lparen", "'('");
    this.expectKeyword("state");
    this.expectType("dot", "'.'");
    const fieldTok = this.expectType("ident", "state field name");
    this.expectType("rparen", "')'");
    this.expectKeyword("over");
    this.expectKeyword("area");
    let everyMs: number | undefined;
    let idleMs: number | undefined;
    if (this.acceptKeyword("every")) {
      everyMs = this.expectType("duration", "coalescing window duration (e.g. 5s)").value;
      if (everyMs <= 0) this.fail("aggregate every window must be positive", kw);
    }
    if (this.acceptKeyword("idle")) {
      idleMs = this.expectType("duration", "idle timeout duration (e.g. 10m)").value;
      if (idleMs <= 0) this.fail("aggregate idle timeout must be positive", kw);
    }
    this.optionalSemicolon();
    return {
      kind: "aggregate",
      name: nameTok.text,
      op: opTok.text as AggregateDecl["op"],
      field: fieldTok.text,
      ...(everyMs !== undefined ? { everyMs } : {}),
      ...(idleMs !== undefined ? { idleMs } : {}),
      span: kw.span,
    };
  }

  private parseLiteral(): number | string | boolean {
    const tok = this.next();
    if (tok.type === "minus") {
      const n = this.expectType("number", "number after '-'");
      return -n.value;
    }
    if (tok.type === "number") return tok.value;
    if (tok.type === "duration") return tok.value;
    if (tok.type === "string") return tok.text;
    if (tok.type === "ident" && tok.text === "true") return true;
    if (tok.type === "ident" && tok.text === "false") return false;
    this.fail("expected literal value", tok);
  }

  private countExprNode(): void {
    this.exprNodes++;
    if (this.exprNodes > 500) this.fail("expression too complex (max 500 nodes per expression)", this.peek());
  }

  private parseDerived(): DerivedDecl {
    const kw = this.expectKeyword("derived");
    const nameTok = this.expectType("ident", "derived value name");
    this.expectType("colon", "':'");
    const typeTok = this.expectType("ident", "type (Number)");
    if (typeTok.text !== "Number") this.fail(`derived values must be Number in Still v1, got '${typeTok.text}'`, typeTok);
    this.expectType("equals", "'='");
    this.exprNodes = 0;
    const expr = this.parseExpr();
    this.optionalSemicolon();
    return { kind: "derived", name: nameTok.text, expr, span: kw.span };
  }

  private parseExpr(): Expr {
    return this.parseOr();
  }

  /** Logical OR — lowest precedence (JS-like): `a || b && c` = `a || (b && c)`. */
  private parseOr(): Expr {
    let left = this.parseAnd();
    for (;;) {
      if (this.peek().type !== "pipePipe") return left;
      this.next();
      this.countExprNode();
      const right = this.parseAnd();
      left = { kind: "logic", op: "||", left, right };
    }
  }

  /** Logical AND — binds tighter than `||`, looser than comparisons. */
  private parseAnd(): Expr {
    let left = this.parseComparison();
    for (;;) {
      if (this.peek().type !== "ampAmp") return left;
      this.next();
      this.countExprNode();
      const right = this.parseComparison();
      left = { kind: "logic", op: "&&", left, right };
    }
  }

  private parseComparison(): Expr {
    const left = this.parseAdditive();
    const tok = this.peek();
    let op: "<" | "<=" | ">" | ">=" | "==" | "!=" | null = null;
    if (tok.type === "lt") op = "<";
    else if (tok.type === "le") op = "<=";
    else if (tok.type === "gt") op = ">";
    else if (tok.type === "ge") op = ">=";
    else if (tok.type === "eqEq") op = "==";
    else if (tok.type === "bangEq") op = "!=";
    if (op === null) return left;
    this.next();
    this.countExprNode();
    const right = this.parseAdditive();
    const trailing = this.peek();
    if (
      trailing.type === "lt" ||
      trailing.type === "le" ||
      trailing.type === "gt" ||
      trailing.type === "ge" ||
      trailing.type === "eqEq" ||
      trailing.type === "bangEq"
    ) {
      this.fail("comparison operators cannot be chained; compute one comparison per state field", trailing);
    }
    return { kind: "cmp", op, left, right };
  }

  private parseAdditive(): Expr {
    let left = this.parseMulDiv();
    for (;;) {
      const tok = this.peek();
      if (tok.type === "plus" || tok.type === "minus") {
        // '-' followed by duration/identifier in remind lists is handled elsewhere;
        // here is binary subtraction between numeric operands.
        this.next();
        this.countExprNode();
        const right = this.parseMulDiv();
        left = { kind: "bin", op: tok.type === "plus" ? "+" : "-", left, right };
      } else return left;
    }
  }

  private parseMulDiv(): Expr {
    let left = this.parseUnary();
    for (;;) {
      const tok = this.peek();
      if (tok.type === "slash") {
        this.next();
        this.countExprNode();
        const right = this.parseUnary();
        left = { kind: "bin", op: "/", left, right };
      } else if (tok.type === "star") {
        this.next();
        this.countExprNode();
        const right = this.parseUnary();
        left = { kind: "bin", op: "*", left, right };
      } else return left;
    }
  }

  /** Unary `!` (Bool negation) — binds tighter than `*`/`/`. */
  private parseUnary(): Expr {
    if (this.peek().type === "bang") {
      this.next();
      this.countExprNode();
      return { kind: "not", expr: this.parseUnary() };
    }
    return this.parsePrimaryExpr();
  }

  private parsePrimaryExpr(): Expr {
    this.countExprNode();
    const tok = this.peek();
    if (tok.type === "lparen") {
      this.next();
      this.depth++;
      if (this.depth > 200) this.fail("expression nesting too deep (max 200)", tok);
      const inner = this.parseExpr();
      this.depth--;
      this.expectType("rparen", "')'");
      return inner;
    }
    if (tok.type === "ident" && tok.text === "now") {
      this.next();
      this.expectType("lparen", "'(' after now");
      this.expectType("rparen", "')' after now(");
      return { kind: "now" };
    }
    if (tok.type === "minus") {
      this.next();
      const n = this.expectType("number", "number");
      return { kind: "number", value: -n.value };
    }
    if (tok.type === "number") {
      this.next();
      return { kind: "number", value: tok.value };
    }
    if (tok.type === "duration") {
      this.next();
      return { kind: "number", value: tok.value };
    }
    if (tok.type === "string") {
      this.next();
      return { kind: "string", value: tok.text };
    }
    if (tok.type === "ident" && (tok.text === "true" || tok.text === "false")) {
      this.next();
      return { kind: "bool", value: tok.text === "true" };
    }
    if (tok.type === "ident") {
      this.next();
      // `state.field` is assignment-only syntax; in a value expression the
      // bare field name is the operand. Point at the fix instead of letting
      // the statement parser report a stray '.'.
      if (tok.text === "state" && this.peek().type === "dot") {
        this.fail("write state fields bare in expressions (use 'field', not 'state.field')", tok);
      }
      return { kind: "ref", name: tok.text };
    }
    this.fail(`expected expression, found '${tok.text}'`, tok);
  }

  private parseAction(): Action {
    const tok = this.peek();
    if (tok.type !== "ident") this.fail("expected action", tok);
    switch (tok.text) {
      case "state": {
        this.next();
        this.expectType("dot", "'.'");
        const field = this.expectType("ident", "state field name");
        // Compound assignment is sugar: `state.x += e` is `state.x = x + e`.
        const compound = this.peek();
        if (compound.type === "plusEq" || compound.type === "minusEq") {
          this.next();
          this.exprNodes = 0;
          const rhs = this.parseExpr();
          return {
            kind: "set",
            field: field.text,
            expr: { kind: "bin", op: compound.type === "plusEq" ? "+" : "-", left: { kind: "ref", name: field.text }, right: rhs },
          };
        }
        this.expectType("equals", "'='");
        this.exprNodes = 0;
        const expr = this.parseExpr();
        // A bare `now()` is the hot path (set-now); anything else keeps the
        // expression so `state.due = now() + 1h` works like any arithmetic.
        if (expr.kind === "now") return { kind: "setNow", field: field.text };
        return { kind: "set", field: field.text, expr };
      }
      case "mark": {
        this.next();
        const field = this.expectType("ident", "boolean field to mark");
        return { kind: "mark", field: field.text };
      }
      case "parse": {
        this.next();
        this.expectType("minus", "'-' in parse-due");
        this.expectKeyword("due");
        return { kind: "parseDue" };
      }
      case "alert": {
        this.next();
        if (this.peek().type === "lbracket")
          this.fail("alert takes an optional message string; declare targets with 'expect ... escalate [targets]'", this.peek());
        if (this.peek().type === "string") {
          const msg = this.next();
          return { kind: "alert", message: msg.text };
        }
        return { kind: "alert" };
      }
      case "log": {
        this.next();
        const msg = this.expectType("string", "log message string");
        return { kind: "log", message: msg.text };
      }
      case "run": {
        this.next();
        const name = this.expectType("ident", "custom action name");
        return { kind: "run", name: name.text };
      }
      case "slice": {
        this.next();
        const chunk = this.expectType("number", "chunk size (items per invocation)");
        if (chunk.value <= 0) this.fail("slice chunk size must be positive", chunk);
        this.expectKeyword("run");
        const name = this.expectType("ident", "per-item hook name");
        let via: "workflow" | undefined;
        if (this.acceptKeyword("via")) {
          this.expectKeyword("workflow");
          via = "workflow";
        }
        return { kind: "slice", chunkSize: chunk.value, name: name.text, ...(via ? { via } : {}) };
      }
      case "emit": {
        this.next();
        const target = this.expectType("ident", "trigger name to emit");
        return { kind: "emit", trigger: target.text };
      }
      default:
        this.fail(`unknown action '${tok.text}' (expected state.=, mark, parse-due, alert, log, emit, run, slice)`, tok);
    }
  }

  private actionStartsNext(): boolean {
    const tok = this.peek();
    if (tok.type !== "ident" || tok.text === "rbrace") return false;
    // `state` opens both a member declaration and an action; only
    // `state.<field>` starts an action (`state x: Number = 0` stops here).
    if (tok.text === "state") return this.tokens[this.pos + 1]?.type === "dot";
    return !MEMBER_KEYWORDS.has(tok.text);
  }

  private parseOn(): OnDecl {
    const kw = this.expectKeyword("on");
    const triggerTok = this.expectType("ident", "trigger name (ping, email, fetch, ...)");
    let arg: string | undefined;
    if (this.acceptType("lparen")) {
      arg = this.expectType("ident", "trigger argument name").text;
      this.expectType("rparen", "')'");
    }
    this.expectType("arrow", "'->'");
    const actions: Action[] = [this.parseAction()];
    while (this.peek().type === "semicolon") {
      this.next();
      if (this.actionStartsNext()) {
        actions.push(this.parseAction());
      } else {
        break;
      }
    }
    return { kind: "on", trigger: triggerTok.text, arg, actions, span: kw.span };
  }

  private parseExpect(): ExpectDecl {
    const kw = this.expectKeyword("expect");
    const nameTok = this.expectType("ident", "expectation name");
    const modeTok = this.next();
    if (modeTok.type === "ident" && modeTok.text === "every") {
      // Interval (silence) expectation, three forms:
      //   expect ping every 1m else alert after 10m [escalate [...]]
      //   expect ping every 1m else suspect after 3m alert after 10m [escalate [...]]
      //   expect ping every 1m else suspect phi 1.0 alert phi 3.0 [escalate [...]]
      const every = this.expectType("duration", "duration (e.g. 1m)");
      this.expectKeyword("else");
      if (this.peek().type === "ident" && this.peek().text === "remind")
        this.fail("silence expectations use 'else alert after <duration>'; 'remind' belongs to deadline expectations ('expect paid by due else remind [...]')", this.peek());
      const parseEscalate = (): string[] => {
        const out: string[] = [];
        if (this.acceptKeyword("escalate")) {
          this.expectType("lbracket", "'['");
          if (this.peek().type === "rbracket") this.fail("escalate [] has no targets; omit 'escalate' to alert without targets", this.peek());
          do {
            out.push(this.expectType("ident", "escalation target name").text);
          } while (this.acceptType("comma"));
          this.expectType("rbracket", "']'");
        }
        return out;
      };
      const parsePhiNumber = (): number => {
        const whole = this.expectType("number", "phi threshold (e.g. 1.0)");
        let value = whole.value;
        if (this.acceptType("dot")) {
          const frac = this.expectType("number", "phi fractional digits");
          value += Number(frac.text) / 10 ** frac.text.length;
        }
        return value;
      };
      let suspectAfterMs: number | undefined;
      let phi: IntervalExpect["phi"];
      let afterMs: number;
      if (this.acceptKeyword("suspect")) {
        if (this.acceptKeyword("phi")) {
          const suspectPhi = parsePhiNumber();
          this.expectKeyword("alert");
          this.expectKeyword("phi");
          const alertPhi = parsePhiNumber();
          phi = { suspectPhi, alertPhi };
          afterMs = every.value * 10; // synthesized hard cap
        } else {
          this.expectKeyword("after");
          suspectAfterMs = this.expectType("duration", "suspect duration (e.g. 3m)").value;
          this.expectKeyword("alert");
          this.expectKeyword("after");
          afterMs = this.expectType("duration", "timeout duration (e.g. 10m)").value;
        }
      } else {
        this.expectKeyword("alert");
        this.expectKeyword("after");
        afterMs = this.expectType("duration", "timeout duration (e.g. 10m)").value;
      }
      const escalateTo = parseEscalate();
      this.optionalSemicolon();
      const decl: IntervalExpect = {
        kind: "interval",
        event: nameTok.text,
        everyMs: every.value,
        afterMs,
        ...(suspectAfterMs !== undefined ? { suspectAfterMs } : {}),
        ...(phi ? { phi } : {}),
        escalateTo,
        span: kw.span,
      };
      return decl;
    }
    if (modeTok.type === "ident" && modeTok.text === "by") {
      // Deadline expectation.
      const byTok = this.expectType("ident", "deadline Time field");
      this.expectKeyword("else");
      if (this.peek().type === "ident" && (this.peek().text === "alert" || this.peek().text === "suspect"))
        this.fail("deadline expectations use 'else remind [offsets]' (optionally 'until proof(...)'); 'alert after' belongs to silence expectations", this.peek());
      this.expectKeyword("remind");
      this.expectType("lbracket", "'['");
      const reminders: RemindOffset[] = [];
      do {
        const base = this.expectType("ident", "deadline field name");
        let offsetMs = 0;
        if (this.peek().type === "minus") {
          this.next();
          offsetMs = -this.expectType("duration", "offset duration").value;
        } else if (this.peek().type === "plus") {
          this.next();
          offsetMs = this.expectType("duration", "offset duration").value;
        }
        reminders.push({ baseField: base.text, offsetMs });
      } while (this.acceptType("comma"));
      this.expectType("rbracket", "']'");
      let proof: string | undefined;
      if (this.acceptKeyword("until")) {
        this.expectKeyword("proof");
        this.expectType("lparen", "'('");
        const parts: string[] = [];
        while (this.peek().type !== "rparen") {
          if (this.atEof()) this.fail("unterminated proof(...)", this.peek());
          parts.push(this.next().text);
        }
        this.expectType("rparen", "')'");
        proof = parts.join(" ");
      }
      this.optionalSemicolon();
      const decl: DeadlineExpect = {
        kind: "deadline",
        conditionField: nameTok.text,
        byField: byTok.text,
        reminders,
        proof,
        span: kw.span,
      };
      return decl;
    }
    this.fail("expected 'every' (silence watch) or 'by' (deadline) after expectation name", modeTok);
  }
}

export function parse(source: string): Program {
  return new Parser(tokenize(source)).parseProgram();
}
