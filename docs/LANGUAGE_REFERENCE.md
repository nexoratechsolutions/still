# Still declaration reference

Still is a small framework. A `.still` file is a set of actor declarations
the framework checks and generates into a Worker plus Durable Objects. Each
actor declares typed state, optional derived values, event handlers,
expectations about the future, an optional resource budget, and optional
platform bindings and aggregates. There are no user-defined functions,
loops, modules, imports, generics, classes, or exception syntax in the
declaration syntax. Arbitrary logic lives in TypeScript hooks in the
generated app, reached through the `run` action — you keep writing
TypeScript; Still is not a general-purpose language.

The formal grammar is in [SPEC.md](../SPEC.md). Where prose and behavior
could differ, the parser (`src/parser.ts`) and checker (`src/checker.ts`)
are the authority, and this reference describes them. Known wording
differences in older documents are collected in
[DOCUMENTATION_AUDIT.md](DOCUMENTATION_AUDIT.md).

## Program structure

```still
actor Name {
  budget cpu 8ms, requests 1500/day;
  state count: Number = 0;

  on ping -> state.count = count + 1;
}
```

A program contains one or more `actor` declarations. Comments are `//` line
comments and `/* block */` comments. Semicolons after members and actions
are optional in most positions; the parser is permissive about trailing
semicolons, and multiple actions in one handler are separated by semicolons
before the next member or closing brace. Identifiers start with a letter or
underscore and continue with letters, digits, or underscores. Programs are
capped at 200,000 tokens. Expressions are capped at 500 nodes with nesting
depth at most 200.

Each actor declaration becomes one Durable Object class. An instance is
named at runtime through the URL path (`/home/kitchen/...` creates or
addresses the `kitchen` instance). Instances of the same actor type share
the same class and configuration but never share state.

## Member declarations

An actor body can contain these members, in any order the parser accepts:

- `budget ...;`
- `state name: Type = literal;`
- `derived name: Number = expression;`
- `on trigger -> actions`
- `on queue(BINDING) -> actions` for queue consumers
- `expect ...`
- `area quorum N;`
- `uses kind NAME, ...;`
- `aggregate name: Number = op(state.field) over area;`

### State

```still
state lastSeen: Time = 0;
state amount: Number = 0;
state label: String = "";
state paid: Bool = false;
```

Types are `Time`, `Number`, `String`, and `Bool`. `Time` is epoch
milliseconds. Without an initializer the field takes its type zero value:
`0` for `Time` and `Number`, `""` for `String`, and `false` for `Bool`.
Initializers must be literals of the matching type, including negative
numbers. State names cannot repeat within an actor, and cannot collide with
derived values or aggregates. State is persisted in the instance's Durable
Object storage and cached in memory for the duration of a wake.

### Derived values

```still
state price: Number = 10;
state qty: Number = 2;
derived total: Number = price * qty + 1;
derived grand: Number = total + 5;
```

Derived values are always `Number`. They are computed from state fields and
other derived values over numeric expressions, and they recompute only when
a field they transitively depend on changes. The checker rejects references
to unknown names, references to non-numeric state (`String` and `Bool`
fields cannot appear in derived expressions), string and boolean literals
in derived expressions, and reference cycles. Division by a literal zero is
a warning, because the result follows JavaScript semantics (`Infinity` or
`NaN`). Derived values appear in the `GET /<actor>/<instance>/state`
response alongside state fields. They are not assignable from handlers.

### Expressions

Expressions support `+`, `-`, `*`, and `/` with the usual precedence,
comparisons (`<`, `<=`, `>`, `>=`, `==`, `!=`), boolean operators (`&&`,
`||`, unary `!`), parentheses, numeric and string literals, `true` and
`false`, field references, duration literals, and `now()`.

A comparison produces a `Bool`, and boolean operators combine `Bool` values,
so a handler can maintain threshold, deadline, and mode flags without a
hook:

```still
actor Gate {
  budget cpu 8ms;
  state count: Number = 0;
  state due: Time = 0;
  state mode: String = "live";
  state paused: Bool = false;
  state hot: Bool = false;
  state ready: Bool = false;

  on ping -> state.count += 1; state.hot = count >= 10 && now() <= due; state.ready = mode == "live" && !paused;
  on reset -> state.count = 0; state.hot = count >= 10; state.ready = mode == "live" && !paused;
}
```

Precedence matches JavaScript: `!` binds tightest, then `* /`, `+ -`,
comparisons, `&&`, and `||` (`a > 1 && b < 2 || !flag` parses as
`((a > 1) && (b < 2)) || (!flag)`). Comparisons cannot be chained
(`a < b < c` is a parse error), boolean expressions cannot appear in
`derived` values or as arithmetic operands, and `&&`/`||` short-circuit
(the right operand is not evaluated when the left decides the result).
They are not branching syntax: every action still runs in order.

Rules enforced by the checker:

- Arithmetic operands must be `Number` or `Time` valued. Strings and
  booleans cannot be arithmetic operands.
- Ordering comparisons (`<`, `<=`, `>`, `>=`) require `Number`/`Time`
  operands. Equality (`==`, `!=`) accepts two `Number`/`Time` operands, two
  `String`s, or two `Bool`s.
- `&&` and `||` require `Bool` operands; `!` requires a `Bool` operand. The
  result of any comparison or boolean operator is `Bool` and must be
  assigned to a `Bool` field.
- References must resolve to a state field or a derived value.
- Assigning an expression to a field must be type compatible. `Number` and
  `Time` are mutually assignable in the checker's rules (both are numbers
  at runtime); `String` and `Bool` fields require matching categories.
- `state.x = now()` requires `x` to be `Time` or `Number`.

Duration literals are `10s`, `1m`, `2h`, and `3d` (seconds, minutes, hours,
days), lexed directly to milliseconds. In expressions a duration is a
number of milliseconds.

### Handlers and actions

```still
on ping -> state.lastSeen = now();
on email(e) -> parse-due;
on tick -> state.price = 20; log "ticked";
```

A handler binds a trigger name to one or more actions executed in order.
The optional parenthesised argument names the payload conceptually (the
payload text is available to hooks); `email` and `queue` triggers have
special routing described below. Other argument names parse but have no
special platform meaning.

| Action | Meaning |
|---|---|
| `state.field = expression` | Set a state field. Write-budget counted. `= now()` is the common case and is parsed as a dedicated set-now action |
| `state.field += expression` / `-= expression` | Sugar for `state.field = field + expression` / `field - expression`. Same type rules and one write |
| `mark field` | Set a `Bool` field to `true`. Sugar for `state.field = true` |
| `parse-due` | Extract an amount and due date from the payload text. Requires `amount: Number` and `due: Time` state fields. See below |
| `alert "message"` or `alert` | Journal an alert notification, optionally with a message |
| `log "message"` | Journal a log notification |
| `run name` | Call the TypeScript hook `customAction(name, payload)` in the generated subclass |
| `slice N run name` | Process payload lines N at a time through the hook named `name`, continuing across invocations. See slicing below |
| `slice N run name via workflow` | Same slicing, delegated to a generated Workflow. Must be the handler's only action |
| `emit <trigger>` | Run another trigger's handlers inline at this point in the action list, with the same timestamp and payload. See internal events below |

Several actions can follow one `->`, separated by `;`
(`on ping -> state.a = 1; state.b = 2;`). Value expressions name state
fields bare — `state.count = count + 1`, not `state.count = state.count + 1`;
using the `state.` prefix in a value is a parse error that says so.

Handlers are the only place actions appear. There is no assignment outside a
handler, and no conditional or looping syntax. Threshold flags are computed
with comparison assignments (see Expressions), and reusable action chains
are composed with `emit`; anything that needs real branching belongs in a
hook.

### Internal events (`emit`)

```still
actor Pipeline {
  budget cpu 8ms;
  state processed: Number = 0;
  state hot: Bool = false;
  state lastBeat: Time = 0;

  on order -> state.processed += 1; emit audit; emit heartbeat;
  on audit -> state.hot = processed >= 3;
  on heartbeat -> state.lastBeat = now();

  expect heartbeat every 1m else alert after 10m escalate [oncall];
}
```

`emit <trigger>` runs the target trigger's handlers inline, immediately at
that position in the action list, passing the same payload and invocation
timestamp. The emitted trigger also feeds any interval expectation watching
it, so an external event can satisfy a silence watch through a handler
chain. An emitted event does not charge an extra request (the external
event already did); its state writes and notifications count normally
against budgets. The target must have an `on` handler in the same actor,
and the emit graph must be acyclic — the checker reports unknown targets
and cycles (`emit cycle: a -> b -> a`). The runtime caps emit nesting at 64
for handcrafted configs that bypass the checker. Specialized backends
(`--specialize`, `--specialize-shape`) reject `emit`.

### Expectations

Expectations are the core of the framework. All expectations of an actor
share one self-rearming Durable Object alarm set at the next deadline. There
is no polling.

#### Silence expectations

```still
expect ping every 1m else alert after 10m escalate [owner, neighbour];
```

The named event must have a matching `on` handler; the checker rejects an
unfed expectation because it could never be satisfied. Every firing of the
event resets the timer. If silence exceeds the timeout at the alarm, the
runtime journals an `alert` notification and, when targets are declared, an
`escalate` notification naming them. The alert refires every timeout while
silence persists, with a rising `alertCount`. An event that has never fired
times out from actor creation.

Two-stage forms fire a lower-severity `suspect` notification first (same
escalation targets):

```still
expect ping every 1m else suspect after 3m alert after 10m escalate [owner];
expect ping every 1m else suspect phi 1.0 alert phi 3.0 escalate [owner];
```

The phi form uses phi-accrual failure detection over the last 20
inter-arrival intervals, with the standard deviation floored at 5 percent of
the mean. It needs at least three observed intervals; before that, a hard
cap of `every * 10` applies as the alert timeout. The checker requires
`0 < suspect < alert` for phi thresholds and warns on very low thresholds
that will false-alert frequently. Measured false-alert versus detection
tradeoffs at one ping per minute are recorded in `scripts/phi-soak.mjs` and
the phase reports. Route `suspect` notifications to a quieter channel than
`alert` notifications if both go to a webhook relay.

#### Deadline expectations

```still
expect paid by due else remind [due-3d, due, due+7d] until proof(receipt matches amount);
```

The condition field must be a `Bool` state field and the `by` field a
`Time` field. Each reminder offset is relative to the deadline field and
fires once when its time passes, unless the condition field has become
true. A past-due deadline fires all pending reminders. The `until proof(...)`
text is documentation for humans: the proof text is free-form and is not
mechanically parsed at runtime. Closure happens when the condition field is
true, however it got there (a `mark` action, an assignment, `parse-due`
proof closure, or a hook through `setField`).

### Budgets

```still
budget cpu 8ms, writes 100000/day, requests 1500/day, neurons 200;
```

- `requests N` and `writes N` are hard runtime budgets per UTC day. The
  `/day` suffix is optional documentation: `requests 1500` and
  `requests 1500/day` are the same declaration. When a budget is spent, the
  event or write is rejected with an error result instead of consuming
  platform quota. Counters are persisted with state, so they are exact
  across wakes. Unspecified means unlimited (represented internally as -1).
- `neurons N` is a hard daily gate for AI-assisted parsing; `neurons
  200/day` is accepted as the same declaration. Charging happens before an
  AI call, and the event is rejected once the budget is spent. Custom hooks
  that call AI must charge through `engine.spendNeurons(n)` first.
- `cpu Nms` is advisory. The compiler estimates per-event cost against the
  10 ms Workers free-tier wall and warns above it, and the runtime
  approximates exceeded CPU from wall-clock time. It is not a hard gate,
  because Workers clocks freeze during synchronous execution. The checker
  warns when a declared CPU budget exceeds 10 ms.

Duplicate budget items and non-positive values are parse errors. Statuses
worth knowing: the checker emits certificate-related warnings when a
program has handlers but no finite request or write budget, when `parse-due`
has no neuron budget, when phi expectations are used (their alarm bound is
looser), and when slice bounds depend on every chunk completing.

The `cert` CLI command reports worst-case bounds under an admitted-load
assumption (accepted events stay within declared budgets). Read the
`semantics` and certified versus conservative metric lists in its JSON
output. Exceeding a bound means an assumption was violated, such as flood
attempts billing platform invocations outside the model.

### Platform bindings (`uses`)

```still
uses kv CACHE, r2 FILES, d1 DB, queue JOBS, analytics METRICS;
uses vectorize INDEX, hyperdrive PG, workflow MIGRATE, service SELF;
uses queue JOBS dlq JOBS_DLQ;
```

Binding kinds are `kv`, `r2`, `d1`, `queue`, `analytics`, `vectorize`,
`hyperdrive`, `workflow`, and `service`. Bindings are Worker-global: several
actors may declare the same kind and name, and the compiler emits it once.
The same name for a different kind is a checker error, as is redeclaring a
name within one actor.

The compiler emits the matching wrangler sections. KV, D1, and Hyperdrive
identifiers are placeholders (`REPLACE_WITH_...`) to replace after
provisioning. Queue names and Vectorize index names are derived from the
declaration. In hooks, access bindings through `this.bindings`:

- `kv("NAME")`: `get`, `put(key, value, ttlSeconds?)`, `delete`, `list`.
  A KV miss returns `undefined`, not `null`.
- `r2("NAME")`: `putText`, `getText`, `putBytes`, `delete`.
- `d1("NAME")`: `all`, `first`, and `run` with bind parameters.
- `queue("NAME")`: `send(message, {key}?)` and `sendBatch`. In
  bindings-enabled builds these sends are durable when the fx machinery is
  compiled in (see durable queue effects).
- `analytics("NAME")`: `record(blob, double?, index?)`.
- `vectorize("NAME")`: `upsert` (chunked at 1,000 vectors per call),
  `query`, `getByIds`, `deleteByIds`.
- `hyperdrive("NAME")`: exposes `connectionString`. Connecting to Postgres
  or MySQL from a hook needs a driver, which Still does not bundle.
- `workflow("NAME")`: `create`, `createBatch`, and `get` returning status,
  terminate, restart, and event helpers.
- `ai()`: Workers AI fallback used by the adapter's parse-due path. The
  model defaults to `@cf/meta/llama-3.1-8b-instruct-fp8-fast` and can be set
  with the `STILL_AI_MODEL` variable. Deterministic parsing spends no
  neurons.
- `secret("NAME")`: read a Worker secret from the environment. Throws when
  missing. Prefer `wrangler secret put` over config values.
- `service("NAME")`: access a service binding.
- `cacheMatch` and `cachePut`: Cache API helpers. The Cache API is not
  available on `*.workers.dev` subdomains in production; use a custom domain
  on a zone in the account.

Missing bindings fail fast with an error. The `--no-bindings` build flag
compiles bindings support out entirely, and `--no-ai` removes the AI
fallback module. Programs that call this code from hooks need the
corresponding features compiled in.

### Queue consumers and durable queue effects

```still
actor Worker {
  budget cpu 8ms;
  uses queue JOBS dlq JOBS_DLQ;
  state jobs: Number = 0;
  on queue(JOBS) -> state.jobs = jobs + 1;
}
```

`on queue(BINDING)` requires a matching `uses queue BINDING` declaration in
the same actor. The generated Worker queue handler routes each message to
the actor instance named by `body.instance`, defaulting to `default`. The
engine payload is `JSON.stringify(body.body)` when a `body` field exists,
otherwise the whole message body. Declared queues emit producer and consumer
sections with `max_batch_size: 10`.

Generated queue names are the lowercase binding name, and generated routes
are keyed by that name. If you rename a queue in `wrangler.jsonc` without
renaming the binding in the `.still` source, messages are acknowledged but
no handler runs. Rename the binding in source instead.

In bindings-enabled builds, `bindings.queue("JOBS").send(body, {key})` and
`sendBatch` are journaled durable effects:

1. The send intent is persisted before sending (one row, writes-budget
   charged).
2. The message carries a stable effect id in a reserved `__stillFx` field,
   which is stripped before the consumer handler sees the payload.
3. Completion is marked after the platform send. A crash in between replays
   the identical intent on the next wake, event, or alarm. Recovery is over
   pending intents only; producer logic is not re-executed.

Generated consumers deduplicate by effect id with a persisted seen-window
(default 1,024 ids). Handler processing is therefore effectively-once
within the window for sends carrying a stable logical key. Key sources, in
order: an explicit `{key}`; the slice auto-key `slice:<hash>:<index>` for
sends inside slice hooks; the notification auto-key `notif:<seq>` for sends
inside `onNotify`. Unkeyed sends are protected only within the call (crash
replay plus redelivery dedupe); re-executing producer logic without a key
can duplicate. Delivery remains at-least-once. Messages produced outside
Still carry no effect id and behave as ordinary queue messages. Builds with
`--no-bindings` send unjournaled, as a documented escape hatch.

Failure semantics: a route returning `{ok: false}` (for example a budget
rejection) settles that message with a retry. A thrown hook error aborts the
whole batch handler, redelivering the batch. After the retry limit (default
3), messages move to the declared dead-letter queue. `__stillFx` is a
reserved body field; do not use it in your own payloads.

### Aggregates

```still
aggregate avgTemp: Number = mean(state.tempC) over area;
aggregate peakTemp: Number = max(state.tempC) over area every 5s;
```

An aggregate declaration on actor `A` generates a singleton
`<A>AggregateWatch` companion object. Operations are `mean`, `sum`,
`count`, `max`, and `min`, over a numeric state field. The field must exist
and be `Number` or `Time`; the checker warns when no handler or hook writes
it. Aggregate names cannot collide with state, derived, or other aggregate
names.

Every write to the aggregated field allocates a per-member sequence number
and an absolute pending value in the member's storage (no extra storage rows
for the pending value), then pushes to the companion after the event.
Pushes replay on wake, event, and alarm until acknowledged. The companion
applies a value only when its sequence exceeds the member's persisted
watermark, so application is exactly-once even though delivery is
at-least-once. Query `GET /aggregate/<actor>/state` for per-field `sum`,
`count`, `mean`, `max`, `min`, and member watermarks in one companion read,
with no fan-out to member instances. The answer lags only by in-flight
pushes and by members that crashed with unreplayed pending values; the
watermarks make that lag inspectable.

Optional `every <duration>` coalesces a field's push stream. It applies
only when every aggregate on that field declares a window, and it bounds
staleness by design. Optional `idle <duration>` drops members silent past
it, subtracting their contribution and retaining a tombstone. Without any
aggregate declaration, no companion is generated and no per-write push cost
is paid. Measured crossover on local workerd (50 members): maintained
aggregates win on latency once reads reach roughly one third of writes,
and lose on write-heavy workloads. Declare them for read-heavy fleets such
as dashboards, not for write-mostly streams.

Version 1 limits: query computation is O(members) per read; a member whose
storage is wiped and reuses the same instance name restarts its sequence
numbers (a boot-epoch mitigation is future work, documented in the audit).

### Area quorum

```still
actor Home {
  budget cpu 8ms;
  state lastSeen: Time = 0;
  area quorum 3;
  expect ping every 1m else alert after 10m escalate [owner];
  on ping -> state.lastSeen = now();
}
```

Requires a silence expectation in the same actor; without one the checker
warns and no companion is generated. Every fed event also records the
instance's last-seen time in a generated `AreaWatch` companion (in the
background, through `waitUntil`, throttled per instance in the Worker
isolate). When at least the quorum number of instances are simultaneously
silent past the expectation timeout, exactly one `area-outage` notification
is journaled and posted to the webhook. Query it through
`/area/<actor>/state` and `/area/<actor>/notifications`. This distinguishes
a neighbourhood blackout from a single dead device.

### Notifications and webhook delivery

Alerts, reminders, escalations, suspect notices, and log entries are
journaled in actor storage with monotonic `seq` numbers. Retention is
bounded (default 1,000 entries, oldest evicted). The `onNotify` hook in the
generated subclass can react in-process. Setting `STILL_WEBHOOK_URL` posts
each notification as JSON to your relay. Webhook delivery is durable and
at-least-once: successful posts advance a persisted cursor by `seq`;
failures stay pending and replay in order on the next wake, alarm, or
event. A crash between the POST and the cursor flush can redeliver, so
receivers should deduplicate on `seq`.

In the per-shape specialized backend, webhook delivery is fire-and-forget
(at-most-once, no durable replay cursor). That is a documented tradeoff of
that backend.

### `parse-due`

`parse-due` extracts an amount and a due date from payload text with
deterministic rules: currency amounts and labelled amounts, plus ISO dates,
`DD/MM/YYYY` dates, and English month-name dates. It requires state fields
named exactly `amount: Number` and `due: Time` (checker-enforced). The first
successful parse sets both fields. A later parse whose amount equals the
outstanding amount sets the condition field to `true` (proof closure). The
condition field is the first deadline expectation's `Bool` field, or a
state field named `paid` when the actor has no deadline expectation. A
mismatched amount changes nothing. When a
Workers AI binding and a neuron budget are configured, the adapter can fall
back to a model call for payloads the deterministic parser cannot handle,
charging estimated neurons before the call and caching results semantically.
Without the AI feature compiled in, only the deterministic parser runs.

### Time slicing (`slice`)

```still
on email(e) -> slice 100 run processLine;
```

`slice 100 run processLine` processes the payload's lines 100 at a time
through the named hook. The first chunk runs on the event; continuations
run from the actor alarm, so a job too large for one invocation completes
in budgeted chunks. Slice state is persisted, so it survives hibernation. A
`slice <name> complete (N items)` log notification fires at the end. A new
payload with a different hash supersedes an in-flight slice: the remainder
is dropped with a `slice <name> superseded: N items dropped` log
notification, never silently. Chunk sizes grow AIMD-style (times 1.25 per
completed chunk, capped at four times the requested size) and progress
checkpoints every 16 items on the Durable Object backend, bounding replay to
at most 16 items per chunk boundary.

The `via workflow` form delegates the whole payload to a generated
`<Actor>SliceWorkflow` (binding `<ACTOR>_SLICE`), where each chunk is one
persisted `step.do`. It must be the handler's only action. The event
response carries a `workflowId`, and progress is observed through
`GET /__workflow/<BINDING>/<id>`. Version 1 limitation: workflow completion
is not written back into actor state.

### Hooks (`run`, `customAction`, `onNotify`)

`run <name>` is the escape hatch for arbitrary logic. Implement it by
overriding `customAction(name, payload)` in the generated actor subclass:

```typescript
export class Worker extends StillActor {
  static readonly __stillConfig: ActorConfig = Worker_CONFIG;

  protected override async customAction(name: string, payload: string): Promise<void> {
    if (name !== "enqueue") return;
    await this.bindings.queue("JOBS").send(
      { instance: "worker", job: Number(payload) },
      { key: `job:${payload}` },
    );
  }
}
```

Hooks may be async. The adapter awaits returned promises before flushing
state and completing the request (through the engine's hook drain), and
serializes events and alarms per instance, so a slow hook delays later work
on that instance in arrival order. There is no timeout or concurrency cap
in the drain path: a hung hook pins the instance's chain until the platform
invocation limit intervenes. Use `this.engine.setField(...)` for
budget-counted state writes from hooks, and `this.engine.spendNeurons(n)`
before any AI call you make yourself.

Slice item hooks use the same override with the slice's hook name.
`onNotify(notification)` is called for every journaled notification in the
full backend, and notifications sent from `onNotify` through a queue get
the `notif:<seq>` auto-key described above.

**Generated-file workflow.** Builds regenerate `src/actors.ts`. Hook
implementations edited into that file are overwritten on the next build.
The supported workflow is `still build --hooks`: it writes a user-owned
`src/hooks.ts` once (listing the hooks the program declares) and
generates subclasses that delegate to it, so rebuilds preserve hook
code. `--hooks` applies to the full backend only. Without it, patching
generated files after each build (the repository e2e pattern) is the
fallback.

### Routes generated by a build

- `POST /<actor>/<instance>/event/<trigger>`: deliver an event. Body is
  payload text. `on email(e)` also fires from the Worker email handler,
  with the instance name taken from the recipient local part
  (`shop@domain` becomes instance `shop`).
- `POST /<actor>/<instance>/events`: batch delivery (full backend only).
  Body is `{"events":[{"trigger":"ping","payload":"..."}, ...]}` or a JSON
  array of event objects (`payload` optional, string when present). Events
  run in order inside one serialized unit of work — one RPC, one blob
  flush, one alarm sync — while per-event semantics (budgets, coalescing,
  notifications) stay identical to single-event delivery. Capped at 1,000
  events per request; the 8 MiB body cap applies and bodies above 256 KiB
  stream straight to the actor. Response is
  `{ok, results, notifications, count}` with HTTP 200 when every event
  succeeded and 429 when any was rejected. Malformed batches (bad JSON,
  non-array, invalid event shape, oversized) are rejected before any event
  runs: HTTP 400 for JSON/shape errors at the Worker, or
  `{ok:false, error, results:[], notifications:[], count:0}` from the actor.
- `GET /<actor>/<instance>/state`: current state including derived values,
  plus a `trace` field (null unless `STILL_COLD_TRACE` is enabled).
- `GET /<actor>/<instance>/stats`: engine counters (`logicalWrites`,
  `rejectedRequests`, `rejectedWrites`, `maxEventWallMs`, `slicesCompleted`,
  `coalesced`, `slicesSuperseded`), derived cache stats (`computations`,
  `cacheHits`), `nextAlarmAt`, `notificationSeq`, and today's budget
  counters (`budgets.requests|writes|neurons` as `{spent, limit}`, limit
  `-1` meaning unlimited).
- `GET /<actor>/<instance>/notifications?limit=100&offset=0&kind=alert`:
  paginated notification journal. Optional `kind` filters by notification
  kind (`alert`, `suspect`, `escalate`, `remind`, `log`) before pagination;
  without `kind` the route is unchanged.
- `GET /__health`: liveness response.
- `GET /area/<actor>/state` and `/area/<actor>/notifications`: area quorum
  companion, when declared.
- `GET /aggregate/<actor>/state`: aggregate companion, when declared.
- `POST|GET /__workflow/<BINDING>/<id>`: trigger or inspect a generated
  workflow instance, when a workflow binding is declared. These routes go
  through the same token gate when a token secret is set.

Actor and companion routes require `STILL_ACTOR_TOKEN` when that secret is
set (header `x-still-token` or `Authorization: Bearer`, constant-time
compare). Unset means open, intended for local development. Event bodies
over 8 MiB by `Content-Length` are rejected with `413` before dispatch; the
generated Worker also reads bodies through a capped collector. The batch
`/events` route, `/stats`, and the notification `kind` filter are provided
by the full backend; specialized backends (`--specialize*`) keep the
single-event routes, `/state`, and unfiltered `/notifications`.

### Checker errors and warnings

Errors include: duplicate actors, state fields, derived names, aggregates,
and binding names (including one name used for two binding kinds); unknown
references; type mismatches on assignment and initializers; ordering
comparison operands that are not `Number`/`Time`, equality operands of
mismatched categories, `&&`/`||`/`!` operands that are not `Bool`, boolean
expressions assigned to non-`Bool` fields or used in `derived` values;
`emit` targets with no handler in the actor and `emit` cycles; derived cycles
and non-numeric derived references; `mark` on a non-`Bool` field and
`now()` assignment to a non-`Time`/`Number` field; `parse-due` without
`amount: Number` and `due: Time`; a queue handler without a matching
`uses queue` declaration; a `via workflow` slice combined with other
actions; unfed silence expectations; non-positive intervals and timeouts;
a suspect timeout not shorter than the alert timeout; invalid phi threshold
ordering; deadline expectations whose condition is not `Bool` or whose
deadline is not `Time`; reminder offsets based on a field other than the
deadline field; and aggregate fields that do not exist or are not numeric.

Warnings include: CPU budgets above the 10 ms free-tier wall; alert timeouts
shorter than the expected interval; very low phi thresholds; division by a
literal zero; area quorum without a silence expectation; aggregate fields
never written; and the certificate conditions listed under budgets.

`still check --json` emits machine-readable diagnostics for editor
integration, including parse and lex errors, each carrying `severity`,
`message`, and (when known) `line`/`col`. Source errors that stop the CLI
before checking (a missing file, a directory path, a syntax error) also exit
non-zero with one positioned diagnostic rather than a stack trace. The build
command refuses to compile a program with checker errors.

### Runtime options that are not syntax

Some behavior is configured in TypeScript, not in `.still` sources:

- `EngineOptions.coalesceWindowMs`: identical trigger and payload events
  inside a window return the previous result with no budget spend and no
  duplicate writes or notifications. Default off.
- `EngineOptions.maxNotifications`: journal retention cap. Default 1,000.
- `STILL_WEBHOOK_URL`, `STILL_ACTOR_TOKEN`, `STILL_AI_MODEL`, and
  `STILL_COLD_TRACE`: environment variables read by the generated app and
  runtime.

### Specialized backends (build flags, not syntax)

The default build uses the full engine. Two opt-in flags emit smaller
generated backends for qualifying programs:

- `--specialize`: generated self-contained actor classes on the same
  storage format and semantics. Rejects programs using derived values,
  aggregates, area quorum, bindings, neuron budgets, deadline or phi
  expectations, queue handlers, `parse-due`, slicing, `emit` actions, or
  comparison/boolean assignments. Webhook dispatch
  is off unless `--specialize-webhook` is also passed.
- `--specialize --specialize-shape`: additionally requires at most one
  interval expectation per actor and no `run` actions. Uses a compact
  storage format (a single-row `main` object plus separate `notif:<seq>`
  journal rows) that intentionally differs from the shared blob format.
  Behavioral parity with the full engine is differential-tested; switching
  backends on existing storage is unsupported. Legacy in-row journals from
  earlier builds migrate idempotently to rows on first load.

Feature elimination flags `--no-ai` and `--no-bindings` remove the
corresponding runtime modules from full-backend bundles. `--no-auth`
removes the generated token gate. `--assets` adds a Workers Assets section
served for non-actor routes. `--app-name`, `--no-copy-runtime`,
`--hyperdrive-local`, and `--vectorize-remote` adjust generation as the CLI
help describes.

`--hooks` moves `run` hook implementations out of the generated files: the
build writes a user-owned `src/hooks.ts` once (`customAction(actor, name,
payload)`) and generates subclasses that delegate to it, so rebuilds no
longer discard hook code. It applies to the full backend only; requesting it
together with `--specialize` or `--specialize-shape` is a build error.

`--specialize-shape` implies `--specialize`; passing both is the same as
passing the per-shape flag alone.

### Explicit non-features

Still deliberately has no functions, loops, conditionals, modules, imports,
classes, or error-handling syntax. There is no stack capture across waits:
continuation state is explicit actor state plus the next alarm time. Error
handling in hooks is ordinary TypeScript at the hook boundary: thrown hook
errors reject the event path, abort queue batches, or surface as failed
units of work depending on the route, and the guides describe each case
where it matters. If a program needs general-purpose structure, write that
part in TypeScript hooks and keep the Still declaration for the waiting,
deadline, notification, and budget structure around it.
