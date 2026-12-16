# Still Framework Specification (v1)

A Still app starts from a `.still` declaration file — **expectations with
budgets**: actors that wait for events, watch for silence and deadlines, and
run inside declared resource budgets. Still is a framework: you keep writing
TypeScript hooks for custom logic, and `still build file.still -o app`
checks the declarations and generates a Cloudflare Worker plus one Durable
Object class per actor. It is not a general-purpose language.

## Grammar

```
program     := actor+
actor       := "actor" IDENT "{" member* "}"
member      := budget | state | derived | on | expect | area | uses | aggregate
area        := "area" "quorum" NUMBER ";"?
uses        := "uses" binding ("," binding)* ";"?
binding     := ("kv"|"r2"|"d1"|"queue"|"analytics"|"vectorize"|"hyperdrive"|"workflow"|"service") IDENT ("dlq" IDENT)? ("remote")?
budget      := "budget" item ("," item)* ";"?
item        := "cpu" NUMBER "ms"
             | ("writes" | "requests") NUMBER ("/day")?
             | "neurons" NUMBER ("/day")?
state       := "state" IDENT ":" type ("=" literal)? ";"?
type        := "Time" | "Number" | "String" | "Bool"
derived     := "derived" IDENT ":" "Number" "=" expr ";"?
on          := "on" IDENT ("(" IDENT ")")? "->" action (";" action)* ";"?
action      := "state" "." IDENT ("=" expr | "+=" expr | "-=" expr)
             | "mark" IDENT
             | "parse-due"
             | "alert" STRING?
             | "log" STRING
             | "run" IDENT
             | "slice" NUMBER "run" IDENT
             | "emit" IDENT
expect      := "expect" IDENT "every" duration "else" silence ";"?
silence     := "alert" "after" duration escalate?
             | "suspect" "after" duration "alert" "after" duration escalate?
             | "suspect" "phi" NUM "alert" "phi" NUM escalate?
escalate    := "escalate" "[" IDENT ("," IDENT)* "]"
             | "expect" IDENT "by" IDENT "else" "remind" "[" offset ("," offset)* "]"
                 ("until" "proof" "(" proof-text ")")? ";"?
offset      := IDENT (("+" | "-") duration)?
expr        := or
or          := and ("||" and)*
and         := cmp ("&&" cmp)*
cmp         := add (cmpOp add)?
add         := term (("+" | "-") term)*
term        := unary (("*" | "/") unary)*
unary       := "!" unary | factor
factor      := NUMBER | STRING | "true" | "false" | duration
             | "now" "(" ")" | IDENT | "(" expr ")"
cmpOp       := "<" | "<=" | ">" | ">=" | "==" | "!="
duration    := NUMBER ("s" | "m" | "h" | "d")        // 10s, 1m, 2h, 3d
```

Comments: `// line` and `/* block */`. Trailing semicolons are optional.

## Semantics

### Actors
Each actor declaration becomes one Durable Object class. An *instance* is
named at runtime (`/home/kitchen/...` → the `kitchen` object). State lives in
the object's SQLite-backed storage; the engine caches it in memory per wake
(single-threaded, serialized events — the cache cannot go stale in-wake).

### State and derived values
`state` fields have types `Time` (epoch ms), `Number`, `String`, `Bool` with
zero defaults (`0`, `0`, `""`, `false`) or a literal initializer.
`derived` values are memoized computations over numeric state (Adapton-style):
they recompute only when a field they transitively depend on changes.
The checker rejects unknown refs, non-numeric refs, and reference cycles.

### Events (`on`)
Routes are generated per actor:

- `POST /<actor>/<instance>/event/<trigger>` with a text payload.
- `on email(e)` also fires from the Worker's email handler; the instance
  name is the recipient's local part (`shop@domain` → instance `shop`).
- Actions run in order on matching triggers:
  - `state.x = now()` / `state.x = <expr>` — budget-counted writes.
    Expressions use bare field names (`count + 1`), `now()`, durations
    (`5m`), and `+ - * /`; `state.x += e` and `state.x -= e` are sugar for
    `state.x = x + e` / `state.x = x - e`.
  - `mark paid` — sugar for `state.paid = true`.
  - `parse-due` — extract amount + due date from the payload text with
    deterministic rules (currency/labelled amounts; ISO, `DD/MM/YYYY`, and
    English month-name dates). If state fields `amount: Number` and
    `due: Time` exist: the first parse sets them; a later parse whose amount
    **equals** the outstanding amount sets the deadline condition field to
    `true` (proof closure). A mismatched amount changes nothing.
  - `alert "msg"` / `log "msg"` — journal a notification.
  - `run name` — escape hatch: calls the subclass `customAction(name, payload)`
    hook (override in generated code). Use `this.engine.setField(...)` for
    budget-counted state writes from custom logic.
  - `slice 100 run processLine` — time-slicing: the payload's lines are
    processed `chunk` items per invocation via the hook; continuations run
    from the actor alarm (persisted slice state survives hibernation), so a
    job too large for one 10ms invocation completes in budgeted chunks.
    A `slice <name> complete (N items)` log notification fires at the end.
    A new payload with a different hash supersedes an in-flight slice: the
    remainder is dropped with a `slice <name> superseded: N items dropped`
    log notification (never silently).
    Chunk sizes grow AIMD-style (×1.25 per completed chunk, cap 4×) on
    both backends; progress checkpoints every 16 items on the DO backend.
  - `slice 100 run processLine via workflow` — Workflows backend (must be
    the handler's only action): the adapter delegates the whole payload to
    a generated `<Actor>SliceWorkflow` (binding `<ACTOR>_SLICE`), where
    each chunk is one persisted `step.do` (completed chunks never re-run
    on resume) and per-item logic lives in the generated class's
    `processLine(item, hook)` override. The event response carries
    `workflowId`; completion is observed via `GET /__workflow/<BINDING>/<id>`.
    v1 limitation: completion is not written back into actor state.
    Bench parity (`scripts/slice-bench.mjs`, 10k items): DO backend
    29 invocations vs Workflows backend 29 steps.
  - `emit <trigger>` — dispatch another trigger of the same actor inline at
    this point in the action list, with the same invocation timestamp and
    payload. The emitted trigger feeds its own interval expectations and
    runs its handlers (which may `emit` further triggers). Emitted events
    do not charge an extra request; their writes and notifications count
    normally against budgets. The checker rejects an `emit` whose target
    has no handler in the actor and rejects emit cycles (the graph must be
    acyclic); the runtime also caps emit nesting at 64 for handcrafted
    configs. Specialized backends reject `emit`.
- **Comparisons and boolean logic.** Expressions support `<`, `<=`, `>`, `>=`,
  `==`, `!=`, `&&`, `||`, and unary `!`, producing a `Bool`. Ordering
  comparisons take numeric operands (`Number`/`Time`); `==`/`!=` also accept
  two `String`s or two `Bool`s. `&&`/`||` require `Bool` operands and
  short-circuit like JS; `!` negates a `Bool`. Precedence matches JS
  (`!` > `* /` > `+ -` > comparisons > `&&` > `||`); comparisons cannot be
  chained (`a < b < c` is a parse error). Boolean expressions are rejected in
  `derived` values (which stay numeric), and let handlers maintain flags:
  `state.hot = count >= 10 && now() <= deadline;` or
  `state.ready = mode == "live" && !paused;`. They are not branching syntax:
  actions still run unconditionally in order. Specialized backends reject
  comparison/boolean assignments.

### Expectations
- **Silence (interval):** `expect ping every 1m else alert after 10m escalate [owner]`.
  Every `ping` event resets the timer. If silence exceeds the timeout when
  the alarm fires, an `alert` notification (plus an `escalate` copy naming
  the targets) is journaled; it re-fires every timeout while silence persists.
  A never-seen event times out from actor creation.
  Two-stage forms fire a `suspect` notification first (same targets, lower
  severity — route it to a quiet channel/webhook): fixed
  (`suspect after 3m alert after 10m`) or **phi-accrual**
  (`suspect phi 1.0 alert phi 3.0`), where phi is computed from the last
  20 inter-arrival intervals (normal fit, std floored at 5% of mean).
  Phi mode needs ≥3 observed intervals (before that, the hard cap
  `every*10` applies as the alert timeout). Measured guidance at 1/min
  cadence (30d soak, `scripts/phi-soak.mjs`): phi(2,4) ≈ 31 false alerts
  with ~63s detection vs fixed-10m 0 false with ~565s detection.
- **Deadline:** `expect paid by due else remind [due-3d, due, due+7d] until proof(...)`.
  The condition field must be `Bool`, the `by` field `Time`. Each reminder
  fires once when its offset time passes, unless the condition became true.
- **One alarm, zero polling.** All expectations of an actor share a single
  Durable Object alarm set exactly at the next deadline (self-rearming;
  platform-guaranteed at-least-once with retries). There is no cron sweep.

### Budgets
`budget cpu 8ms, writes 60/day, requests 1500/day, neurons 200`

- `requests` / `writes`: enforced at runtime per UTC day (event rejected /
  state write rejected with an error result once the budget is spent).
  Counters flush with the same blob write as state (exact across wakes;
  no extra billed rows). Unspecified = unlimited. `cpu` is advisory
  (compile-time estimate + wall-clock log) — clocks freeze during sync
  execution on Workers, so it cannot be a hard gate.
- `neurons`: hard daily gate. The deterministic `parse-due` parser spends 0;
  if an `aiParse` fallback hook is configured (DO adapter option), its
  estimated cost is charged *before* the call and the event is rejected once
  the budget is spent. Custom hooks that call AI must charge via
  `engine.spendNeurons(n)` first.
- `cpu`: advisory. The compiler estimates per-event cost from an action
  cost table and warns above the 10ms free-tier wall; the runtime tracks
  max event wall-clock time and journals an approx-exceeded notice.
  (True CPU accounting is a platform counter; wall time is the honest
  local approximation.)

### Platform bindings (`uses`)
`uses kv CACHE, r2 FILES, d1 DB, queue JOBS, analytics METRICS, vectorize INDEX, hyperdrive PG, workflow MIGRATE;`
declares worker bindings (unioned across actors; duplicate names are
checker errors). The compiler emits the matching wrangler sections
(KV/D1/Hyperdrive ids are placeholders to replace before deploy;
Vectorize index and Queue names are provisioned from the declaration).
Inside hooks, access them via `this.bindings.kv("CACHE")`, `.r2("FILES")`,
(compiled out with `--no-bindings`; AI fallback compiled out with `--no-ai` — feature-eliminated adapter variants, −14.6% gzip measured on the sentinel demo)
`.d1("DB")`, `.queue("JOBS")`, `.analytics("METRICS")`, `.vectorize("INDEX")`
(upsert/query/getByIds/deleteByIds), `.hyperdrive("PG").connectionString`,
`.workflow("MIGRATE").create/get`, `.ai()`, `.secret(name)`,
`.service(name)`, `.cacheMatch/cachePut` — missing bindings fail fast.
Each `workflow` binding generates a `WorkflowEntrypoint` class (override
`run()` with your `step.do` steps) triggerable/inspectable (auth-gated) at
`POST|GET /__workflow/<BINDING>/<id>`. `--assets` builds add a Workers
Assets section (`public/`, ASSETS binding) served for non-actor routes.

### Queue consumers
`on queue(JOBS) -> <actions>` (requires `uses queue JOBS;` in the same
actor) handles messages from that queue: the generated Worker `queue()`
handler routes each message to the actor instance named by
`body.instance` (default `"default"`); the engine payload is
`JSON.stringify(body.body)` when a `body` field exists, else the whole
message body. Declared queues emit both producer and consumer wrangler
sections (`max_batch_size: 10`). Producer side: `this.bindings.queue("JOBS").send(...)`.
The generated queue name is the lowercase binding name and the generated
routes are keyed by it: renaming the queue in `wrangler.jsonc` without
renaming the binding in source silently unroutes messages (acked, no
handler runs) — rename the binding in the `.still` source instead.

#### Durable queue effects
In bindings-enabled builds, `bindings.queue("JOBS").send(body, {key})`
and `sendBatch(bodies, {keys})` are journaled before sending: the intent
(single row, writes-budget charged) is persisted, the message carries a
stable effect id (`__stillFx`, stripped before the handler sees the
payload), and done is marked after the platform send. A crash in between
replays the identical intent on the next wake/event/alarm — recovery is
O(pending), never re-executing producer logic. Generated consumers
dedupe by effect id (seen-window, default 1,024 ids, persisted in the
consumer blob so the mark commits atomically with handler state):
handler processing is **effectively-once within the window** for sends
carrying a stable logical key. Keys come from, in order: explicit
`{key}`; slice auto-key `slice:<hash>:<index>` for sends inside slice
hooks; notification auto-key `notif:<seq>` for sends inside `onNotify`.
Unkeyed sends are protected only within the call (crash replay + consumer
redelivery dedupe) — producer re-execution without a key can duplicate.
Delivery remains at-least-once (platform guarantee); exactly-once is
NOT claimed. After the seen-window slides, a redelivery processes again
(documented fallback). Messages produced outside Still carry no fx and
behave exactly as before. `--no-bindings` builds send unjournaled
(documented escape hatch). `__stillFx` is a reserved body field.
Failure semantics: a route returning `{ok:false}` (budget rejection)
settles that message with `retry()`; a thrown hook error aborts the batch
handler (whole-batch redelivery). After max retries (default 3) failed
messages move to the declared DLQ (`uses queue JOBS dlq JOBS_DLQ;`) —
proven locally: 2 failing messages → `dead=2` on the DLQ watcher actor.

### Authentication and payload limits (generated Worker)
If the `STILL_ACTOR_TOKEN` secret is set, every actor/area route requires
header `x-still-token: <secret>` or `Authorization: Bearer <secret>`
(constant-time compare); unset = open (local dev). Event bodies over
8 MiB (per `Content-Length`) are rejected with 413 before dispatch.

### Duplicate suppression (runtime option, not syntax)
`EngineOptions.coalesceWindowMs` makes identical trigger+payload events
inside a window return the previous result without budget spend or
duplicate writes/notifications.

### Area quorum (opt-in)
`area quorum 3;` inside an actor with a silence expectation generates a
companion `AreaWatch` Durable Object. Every fed event also records the
instance's last-seen time there (background, via `waitUntil`); when at
least `quorum` instances are simultaneously silent past the expectation
timeout, exactly one `area-outage` notification is journaled (and posted
to `STILL_WEBHOOK_URL`) — distinguishing a neighbourhood blackout from a
single dead device. Query via `/area/<actor>/state|notifications`.
Without the declaration, no companion is generated and no per-ping cost
is paid.

### Per-shape specialized backend (`--specialize --specialize-shape`)
For the narrowest qualifying subset — at most one interval expectation
per actor, no `run` actions/hooks, plus all `--specialize` restrictions
(`emit` actions and comparison assignments disqualify both specialized
backends) —
the compiler can emit a compact per-shape template (single-row `main`
storage object for state/budgets/alarm meta plus separate
`notif:<seq>` journal rows, constants folded, direct field access).
Behavioral parity with the full engine is differential-tested (state,
notifications, next-alarm identical over randomized traces); the
**storage format intentionally differs** from the shared blob format —
switching between backends on existing DO storage is unsupported.
Legacy in-row journals (pre-Phase-5 builds) migrate idempotently to
rows on first load. Webhook delivery in this backend is
fire-and-forget (at-most-once; no durable replay cursor). Measured:
minimal shape bundle 4.21KiB upload
(vs 19.15KiB generalized-specialized, 6.56KiB→4.32KiB semantics-
equivalent hand-written JS fleet), production Startup 1ms observed.

### Cross-actor aggregates (opt-in)
`aggregate <name>: Number = <op>(state.<field>) over area;` (op ∈
mean|sum|count|max|min) on actor `A` generates a singleton
`<A>AggregateWatch` companion. Every write to `<field>` (handlers and
`setField` hooks alike) allocates a per-member seq and an absolute
pending value in the member's blob (zero marginal storage rows), pushed
to the companion after the event; pushes replay on wake/event/alarm
until acked. The companion applies a delta only if its seq exceeds the
member's persisted watermark — duplicates and stale deliveries are
ignored, so application is exactly-once even though delivery is
at-least-once. Query `GET /aggregate/<actor>/state` (same auth gate)
returns per-field `{sum,count,mean,max,min,watermarks}` in one companion
read — no fan-out to member instances. Exactness: the answer lags only
by in-flight pushes and members crashed with unreplayed pending values;
watermarks make lag inspectable. Optional `every <dur>` coalesces the
field's push stream (only when every aggregate on that field declares a
window; bounded staleness by design). Optional `idle <dur>` drops
members silent past it (contribution subtracted, tombstone retained).
Without any `aggregate` declaration, no companion is generated and no
per-write cost is paid. Measured crossover (local workerd, N=50):
maintained aggregates win on latency once reads ≳ writes/3; they lose
on write-heavy workloads — declare them for read-heavy fleets
(dashboards, monitoring), not write-mostly streams. v1 limits: query
compute is O(members) per read; a wiped member storage reusing the same
instance name restarts its seq (boot-epoch mitigation is future work).

### Notifications
Alerts/reminders/logs are journaled in the actor's storage (bounded by a
retention cap, default 1,000 entries, oldest evicted). Delivery is via the
`onNotify` hook: set `STILL_WEBHOOK_URL` to POST each notification as JSON
to your relay (Telegram/Discord/etc.), or override `onNotify` in a subclass.
Webhook delivery is durable-but-at-least-once: successes advance a
blob-persisted cursor (by journal `seq`); failures stay pending and replay
in order on the next wake/alarm/event — a crash between POST and cursor
flush can redeliver, so receivers should dedupe on `seq`.

### Routes generated
- `POST /<actor>/<instance>/event/<trigger>`
- `POST /<actor>/<instance>/events` — batch delivery (full backend only):
  body is `{"events":[{"trigger":"ping","payload":"..."}, ...]}` or a JSON
  array of event objects (payload optional, must be a string). All events
  run in order inside one serialized unit of work (one RPC, one blob
  flush, one alarm sync); per-event semantics (budgets, coalescing,
  notifications) are identical to single-event delivery. Capped at 1,000
  events per request (8 MiB body cap, large bodies stream to the actor).
  Response: `{ok, results, notifications, count}`; HTTP 200 when every
  event succeeded, 429 when any was rejected (budget or error). Malformed
  batches are rejected with 400 before any event runs. Invalid event
  shapes return `{ok:false, error, results:[], notifications:[], count:0}`.
- `GET  /<actor>/<instance>/state` (includes derived values)
- `GET  /<actor>/<instance>/stats` — engine counters (`logicalWrites`,
  `rejectedRequests`, `rejectedWrites`, `maxEventWallMs`, `slicesCompleted`,
  `coalesced`, `slicesSuperseded`), derived cache stats, next alarm time,
  notification sequence and today's budget counters (`spent` / `limit`,
  limit `-1` = unlimited).
- `GET  /<actor>/<instance>/notifications?limit=100&offset=0&kind=alert` —
  paginated journal; optional `kind` filters by notification kind
  (`alert`, `suspect`, `escalate`, `remind`, `log`) before pagination.
  The `stats` and batch routes and the `kind` filter are full-backend
  features; specialized backends keep the single-event routes.

## Compilation
Source → lexer → AST → semantic checker → TypeScript codegen
(`src/actors.ts` config classes extending the runtime `StillActor`,
`src/index.ts` router, `wrangler.jsonc` with SQLite DO migrations) plus a
JSON cost report. The compiler is zero-dependency TypeScript; generated
apps copy the compiled runtime modules (`runtime/*.js` and `*.d.ts`) next
to the source.

## Safety properties (v1)
- Typed state + checker errors for dangling refs, cycles, type mismatches,
  unfed expectations, duplicate declarations.
- Memory-safe by construction: no manual memory, bounded notification
  journal, generator-free engine (no unbounded loops in user code),
  per-actor storage isolation.
- Budget enforcement makes quota exhaustion a clean rejection, not a
  platform 429 surprise.

## Explicit non-goals (v1)
A general-purpose language (functions, loops, modules — Still is a framework
whose declaration syntax covers actors only; use `run` hooks for arbitrary logic), stack capture across waits
(state is explicit, Penelope-style), Wasm kernels (tiny derived expressions
run faster as V8 JIT; see docs/COMPARISON.md), optional AI-backed parsing
as a neuron-gated adapter fallback (deterministic `parse-due` by default;
see Budgets).
