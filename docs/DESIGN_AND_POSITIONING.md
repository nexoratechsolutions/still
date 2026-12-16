# Design and positioning

## Why Still exists

Most stateful edge programs are not request and response functions. They
wait. A device must keep reporting or someone should be told. An invoice
must be paid by a date or reminders should escalate. A large payload must be
processed in chunks small enough for a 10 ms invocation wall. Hand-written
on Workers, each of these programs reassembles the same machinery: a timer
or cron trigger, persisted state, a re-arming loop, quota counters, a
notification path, and recovery logic for crashes between steps. The
machinery is where the bugs live, and it looks different in every codebase.

Still starts from the observation that the waiting itself is the program.
Two declarations cover most of it: an **expectation** ("this must happen, by
when, and what happens if it does not") and a **budget** ("this actor may
spend at most this many requests, writes, neurons, or milliseconds"). Making
those declarations syntax lets a compiler and runtime own the machinery
once, correctly, instead of every user owning a private copy.

## Design principles

**Compile to the platform, do not simulate it.** Durable Objects are virtual
actors with attached storage, hibernation, and alarms. Still compiles
expectations to one self-rearming alarm per actor, state to the object's
SQLite-backed storage, and events to the fetch, email, and queue entry
points the platform already provides. There is no polling, no cron sweep,
and no custom scheduler. A published cron failure case shaped this choice:
a dead-man switch on a cron trigger silently never fired, and the fix in
that postmortem was the self-rearming alarm pattern Still uses
structurally.

**Explicit continuation state.** A Still actor's future is (persisted state,
next alarm time). Nothing continuation-shaped hides in a stack frame, a
closure, or memory that hibernation would lose. This is what makes the
engine testable in plain Node and the specialized backends differentially
testable against it.

**Budgets are physical, not aspirational.** The meters Still enforces are
the units the platform charges for: requests, writes, invocations, neurons.
Where enforcement is impossible (CPU time, because Workers clocks freeze
during synchronous execution) Still says so and falls back to compile-time
estimates plus runtime approximation, labeled advisory. The `cert` command
extends this to worst-case per-day bounds with admitted-load assumptions
stated in the output, split into certified and conservative metrics.

**Durable side effects, honestly labeled.** Queue sends from hooks are
journaled before they happen and replayed after crashes; consumers dedupe
by effect id. The guarantee offered is effectively-once handler processing
within a bounded window, with at-least-once delivery underneath. Exactly-once
is never claimed, because the platform does not provide it and pretending
otherwise would be the kind of bug this framework exists to remove.

**Opt-in machinery.** Area quorum companions, aggregates, bindings, AI
fallback, and webhook replay are generated or compiled in only when
declared. Programs that do not use a feature pay neither its bundle weight
nor its per-event cost, and feature elimination flags (`--no-ai`,
`--no-bindings`) extend the same idea to the adapter variants.

**Measure equivalent work, keep negative results.** The benchmark program
(paired ABBA trials, differential gates, labeled rigs, no deleted outliers)
exists because early comparisons against naive baselines overstated
advantage. The accepted Phase 3 and Phase 4 verdicts are unflattering and
preserved: parity with equivalent JavaScript on latency, small measured
disadvantages in places, and infrastructure-work elimination as the honest
structural claim. A framework about budgets should budget its own claims.

## Why not just TypeScript

For most programs, TypeScript. Still earns its place for a specific shape of
problem, and it is worth being precise about the difference.

TypeScript with Workers and Durable Objects gives you the platform
primitives and a general-purpose language. You write the alarm plumbing,
the persisted counters, the retry and dedupe logic, the notification
journal, and the cost accounting yourself, per program. For a team that has
already built those once and packaged them well, that is a reasonable
position, and Still's advantage over such a codebase is mostly that the
packaging is the framework: checker rules for unfed expectations and type
mismatches, generated alarm scheduling, budget enforcement, journaled
notifications with replay, durable queue effects with auto-keys for slice
and notification sends, aggregate pushes with watermarks, and a cost
certificate no TypeScript toolchain produces from the same source.

For a team that has not built that machinery, Still's value is avoiding a
class of operational bugs (missed alarms, quota surprises, lost or
duplicated effects, silent notification loss) rather than writing it
correctly later. The sentinel program is about twenty lines where the
hand-written equivalent, twin included, is a few hundred lines of platform
code around the same three ideas.

The costs of choosing Still are equally concrete. The framework is narrow:
logic that does not fit expectations, state assignments, slicing, and queue
consumption goes into TypeScript hooks (in the user-owned `src/hooks.ts`
from `still build --hooks`, or in generated subclasses). The full runtime bundle is larger than a minimal
hand-written object. And the measured performance position is parity with
equivalent JavaScript, not superiority; anyone selling Still as a faster
JavaScript is selling something the project's own audits refuted.

A fair one-sentence answer to "why Still instead of TypeScript": choose
Still when the program is mostly waits, deadlines, budgets, and durable
side effects, and you would rather declare those and have them checked,
generated, and enforced than assemble and operate the machinery yourself;
choose TypeScript when the program is general application logic that merely
has some state in it.

## Tradeoffs accepted deliberately

- **A framework with a declaration syntax, instead of a library.** A library
  could offer the same runtime helpers in TypeScript with full language
  access. Still accepts a smaller declaration surface so its checker can
  verify wiring (unfed expectations, mismatched fields, cycles), generate
  companions, eliminate unused capabilities, and certify costs. The `run` hook is the pressure valve, and its generated-file
  workflow is a known wart (see the audit).
- **TypeScript codegen instead of a VM.** Penelope-style stack capture across
  waits would need a VM, JIT, debugger, and self-hosting surface. Explicit
  state plus V8 keeps the compiler small and generated code fast, at the
  price of no transparent continuation.
- **One alarm per actor instead of one per expectation.** Platform alarms
  are per-object; the adapter computes the next deadline across all
  expectations and retries. This is the documented many-timers pattern and
  keeps idle cost at zero.
- **Specialized backends with a different storage format.** The per-shape
  backend trades format compatibility for bundle size. The rule "never
  switch backends on existing storage" is the price, stated in every guide
  rather than discovered in production.
- **Advisory CPU.** Honest approximation beats a fake hard gate built on
  frozen clocks. Slice AIMD chunking and compile-time estimates carry the
  practical load.
- **No Wasm kernels, no Hyperdrive roadmap item.** Wasm was measured at
  about 1.35x on a synthetic kernel where derived expressions in Still are
  tiny; revisiting needs a profiled large workload. Hyperdrive was excluded
  by owner decision as an integration checkbox rather than differentiating
  value. Both decisions are recorded so they are not relitigated by default.

## What Still is not

Still is not a faster JavaScript. It is not a general-purpose language — it is a framework
you adopt inside a TypeScript app, with a small declaration syntax for
actors, expectations, and budgets. It
is not a workflow engine competing with Temporal on arbitrary durable
execution; it has one narrow slicing-to-Workflows delegation and an explicit
state model. It is not a database, a queue, or an AI framework; it uses those
platform services through bindings when declared. It does not provide
exactly-once delivery, per-user authorization, or hard CPU budgets, and says
so in the guides that touch those topics.

## Future direction

There is no dated roadmap and there will not be a manufactured one here.
The recorded next candidates are measurement-driven: the full-runtime bundle
floor, attribution of the local cold-start gap, an allocation-rate rig
before any memory claim, and a boot-epoch fix for aggregate sequence
restart after storage wipes. Production performance confirmation waits on
account quota headroom and fresh approval, not on code. Features enter the
framework only with parser, checker, compiler, runtime, certificate, test,
example, and documentation coverage in one change (see the developer
guide). The status page states the current implemented, experimental, and
incomplete surface.
