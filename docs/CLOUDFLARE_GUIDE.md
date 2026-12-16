# Still on Cloudflare

Still programs run on Cloudflare Workers with Durable Objects. This guide
covers the generated app, bindings, state lifecycle, and operational
constraints from a user's point of view. The step-by-step production runbook
is [DEPLOY.md](DEPLOY.md); this guide explains what you are deploying and
why the checks in that runbook exist.

## What a build produces

`still build program.still -o app` generates a complete wrangler app:

- `src/index.ts`: the Worker entry point. Routes fetch requests, exposes
  the email and queue handlers, enforces the token gate and body cap, and
  dispatches to Durable Object stubs.
- `src/actors.ts`: one Durable Object class per actor, plus companion
  classes for declared features.
- `wrangler.jsonc`: Worker configuration with `main`, `minify: true`, and a
  `v1` migration creating SQLite-backed classes for every generated class.
- `runtime/`: compiled Still runtime modules.
- `cost-report.json` and `certificate.json`: build-time estimates and
  bounds. Read them before deploy; they are how Still surfaces quota risk.

Rebuild the app from `.still` source for every change. Do not hand-edit
generated files: put hook implementations in the user-owned
`src/hooks.ts` created by `still build --hooks`, which rebuilds never
overwrite.

## Bindings and placeholders

Declare platform resources in the actor with `uses`, and the compiler emits
the wrangler sections. Three identifier kinds are placeholders you must
replace after provisioning the real resources:

| Binding kind | Generated value | What to do |
|---|---|---|
| KV namespace | `REPLACE_WITH_KV_NAMESPACE_ID` | Create the namespace, paste its id |
| D1 database | `REPLACE_WITH_D1_DATABASE_ID` | Create the database, paste its id |
| Hyperdrive | `REPLACE_WITH_HYPERDRIVE_ID` | Create the config, paste its id |
| R2 bucket | Derived from the binding name | Acts on the named bucket; create it if missing |
| Queue | Lowercase binding name | Created from the declaration at deploy |
| Vectorize | Index name from the declaration | Create the index; see the local-dev note below |
| Analytics Engine | Binding only | No identifier to replace |
| Workflow | Generated class per binding | Override `run()` in the generated class |
| Service | Binding name | Point it at the target Worker |

`bash scripts/deploy-check.sh <appdir>` fails the preflight while any
`REPLACE_WITH_...` placeholder remains, and also checks authentication,
declared resources, secrets hygiene, and a deploy dry-run. Dry-run alone
does not validate identifiers, which is why the placeholder scan exists.

Queue naming deserves emphasis: generated queue names are the lowercase
binding names, and consumer routes are keyed by them. Renaming a queue only
in `wrangler.jsonc` silently unroutes messages (they are acknowledged with
no handler). Rename the binding in the `.still` source and rebuild.

Vectorize has no local simulation in wrangler. For local development bind
the account index remotely (`remote: true` on the binding, or the
`--vectorize-remote` build flag) with credentials available. The repository
documents a local probe result of `-2` (error) for the simulated path; treat
that as the known limitation it is, not as a program bug.

Hyperdrive in a Still hook exposes a connection string. Still does not
bundle a Postgres or MySQL driver. The current project decision excludes
Hyperdrive integration work from the roadmap; the binding declaration and
helper remain available if you supply your own client code in a hook.

## Routes and the request lifecycle

The generated Worker exposes these route families, all behind the token
gate when `STILL_ACTOR_TOKEN` is set:

| Route | Purpose |
|---|---|
| `POST /<actor>/<instance>/event/<trigger>` | Deliver an event; body is payload text |
| `POST /<actor>/<instance>/events` | Batch delivery (full backend): `{"events":[{"trigger":"ping","payload":"..."}]}` or a JSON array; one RPC, one serialized unit of work, max 1,000 events |
| `GET /<actor>/<instance>/state` | State plus derived values, plus cold trace when enabled |
| `GET /<actor>/<instance>/stats` | Engine counters, derived cache stats, next alarm, today's budget spend (full backend) |
| `GET /<actor>/<instance>/notifications` | Journal, paginated by `limit` and `offset`; optional `kind` filter (`alert`, `suspect`, `escalate`, `remind`, `log`) |
| `GET /__health` | Liveness probe |
| `GET /area/<actor>/state`, `/area/<actor>/notifications` | Area quorum companion (declared only) |
| `GET /aggregate/<actor>/state` | Aggregate companion (declared only) |
| `POST|GET /__workflow/<BINDING>/<id>` | Workflow trigger and inspection (declared only) |

The batch route, `/stats`, and the `kind` filter are emitted by the full
backend; specialized backends (`--specialize*`) keep the single-event
routes, `/state`, and unfiltered `/notifications`.

Email received by the Worker is forwarded to `on email` handlers using the
recipient local part as the instance name. Queue messages are routed to
`on queue` consumers using the `instance` field in the message body, or
`default`. Static assets are served when the app was built with `--assets`;
non-actor routes then fall back to the assets binding.

Every event body is capped at 8 MiB (`413` before dispatch). Responses are
JSON results such as `{"ok":true}` for accepted events. Budget rejections
return an error result rather than spending platform quota, which is the
behavior the declared budgets exist to produce (see the declaration reference
for which budgets are hard gates and which are advisory).

## State lifecycle

Each instance is a Durable Object with SQLite-backed storage. Work proceeds
in serialized units of work on a per-instance chain: one event or alarm at a
time, in arrival order. Between units the object may hibernate; all
continuation state (actor fields, expectation metadata, budget counters,
slice progress, notification journal and webhook cursor, aggregate pending
values, fx intents and seen-window) is persisted, so hibernation loses
nothing.

State and metadata writes are coalesced: in the full backend, `BlobKvStore`
buffers those keyspaces into one `blob:main` row per unit of work, while
journal entries and other keys are separate rows. The per-shape specialized
backend writes a compact `main` row plus separate `notif:<seq>` journal
rows. The two formats are intentionally different,
and switching backends on existing storage is unsupported. Plan backend
flags before first deploy, and treat a backend change as a fresh namespace.

Alarms are the scheduling mechanism. There is exactly one outstanding alarm
per instance, set for the next deadline across all expectations, slice
continuations, and retries. The platform delivers alarms at-least-once;
the engine evaluates from persisted state each time, so redelivery at the
same deadline is safe. A waiting actor costs no invocations while asleep.

## Notifications in production

Notifications journal inside the actor, then optionally POST to
`STILL_WEBHOOK_URL` as JSON. Delivery is at-least-once with in-order replay:
the cursor advances only after a successful POST, and pending entries
replay on the next wake. Build your relay to deduplicate on the monotonic
`seq` field, and alert on lag between the journal head and your relay's
last-processed `seq` if missed pages matter. Set `STILL_WEBHOOK_URL` with
`npx wrangler secret put` if the URL embeds credentials; never commit it.

The same at-least-once discipline applies to queue effects: intents are
journaled before sending and replayed after crashes, and consumers dedupe
by effect id inside a 1,024-entry seen-window. Handler processing is
effectively-once within that window for keyed sends. Long-after redeliveries
past the window can process again; design handlers to tolerate that, and
always send with a stable logical key from producer hooks.

## Authentication and secrets

When `STILL_ACTOR_TOKEN` is set, actor and companion routes require
`x-still-token: <secret>` or `Authorization: Bearer <secret>`, compared in
constant time. Unset means open access, which is for local development only.
Set the token with `wrangler secret put STILL_ACTOR_TOKEN`, as the deploy
runbook shows. The deploy preflight fails if a literal token value appears
in generated sources or config. Note the token gate is a shared secret for
your own callers; it is not a user-authentication system, and there is no
per-instance or per-user authorization in the generated Worker.

## Observability

- `npx wrangler dev` (local) and `npx wrangler tail` (deployed) show Worker
  logs and exceptions. During the Stage 8 diagnosis, tail capture before
  the first request identified a platform quota exception that HTTP status
  alone could not explain; capture logs before probing when a deployment
  misbehaves.
- `GET /<actor>/<instance>/state` returns a `trace` field. It is null
  unless `STILL_COLD_TRACE=1` is set, in which case it carries cold-stage
  marks (constructor to init, init to alarm sync, first event) that
  attribute startup cost. Leave tracing off in steady production; it exists
  for diagnosis.
- `GET /__health` distinguishes "Worker is routing" from "the Durable
  Object path works". In the Stage 5C incident, health returned 200 while
  Durable Object routes returned 500/1101, which localized the fault to the
  DO dispatch layer.
- The notification journal route is your audit trail for expectation
  behavior: alerts, escalations, suspect notices, reminders, and logs with
  sequence numbers and timestamps. `scripts/probe-journal-health.mjs`
  checks contiguity of that journal against a deployed or local app.

## Quota and budget operations

Declared budgets and platform quotas are different things, and operations
needs both views:

- Still budgets (`requests/day`, `writes/day`, `neurons`) are enforced by
  the runtime per instance and reject work cleanly when spent.
- Platform quotas (request volume, rows read and written, queue operations,
  workflow steps, AI neurons) are account-level. `still cert` computes
  worst-case per-day bounds under admitted-load assumptions, split into
  certified and conservative metrics, against free or paid plan limits.
  Run it with realistic instance counts before deploy, as
  `examples/fleet-watchdog.still` demonstrates.
- The Stage 8 incident showed the failure mode when platform quota refuses
  Durable Object requests outright: the Worker returns 500/1101 and the
  exception message names the free-tier request-volume limit, thrown at
  RPC dispatch before handler code runs. The account's quota state at that
  time blocked further production measurement. Check the account dashboard
  quota view before planning load tests, and treat a 1101 with health-200
  as a quota signal first (see [PHASE5_STAGE8_REPORT.md](PHASE5_STAGE8_REPORT.md)).

For production launches, size instance counts against the certificate,
declare finite budgets on every actor that accepts external events, and
keep the certificate output with the deployment record.

## Production checklist

1. Build from source; typecheck the generated app (`npx tsc -p
   tsconfig.json --noEmit`).
2. Run `node dist/src/cli.js cert <program> --instances '{...}'` with
   realistic counts and review the verdict and conditions.
3. Provision resources; replace every placeholder; run
   `bash scripts/deploy-check.sh <appdir>` until no `FAIL` remains.
4. Set `STILL_ACTOR_TOKEN` (and `STILL_WEBHOOK_URL` if used) via
   `wrangler secret put`.
5. Deploy; smoke test health, one event, state, and notifications; confirm
   the first alarm behavior on a short-timeout staging build if the
   production timeouts are long.
6. Watch `wrangler tail` during first traffic and the notification journal
   afterward. Keep instance counts within the certified bounds.

The runbook in [DEPLOY.md](DEPLOY.md) expands each step with exact commands,
including rollback. Production benchmarks and repeated canary deployments
on the project account require explicit owner approval per experiment; that
governance is a project rule recorded in the phase reports, and the scripts
enforce parts of it mechanically (for example the Stage 6 lifetime ledger in
`scripts/prod-bench.mjs` and the approval gate in
`scripts/diag-canary2.sh`).
