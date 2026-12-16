# Getting started with Still

This guide takes you from a clean checkout to a running local Still app. It
uses only commands that have been run against this repository. Production
deployment is outlined at the end and covered in detail by
[DEPLOY.md](DEPLOY.md); nothing here deploys anything.

## Prerequisites

- Node.js and npm. The repository is developed and verified on Node 22
  (v22.24.0) with npm 10. `package.json` has no `engines` field, so other
  versions are untested.
- Git, to clone or update the repository.
- For local development, nothing else. `wrangler dev --local` runs on
  workerd through the locally installed wrangler package. A Cloudflare
  account is only needed to deploy.

The compiler itself is zero-dependency TypeScript compiled into `dist/`.
Wrangler, TypeScript, and `@cloudflare/workers-types` are development
dependencies of this repository, and the generated app gets its own copies.

## Build the compiler

```bash
npm install
npm run build
```

`npm run build` runs `tsc -p tsconfig.json` and writes the compiler, CLI,
and runtime modules to `dist/`. The CLI entry point used throughout this
documentation is:

```bash
node dist/src/cli.js <command>
```

The three commands are `check`, `build`, and `cert`. Run the CLI with no
arguments to see its usage text.

Check the reference program:

```bash
node dist/src/cli.js check examples/sentinel.still
```

You should see a cost report (estimated events and writes per day, an
advisory CPU estimate per event) and a final line reporting two parsed
actors with zero errors and zero warnings.

## Your first program

Create a file `home.still`:

```still
actor Home {
  budget cpu 8ms, requests 1500/day;
  state lastSeen: Time = 0;

  on ping -> state.lastSeen = now();

  expect ping every 1m else alert after 10m escalate [owner];
}
```

Check and build it:

```bash
node dist/src/cli.js check home.still
node dist/src/cli.js build home.still -o my-app
```

`build` writes a deployable Cloudflare app into `my-app/`:

| Path | Contents |
|---|---|
| `src/actors.ts` | Generated Durable Object classes with embedded actor configuration. Do not treat this as hand-written source; rebuild instead (but see the hooks note below) |
| `src/index.ts` | Generated Worker: routing, auth gate, body cap, email and queue entry points |
| `wrangler.jsonc` | Worker name, `minify: true`, SQLite Durable Object migrations, and any declared platform bindings |
| `runtime/` | The compiled Still runtime modules copied next to the generated source |
| `cost-report.json` | Static cost estimates per actor |
| `certificate.json` | Worst-case per-day bounds under stated assumptions |
| `tsconfig.json`, `README.md` | Generated app scaffolding |

Expectations in this program: a ping should arrive roughly every minute. If
no ping arrives for ten minutes, the runtime journals an `alert`
notification and an `escalate` notification naming `owner`. The check output
for this exact program reports about 1,440 expected events per day (one per
minute), which matches the `requests 1500/day` budget you declared.

### A note on hooks and generated files

Plain Still syntax covers state updates, expectations, and the built-in
actions. Anything else (calling an API, sending a queue message, parsing a
custom payload) is an escape-hatch hook: the `run <name>` action calls a
`customAction(name, payload)` method that you implement in TypeScript in the
generated actor subclass. The repository e2e scripts add hooks by patching
the generated `src/actors.ts` after building.

Rebuilding regenerates `src/actors.ts`, so hook implementations edited
into that file are overwritten. The supported workflow is
`still build --hooks`: the first build writes a user-owned
`src/hooks.ts` with your hook signatures, generated subclasses delegate
to it, and rebuilds never touch that file. (The repository e2e scripts
patch generated files directly; that is test scaffolding, not the
recommended workflow.) The declaration reference documents the hook
contract.

## Run locally

Install the generated app's tooling and start the local server:

```bash
cd my-app
npm install            # the generated app ships a package.json (dev/deploy/typecheck)
npm run dev -- --local --port 8787 --ip 127.0.0.1
```

Leave that running and use a second terminal:

```bash
curl -s -X POST http://127.0.0.1:8787/home/kitchen/event/ping
curl -s http://127.0.0.1:8787/home/kitchen/state
curl -s http://127.0.0.1:8787/home/kitchen/notifications
```

The ping returns a JSON result with `ok: true`. The state route returns the
actor name, current state fields, and a `trace` field (null unless cold
tracing is enabled with the `STILL_COLD_TRACE` environment variable). The
notifications route returns an empty journal until an expectation fires.

`kitchen` in these URLs is the instance name. One actor type can have many
named instances, and each instance is a separate Durable Object with its own
state. The URL pattern is always `/<actor>/<instance>/...`.

### See an alarm fire quickly

The program above waits ten minutes. For a local smoke test, use the
checked-in short-timeout variant instead:

```bash
node dist/src/cli.js build examples/e2e.still -o my-app
# install dev tooling in my-app if you have not already, then:
npx wrangler dev --local --port 8787 --ip 127.0.0.1
```

```bash
curl -s -X POST http://127.0.0.1:8787/home/kitchen/event/ping
sleep 4
curl -s http://127.0.0.1:8787/home/kitchen/notifications
```

`examples/e2e.still` uses `every 1s` and `alert after 2s`, so within about
four seconds the journal contains an `alert` entry ("silence: no 'ping' for
2001ms") and an `escalate` entry for `owner`, followed by a repeated alert
if silence continues. That is the exact behavior `scripts/e2e.sh` verifies.

## Typecheck the generated app

Generated apps ship their own `tsconfig.json`. After installing the dev
tooling above, this should pass silently:

```bash
npx tsc -p tsconfig.json --noEmit
```

The repository's `npm run build:example` does the equivalent check for the
sentinel demo (`demo-app/`).

## Try the other examples

Every file in `examples/` passes `still check`. Each header comment states
what it demonstrates:

- `calc.still`: derived values that recompute only when their inputs change.
- `bulk.still` and `slice-workflow.still`: time-slicing a large payload into
  budgeted chunks, through the actor alarm or through Workflows.
- `queue.still`, `queue-dlq.still`, `durable-fx.still`: queue consumers,
  dead-letter queues, and durable (journaled) queue sends.
- `aggregate.still`, `fleet-watchdog.still`: cross-instance aggregates.
- `workflows-assets.still`: a workflow binding plus Workers Assets with no
  Hyperdrive, so the generated app boots locally without Postgres (this is
  what `scripts/e2e-workflows.sh` builds).
- `bindings.still`, `integrations.still`, and the `*-probe.still` files:
  platform bindings (KV, R2, D1, Queues, Analytics, Vectorize, Hyperdrive,
  Workflows, service bindings, Cache API).

Start with `sentinel.still`, then `calc.still`, then read the
[declaration reference](LANGUAGE_REFERENCE.md) alongside the source.

## Deploy outline

Deployment is a wrangler operation on the generated app. Still does not
deploy anything itself; `still build` only generates files.

1. Provision any declared platform resources (KV namespace, D1 database,
   Hyperdrive config) and replace the `REPLACE_WITH_...` placeholders in
   `wrangler.jsonc`. Local dev works with placeholders; deploy does not.
2. Run the preflight: `bash scripts/deploy-check.sh <appdir>` from the Still
   repository. It checks wrangler availability, authentication, placeholders,
   declared resources, secrets hygiene, and a deploy dry-run. Fix every
   `FAIL` before proceeding.
3. Set secrets with `npx wrangler secret put STILL_ACTOR_TOKEN` (and
   `STILL_WEBHOOK_URL` if you forward notifications). Never commit secret
   values into `wrangler.jsonc`.
4. Deploy with `npx wrangler deploy` inside the generated app directory.
5. Smoke test the deployed routes (health, one ping, state, notifications).

[DEPLOY.md](DEPLOY.md) is the full runbook with provisioning commands,
rollback notes, and troubleshooting. Read its dated status paragraph with
the audit note in [DOCUMENTATION_AUDIT.md](DOCUMENTATION_AUDIT.md): the
script and the procedure are current, the "blocked on credentials" status
line is not.

A separate caution from recent project history: the project account hit a
Durable Objects free-tier request-volume refusal during Stage 8 diagnosis,
with the platform exception captured by `wrangler tail`. Before planning
production load, check the account quota situation described in
[PHASE5_STAGE8_REPORT.md](PHASE5_STAGE8_REPORT.md). That incident is about
account quota state, not about program correctness, and it is why the
`cert` bounds and declared budgets matter operationally.

## Troubleshooting

**`node dist/src/cli.js` says the file does not exist.** Run `npm run build`
in the repository root first. The CLI runs from `dist/`, not from `src/`.

**`npx wrangler` fails inside the generated app.** Run `npm install` in the
app directory. `still build` writes a `package.json` pinning wrangler,
TypeScript and `@cloudflare/workers-types`, with `dev`, `deploy` and
`typecheck` scripts; it does not vendor or install them itself.

**Routes return `401`.** `STILL_ACTOR_TOKEN` is set in this environment
(locally through wrangler vars or a `.dev.vars` file), so actor routes
require the `x-still-token` header or a Bearer token. Unset it for open
local development, or pass the token header.

**Event posts return `413`.** The generated Worker rejects event bodies
over 8 MiB before dispatch. Send smaller payloads, or process large inputs
in slices (see the declaration reference on `slice`).

**Notifications stay empty.** The alarm fires at the deadline, not before.
For `sentinel.still` that is ten minutes of silence. Use `examples/e2e.still`
(two-second timeout) to see the mechanism locally. Also check that the
watched event actually fired at least once or that the actor was created:
a never-seen event alerts from actor creation time.

**`wrangler deploy --dry-run` prints placeholders or warns about ids.**
KV, D1, and Hyperdrive identifiers in generated config are literal
`REPLACE_WITH_...` placeholders until you provision resources. Dry-run
succeeds locally; a real deploy needs real ids. `scripts/deploy-check.sh`
reports replacements you missed.

**Vectorize queries fail locally.** Vectorize has no local simulation in
wrangler. Bind the account index with `remote: true` in the binding
declaration (or the `--vectorize-remote` build flag) and authenticate, or
test that path only in production. The repository documents this as a local
limitation, not a Still bug.

**`--specialize` refuses to build.** Specialization only accepts a
qualifying subset of programs (no derived values, bindings, parse-due,
deadline expectations, and so on). The error lists every reason. Either
build with the full backend (the default) or simplify the program. Do not
mix backends on existing storage; see the architecture guide.

**A rebuild erased my hook code.** Hook implementations inside generated
`src/actors.ts` are overwritten by rebuilds. Move them to the user-owned
file: build with `still build --hooks` and implement
`customAction` in `src/hooks.ts`, which rebuilds never overwrite.

**Tests or verify fail on a clean tree.** Note the Node version, then run
`npm test` and `bash scripts/verify.sh` and read the first failure. The
suite is verified on Node 22. If you changed code, `comparison-results.json`
may be rewritten by benchmark scripts; that file is generated output, not
source.

## Next steps

- [Declaration reference](LANGUAGE_REFERENCE.md): the full declaration syntax and semantics.
- [Architecture](ARCHITECTURE.md): what the compiler generates and how the
  runtime executes it.
- [Cloudflare guide](CLOUDFLARE_GUIDE.md): bindings, lifecycle, and
  production considerations.
- [Developer guide](DEVELOPER_GUIDE.md): working on Still itself.
