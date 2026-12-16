# Still architecture

Still has three parts: a compiler that turns `.still` source into a
TypeScript Cloudflare app, a runtime that executes actor configurations on
Durable Objects, and opt-in generated backends and companions for programs
that qualify. This guide explains how the parts relate. File-level detail
for contributors is in the [developer guide](DEVELOPER_GUIDE.md).

## The pipeline at a glance

```mermaid
flowchart TD
    src["home.still<br/>actor declarations"] --> lex["Lexer<br/>src/lexer.ts"]
    lex --> parse["Parser<br/>src/parser.ts: AST in src/ast.ts"]
    parse --> check["Checker<br/>src/checker.ts<br/>refs, types, wiring, cycles"]
    check --> compile["Compiler<br/>src/compiler.ts"]
    compile --> actors["src/actors.ts<br/>config + StillActor subclass per actor"]
    compile --> worker["src/index.ts<br/>router Worker"]
    compile --> wrangler["wrangler.jsonc<br/>SQLite DO classes, migrations"]
    compile --> reports["cost-report.json<br/>certificate.json"]
    compile --> copy["Copied runtime<br/>runtime/*.js + *.d.ts from dist"]
    actors --> bundle["wrangler bundle<br/>minify: true"]
    worker --> bundle
    copy --> bundle
    bundle --> deploy["Worker + Durable Object classes"]
```

The compiler stops at generation. Wrangler bundles and deploys the generated
app, and workerd executes it. There is no Still runtime daemon and no custom
virtual machine: the design decision, recorded since the first design doc,
is to compile to idiomatic TypeScript and let V8 JIT the result. Continuations
are explicit data (actor state plus the next alarm time), not captured stack
frames, which is what makes hibernation cheap.

## Compilation stages

**Lexer** (`src/lexer.ts`). Single pass. Recognises identifiers, numbers,
duration literals (`10s`, `1m`, `2h`, `3d` become millisecond values),
strings, and punctuation, and skips `//` and `/* */` comments. Note that
`8ms` in a CPU budget lexes as a number followed by an identifier, by
design, because budgets parse it explicitly.

**Parser** (`src/parser.ts`). Recursive descent with precedence climbing for
expressions. Produces the AST defined in `src/ast.ts`. It enforces size
limits (200,000 tokens, 500 expression nodes, depth 200) so malformed or
hostile input fails fast. Parse errors carry line and column spans.

**Checker** (`src/checker.ts`). Walks the AST and emits errors and warnings:
unknown references, duplicate declarations, type mismatches, derived-value
cycles, unfed expectations, invalid phi orderings, mismatched deadline
fields, binding collisions, and budget or certificate warnings. The CLI
refuses to build a program with errors. `still check --json` exposes the
same diagnostics as JSON for editors.

**Code generation** (`src/compiler.ts`, about 2,400 lines). From a checked
program it emits:

- `src/actors.ts`: one exported config object per actor plus a
  `StillActor` subclass per actor carrying that config as a static. When a
  program declares area quorum, aggregates, or workflow bindings, the
  companion classes are emitted here too (`AreaWatch`, `AggregateWatch`,
  `<Binding>Workflow`).
- `src/index.ts`: the router Worker. It parses paths, enforces the optional
  token gate and the 8 MiB body cap, routes actor events and companion
  routes, forwards email to `on email` handlers, and routes queue messages
  to consumers.
- `wrangler.jsonc`: `main`, `minify: true`, Durable Object bindings with a
  `v1` SQLite migration listing every generated class, plus sections for
  declared platform bindings. KV, D1, and Hyperdrive identifiers are
  placeholders until you provision resources.
- `cost-report.json` and `certificate.json`: static estimates and worst-case
  bounds (the latter from `src/cert.ts`).
- A copy of the compiled runtime (`runtime/*.js` and `*.d.ts`) unless
  `--no-copy-runtime` is passed.

Two code generation modes exist beside the default. `--specialize` emits
self-contained actor classes for a qualifying subset (same storage format,
no generic engine). `--specialize-shape` emits a compact per-shape template
with a different, single-row storage format. Qualification rules and the
no-backend-switching rule are documented in the declaration reference.

## Runtime execution

The full backend has two layers.

**The engine** (`src/runtime/engine.ts`, storage-agnostic and platform
free). It interprets an actor configuration: state fields, derived values,
handlers, expectations, and budgets. Per wake it loads state from the store,
applies events or alarm firings, journals notifications, tracks budget
counters, and computes the next alarm deadline. Derived values are memoized
per wake and invalidated by dependency. Optional capabilities (phi math,
parse-due, derived evaluation, aggregates, slicing) are injected as small
implementation objects only when the program declares them, which keeps
unused modules out of bundles.

**The Durable Object adapter** (`src/runtime/do-base.ts` and variants). It
binds the engine to the platform: SQLite-backed storage through a
synchronous KV-style API, one self-rearming alarm, a per-instance serial
chain for events and alarms, outbound webhook dispatch with a persisted
cursor, and RPC-fast-path handlers for events, state reads, and
notifications. Generated actor classes extend the adapter variant the
compiler selects:

| Variant | Included when |
|---|---|
| `do-lite.js` | Neither AI nor bindings features (default only when both are compiled out) |
| `do-ai.js` | AI fallback only (`--no-bindings`) |
| `do-bindings.js` | Bindings helpers only (`--no-ai`) |
| `do.js` (full) | Default: AI fallback plus bindings, including durable fx journaling |

The variants share `do-base.ts`. Feature elimination is a bundle strategy:
the `still build` flags `--no-ai` and `--no-bindings` decide which modules
enter the generated app's import graph. A build whose graph contains no
`node:*` imports also omits the `nodejs_compat` compatibility flag, because
wrangler only injects Node polyfills when the flag is present. Builds that
include the durable-effects module keep the flag, because that module uses
`AsyncLocalStorage` to track the logical work key for auto-keyed sends.

On each unit of work the adapter follows the same order: construct or wake
the engine, load state, handle the event or alarm, drain async hooks, flush
storage, sync the alarm, then respond. Hooks therefore complete their state
writes before the response, and a slow hook delays later units on the same
instance in arrival order. There is no hook timeout; see the limitations.

## Storage and persistence

Durable Objects provide SQLite-backed storage. Still's full and generalized
specialized backends share one storage contract, implemented by
`BlobKvStore` (`src/runtime/blobstore.ts`): writes to the `state:`, `exp:`,
`budget:`, `meta:`, and `alarm:` keyspaces are buffered and coalesced into a
single `blob:main` row per unit of work, so a ping costs one row write
instead of one row per key. Other keys, including `notif:` journal entries,
pass through as individual rows. Version 2 of the blob format joins the
`meta:` and `alarm:` keys and stamps a version marker; first flush migrates
legacy per-key rows into the blob and later wakes skip legacy scans
entirely.

Notification journals are retention-capped (1,000 entries by default in the
engine) with monotonic sequence numbers that survive wakes. Webhook cursors,
budget day counters, expectation metadata (last-seen times, fired reminder
offsets, phi interval history, alert counts), slice progress, aggregate
pending values and watermarks, and durable-effect intents and seen-windows
all live in the same per-instance storage. Nothing about an instance's
continuation lives only in memory; hibernation is safe by construction.

The per-shape specialized backend deliberately differs: state, budget, and
alarm metadata live in one compact `main` row, with notification journal
entries as separate `notif:<seq8>` rows after Phase 5. Legacy in-row
journals written by earlier per-shape builds migrate idempotently to rows
on first load. Because the formats differ, switching between full,
specialized, and per-shape backends on existing Durable Object storage is
unsupported. Start a new namespace (a new worker name or a fresh deployment)
when changing backends.

## Alarm and event lifecycle

Each actor instance has at most one platform alarm outstanding. The adapter
recomputes the next deadline after every unit of work: the earliest of the
next silence alert or suspect threshold, the next unsatisfied reminder
offset, a slice continuation, an aggregate push retry, or an fx retry.
`setAlarm` is quantized: when an existing alarm already covers the next
deadline, the adapter does not call the platform again. When the alarm
fires, the engine evaluates every expectation against current state, fires
what is due, journals notifications, and the adapter rearms for the next
deadline. Platform alarms are at-least-once with retries, which matches the
engine's idempotent evaluation: refiring at the same deadline recomputes
from persisted state rather than assuming a clean single delivery.

Events arrive through three generated entry points: fetch routes (POST
events, GET state and notifications), the email handler for `on email`, and
the queue handler for `on queue`. All funnel into the same engine event path
with the same budget accounting. Fetch events use a direct RPC fast path to
the instance stub; state reads do not need to initialize expectation
machinery beyond loading persisted state.

Cold wake cost is dominated by loading and parsing the persisted blob and
initialising engine indexes. An opt-in cold trace (`STILL_COLD_TRACE=1`)
records constructor, init, alarm-sync, and first-event marks in the state
response, which is how the project attributes startup costs when it
investigates them.

## Companions

Declared features generate companion Durable Objects in the same Worker:

- `AreaWatch` (per actor with `area quorum`): tracks last-seen times per
  instance and journals one `area-outage` notification when quorum-many
  instances are simultaneously silent.
- `<Actor>AggregateWatch` (per actor with aggregates): applies per-member
  sequenced pushes, maintains sum, count, mean, max, and min, and answers
  aggregate queries from watermarks.
- `<Binding>Workflow` (per `workflow` binding): a `WorkflowEntrypoint`
  subclass whose `run()` you override with `step.do` steps, plus slice
  workflow classes for `via workflow` slicing.

Companions are ordinary Durable Object classes in the same migrations. They
exist only when declared, so programs that do not use a feature pay neither
its bundle weight nor its per-event cost.

## Capability extraction and bundle shape

The full runtime is modular by design. Capabilities such as derived
evaluation, parse-due application, phi math, slicing, aggregates, bindings,
and AI fallback live in separate modules (`src/runtime/derived.ts`,
`parseDue.ts`, `phi.ts`, `slice.ts`, `aggregate.ts`, `bindings.ts`,
`ai.ts`, `effects.ts`) and are injected into the engine or adapter only
when a program uses them. The measured effect is small where it helps
(exception wins of a few hundred bytes) and slightly negative where the
capability is used (injection plumbing costs bytes). Both results are
preserved in the Phase 4 reports; the architecture point is productivity of
the split, not a blanket size claim. See the performance guide for numbers.

Bundle floors, measured by the deterministic perf gate this session:
sentinel program 39.00 KiB upload, minimal full-runtime program 29.88 KiB,
specialized minimal 6.58 KiB, per-shape minimal 4.21 KiB, equivalent
hand-written JavaScript twin 6.13 KiB. The gap between full and specialized
backends is the generic engine and adapter; the gap between specialized
Still and the twin is small and shape-dependent.

## Repository architecture

| Path | Role |
|---|---|
| `src/lexer.ts`, `src/parser.ts`, `src/ast.ts` | Front end: tokens, AST, recursive-descent parser |
| `src/checker.ts` | Semantic analysis and diagnostics |
| `src/compiler.ts` | Code generation for all backends and feature variants |
| `src/cert.ts` | Cost certificates (static per-day bounds) |
| `src/cli.ts`, `src/index.ts` | Command line (`check`, `build`, `cert`) and library API |
| `src/runtime/engine.ts` | Storage-agnostic expectation and budget engine |
| `src/runtime/do-base.ts`, `do.ts`, `do-ai.ts`, `do-bindings.ts`, `do-lite.ts`, `do-fx.ts` | Durable Object adapters and variants (fx journaling in `do-fx.ts`) |
| `src/runtime/blobstore.ts` | One-row-per-unit-of-work storage coalescing |
| `src/runtime/effects.ts` | Durable queue effect journaling and replay |
| `src/runtime/bindings.ts` | Platform binding helpers used from hooks |
| `src/runtime/area.ts`, `aggregate.ts`, `phi.ts`, `parseDue.ts`, `derived.ts`, `slice.ts`, `workflowSlice.ts`, `ai.ts`, `security.ts`, `stream.ts` | Capability modules |
| `tests/` | Node test suite (242 tests) including differential twin tests |
| `scripts/` | Verification, e2e, benchmark, deploy, and diagnostic scripts |
| `examples/` | Checked-in `.still` programs |
| `bench-equivalent-home/`, `bench-equivalent-short/` | Equivalent JavaScript twins for differential and paired benchmarks |
| `docs/PROGRESS.md` | Dated engineering log and decision record |

The relationship that matters most: the compiler emits configurations and
classes, the adapter owns platform interaction, and the engine owns
semantics. Keeping the engine storage-agnostic is what lets the test suite
exercise full actor behavior in plain Node with a memory store, and what
lets the specialized backends be checked against the engine with
differential tests. The developer guide expands on this layout.
