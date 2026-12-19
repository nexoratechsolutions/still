<p align="center">
  <img src="assets/logo.svg" alt="Still: a framework of expectations and budgets for Cloudflare Workers" width="960">
</p>

<p align="center">
  <a href="package.json"><img src="https://img.shields.io/badge/version-0.1.0-0F766E?style=flat-square" alt="Version 0.1.0"></a>
  <img src="https://img.shields.io/badge/tests-273%20passing-15803D?style=flat-square" alt="273 tests passing">
  <img src="https://img.shields.io/badge/verify.sh-passing-15803D?style=flat-square" alt="verify.sh passing">
  <img src="https://img.shields.io/badge/license-MIT-2563EB?style=flat-square" alt="License MIT">
  <img src="https://img.shields.io/badge/node-22-0B1220?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node 22">
  <img src="https://img.shields.io/badge/Cloudflare-Workers-F97316?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#the-framework">Framework</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="#project-status">Status</a> ·
  <a href="#contributing">Contributing</a>
</p>

---

**Still** is a small framework for stateful applications on Cloudflare Workers.
You declare actors that wait, deadlines that must not stay silent, and the
resources each actor may spend in a `.still` file; you keep writing TypeScript
hooks for custom logic. The framework checks the declarations, generates the
Worker and its Durable Objects, arms one self-rearming alarm at the next
deadline, journals every notification and queue effect, and enforces your
budgets at runtime. It is a framework with a small declaration syntax — not a
new general-purpose language to write your whole app in.

No polling loops. No cron sweeps. Nothing billed while an actor hibernates.

```still
actor Home {
  budget cpu 8ms, requests 1500/day;
  state lastSeen: Time = 0;

  on ping -> state.lastSeen = now();

  expect ping every 1m else alert after 10m escalate [owner];
}
```

That is a working heartbeat watchdog. The `budget` line is enforced per UTC
day at runtime, not printed. The `expect` line becomes one alarm, re-armed
as pings arrive. Ten minutes of silence journals an `alert`, then an
`escalate` for `owner`, and keeps firing while the silence persists.

## Why Still

Stateful backend programs spend most of their life waiting, and the waiting is
where they break. Written by hand on Workers, a single deadline watch means a
timer, persisted state, a re-arming loop, quota counters, a notification path
and crash recovery between each step. Six concerns, none of them the thing you
wanted to build.

Still is a framework, not a language you write your whole app in. Its
declaration syntax has no user functions, loops or modules; arbitrary logic
goes into TypeScript hooks in the generated app. That narrowness is the
point: the framework's checker can verify that every expectation is fed by a
handler, that deadline fields are typed, that derived values cannot cycle,
and that the declared budgets are finite before you deploy. You adopt the
framework inside a normal TypeScript Workers app; you do not leave
JavaScript behind.

| Concern | In Still | Hand-written on Workers |
|:--|:--|:--|
| **Silence and deadlines** | `expect` lines, checked by the compiler | Alarm plumbing you write, re-arm and debug yourself |
| **Scheduling** | One alarm at the next deadline, zero polling | Cron sweeps or per-feature `setAlarm` logic |
| **Budgets** | Declared in source, enforced at runtime, bounded by `still cert` | Counters nobody writes until the quota fails |
| **Notifications** | Journaled with sequence numbers, durable replay | Ad hoc `fetch` with no replay discipline |
| **Queue effects** | Journaled before send, replayed after crashes, deduped | Outbox and dedupe built by hand, usually late |
| **Fleet aggregates** | One declaration maintains the value in a companion object | Per-query fan-out, or a hand-built push system |
| **Area outages** | `area quorum 3;` separates one dead device from a blackout | Custom companion logic, if anyone builds it |
| **Unused features** | Compiled out of the bundle when not declared | Paid for in every bundle and every request |

## Quick start

Node.js 22+ and npm are required. A Cloudflare account is only needed to deploy,
never to run locally.

**Install from npm**

The package is `still-lang`; the CLI binary is `still`.

```bash
npm install still-lang          # local install: use `npx still ...`
# or: npm install -g still-lang # global install: use `still ...`
```

**From source**

```bash
npm install
npm run build
```

From source, invoke the CLI as `node dist/src/cli.js` (or `npm link` to get
the `still` binary). The examples below use `still`; prefix with `npx` for a
local npm install, or use `node dist/src/cli.js` from a source checkout.

**Check a program.** Parsing, semantic checks and a cost report:

```bash
still check examples/sentinel.still
```

**Generate an app and run it locally**

```bash
still build examples/e2e.still -o my-app
cd my-app
npm install     # the generated package.json pins wrangler and worker types
npm run dev -- --local --port 8787 --ip 127.0.0.1
```

**Send an event.** In a second terminal:

```bash
curl -s -X POST http://127.0.0.1:8787/home/kitchen/event/ping
curl -s http://127.0.0.1:8787/home/kitchen/state
sleep 4
curl -s http://127.0.0.1:8787/home/kitchen/notifications
```

The ping returns `200`. A few seconds later the notifications route shows the
`alert` and `escalate` entries from the two-second silence timeout. Swap in
`examples/sentinel.still` for the real one-minute and ten-minute cadences.

**Generated routes**

| Route | Purpose |
|:--|:--|
| `POST /<actor>/<instance>/event/<trigger>` | Deliver an event |
| `POST /<actor>/<instance>/events` | Batch-deliver many events in one RPC and one storage flush |
| `GET /<actor>/<instance>/state` | Actor state, including derived values |
| `GET /<actor>/<instance>/stats` | Engine counters, budget spend, next alarm, derived cache stats |
| `GET /<actor>/<instance>/notifications` | The notification journal (`?limit=&offset=&kind=`) |
| `GET /__health` | Liveness probe |
| `/area/<actor>/...`, `/aggregate/<actor>/state`, `/__workflow/<BINDING>/<id>` | Companions, only when declared |

**Before deploying**

```bash
bash scripts/deploy-check.sh my-app   # from the Still repo root
npx wrangler secret put STILL_ACTOR_TOKEN
npx wrangler deploy                   # inside my-app, after replacing placeholders
```

Estimate quota before you ship:

```bash
still cert examples/sentinel.still --instances '{"Home":10,"Invoice":10}'
```

Full procedure, provisioning and rollback: [docs/DEPLOY.md](docs/DEPLOY.md).

## The framework

A short tour of the declaration file, in the order you would reach for it.

### Expectations, not timers

```still
actor Invoice {
  budget cpu 8ms, neurons 200, writes 60/day;
  state amount: Number = 0;
  state due: Time = 0;
  state paid: Bool = false;

  on email(e) -> parse-due;

  expect paid by due else remind [due-3d, due, due+7d] until proof(receipt matches amount);
}
```

Deadlines are absolute times and can be relative to a field (`due-3d`). The
watch closes only when proof arrives, so reminders cannot stop at the first
receipt that does not match. This is the `Invoice` actor from the reference
program, [`examples/sentinel.still`](examples/sentinel.still).

### Budgets, exact across wakes

```still
budget cpu 8ms, writes 100000/day, requests 1500/day, neurons 200;
```

Request, write and neuron budgets are hard gates. Counters are persisted with
state, so they are exact across wakes, and a spent budget rejects the event
with an error result instead of consuming platform quota. `cpu` is advisory,
because Workers clocks freeze during synchronous execution; the checker warns
above the 10 ms wall. `still cert` turns the declarations into worst-case daily
bounds for a named plan.

### Slicing, for payloads larger than one invocation

```still
actor Bulk {
  budget cpu 8ms;
  on email(e) -> slice 100 run processLine;
}
```

The first chunk runs on the event; continuations run on the actor's own alarm,
100 lines at a time, so no invocation risks the CPU wall. Add `via workflow`
and the same slicing compiles to Workflows `step.do` chunks instead.

### Durable effects, journaled before send

```still
actor Producer {
  budget cpu 8ms, writes 100000/day;
  uses queue JOBS;

  on ping -> run enqueue;
}
```

A send from a hook is journaled before it leaves, replayed identically after a
crash, and deduped by effect id on the consumer side. Effectively once within a
bounded window, with that window written down and testable.

### Aggregates, maintained instead of fanned out

```still
actor Climate {
  budget cpu 8ms, writes 100000/day;
  state tempC: Number = 200;

  on reading -> state.tempC = tempC + 1;

  aggregate avgTemp: Number = mean(state.tempC) over area;
  aggregate peakTemp: Number = max(state.tempC) over area every 5s;
}
```

The generated companion maintains the fleet value incrementally, so
`GET /aggregate/climate/state` is one read instead of fifty. Watermarks expose
lag, so exactness is inspectable rather than assumed.

### Derived values, recomputed on change

```still
actor Calc {
  budget cpu 8ms;
  state price: Number = 10;
  state qty: Number = 2;
  state other: Number = 99;

  derived total: Number = price * qty + 1;
  derived grand: Number = total + 5;

  on ping -> state.other = 1;
  on tick -> state.price = 20;
}
```

`ping` does not recompute anything, and `tick` recomputes only the chain that
depends on `price`. A derived value cannot reference a string or boolean
field, and reference cycles are rejected at check time.

### Internal events and threshold flags

```still
actor Pipeline {
  budget cpu 8ms, writes 50000/day, requests 2000/day;
  state processed: Number = 0;
  state hot: Bool = false;
  state lastBeat: Time = 0;

  on order -> state.processed += 1; emit audit; emit heartbeat;
  on audit -> state.hot = processed >= 3;
  on heartbeat -> state.lastBeat = now();

  expect heartbeat every 1m else alert after 10m escalate [oncall];
}
```

`emit` runs another trigger's handlers inline with the same payload and
timestamp; the emitted trigger also feeds its own silence expectation, so a
handler chain can keep a watchdog alive without an extra request charge.
The checker rejects unknown targets and emit cycles. Comparisons
(`<`, `<=`, `>`, `>=`, `==`, `!=`) and boolean operators (`&&`, `||`, `!`)
produce `Bool` values, with JS precedence and short-circuiting; equality also
works on `String` and `Bool` fields, so thresholds, mode checks, and deadline
flags are computed without a hook. Handlers still run in order with no
branching syntax.

### Declared bindings, no hidden access

```still
actor Worker {
  budget cpu 8ms;
  uses kv CACHE, r2 FILES, d1 DB, queue JOBS, analytics METRICS;
  state seen: Number = 0;

  on ping -> state.seen = seen + 1;
  on email(e) -> run ingest;
}
```

What an actor may touch is in the source, so it can be reviewed, compiled into
`wrangler` config and bounded by a cost certificate. Hooks reach the same
declarations through `this.bindings.kv("CACHE")` and friends.

## How it works

<p align="center">
  <img src="assets/pipeline.svg" alt="A .still program is checked, compiled to a Worker and Durable Objects, and runs on one self-rearming alarm" width="940">
</p>

<p align="center">
  <img src="assets/architecture.svg" alt="Runtime shape: one Durable Object per actor, with the generated Worker, companions and bindings around it" width="940">
</p>

The compiler is deliberately small. It targets TypeScript and lets V8 do the
execution rather than shipping a virtual machine. Continuation state is
explicit, actor state plus the next alarm time, which is what makes
hibernation safe and the engine testable without a platform.

For programs in a qualifying subset, `--specialize` and `--specialize-shape`
emit compact backends with no generic engine. Semantics are identical and
differentially tested against the full engine. See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Benchmarks

Every number carries a rig label, and rigs are never pooled. `[DET]` is
deterministic build output, `[LOCAL-NODE]` is an in-process measurement,
`[LOCAL-WORKERD]` is local workerd over loopback, `[PROD]` is the project
Cloudflare account. Comparative runs run a differential gate first: the Still
program and its semantics-equivalent JavaScript twin must produce identical
state and notifications, then paired ABBA trials with intervals and sign
counts, with every sample retained.

<p align="center">
  <img src="assets/perf-parity.svg" alt="Ping latency parity with the equivalent JavaScript twin, plus structural counts: 3 alarms versus 43,200 cron polls, and 0 duplicates at the crash boundary" width="960">
</p>

<p align="center">
  <img src="assets/perf-wins.svg" alt="Measured wins: 80x fewer aggregate reads, 97 percent less durable send CPU at cap, 85 percent smaller fxSeen, 28 percent smaller minimal build, 160x faster alarm path, and zero bytes of unused aggregate and area code" width="960">
</p>

<p align="center">
  <img src="assets/perf-bundle.svg" alt="Bundle upload and gzip sizes: per-shape minimal 4.17 KiB, JS twin 6.13 KiB, specialized minimal 6.46 KiB, minimal full backend 40.23 KiB, sentinel 48.79 KiB" width="960">
</p>

### Against an equivalent JavaScript twin

| Measure | Result | Rig |
|:--|:--|:--|
| Ping latency, median | Parity within noise, 8.82 ms vs 8.95 ms (paired delta −0.075 ms, CI includes 0) | `[LOCAL-WORKERD]` paired ABBA |
| Storage operations per ping | 1 put per event and 226.4 bytes on both sides | `[LOCAL-NODE]` counting rig |
| In-process CPU | Parity within noise (2.753 vs 2.757 µs/op; paired delta −0.028 µs/op, CI includes 0) | `[LOCAL-NODE]`, latest fair session |
| Local dev cold start | Boot and worker root identical. Full backend first ping +1.9 to +3.1 ms; per-shape backend at parity (−1.94 ms paired, CI includes 0) | `[LOCAL-WORKERD]`, 8+6+7 rounds |
| Per-shape Home bundle | Parity: 6.25 vs 6.13 KiB upload (+2.0%), 2.57 vs 2.56 KiB gzip; most of the delta is legacy journal migration | `[DET]` |
| Retained memory | Flat in both arms, Still +3.4% (about 167 KiB) | `[LOCAL-NODE]`, 3 runs per arm |
| Full-backend in-process CPU | Faster than the twin: 4.21–4.29 vs 4.62–4.66 µs/op (7/7 reps faster in each of three runs, about 8% faster) | `[LOCAL-NODE]`, `scripts/bench-full-vs-twin.mjs` |

### Structural savings

These compare Still's semantics with common hand-rolled patterns, not with a
skilled human implementation.

| Scenario | Still | Naive approach |
|:--|:--|:--|
| 30-day deadline watch | 3 alarm invocations, one per reminder schedule | 43,200 per-minute cron polls |
| Crash at the queue-send boundary, N=48 | 0 duplicates, 0 lost | 48 duplicates |
| Aggregate reads across 50 members | 499 RPCs, maintained incrementally | 40,000 RPCs of per-query fan-out |
| Multi-actor specialized build | Marginal cost per extra actor down 38 to 58% | Flat, no sharing |

### Bundle sizes `[DET]`

| Program | Upload | Gzip |
|:--|--:|--:|
| Sentinel reference program, full backend with AI | 48.79 KiB | 14.95 KiB |
| Minimal program, full backend | 40.23 KiB | 12.18 KiB |
| Minimal program with `--specialize` | 6.46 KiB | 2.63 KiB |
| Minimal program with `--specialize --specialize-shape` | 4.17 KiB | 1.90 KiB |
| Home-shape program with `--specialize --specialize-shape` | 6.25 KiB | 2.57 KiB |
| Equivalent hand-written JavaScript twin, Home shape | 6.13 KiB | 2.56 KiB |

### Wins over Still's own earlier baselines

| Change | Before | After | Rig |
|:--|--:|--:|:--|
| Durable fx send CPU at the 1,024 entry cap | about 1,140 µs/op | about 35 µs/op (-97%) | `[LOCAL-NODE]` |
| fxSeen serialized size at cap | 61,449 B | 9,283 B (-85%) | `[DET]` |
| Alarm workload, journal moved out of the hot row | 1,058.6 µs/op | 6.603 µs/op | `[LOCAL-NODE]` |
| 15-node derived chain, ping + getState recompute | 15.6 µs/op | ~6.2 µs/op (-60%) | `[LOCAL-NODE]` |
| Frontend on a 120-actor program (tokenize / parse) | 1.43 / 2.12 ms | 0.68 / 0.99 ms (~2x) | `[LOCAL-NODE]` |
| Sentinel upload, after dropping Node polyfills | 51.64 KiB | 39.00 KiB | `[DET]` |
| Multi-actor specialized marginal cost | baseline | down 38 to 58% | `[DET]` |

Read the section the way the project intends it. Still's wins are structural:
eliminated polling, journaled effects, maintained aggregates and checked
budgets. Against a competent equivalent JavaScript implementation, latency is
parity, and the full-runtime bundle is the larger of the two.

Methodology, negative results, production history and every caveat:
[docs/PERFORMANCE_AND_LIMITATIONS.md](docs/PERFORMANCE_AND_LIMITATIONS.md).
Reproduce the deterministic gate:

```bash
node scripts/perf-gate.mjs
```

## Examples

Every program in [`examples/`](examples/) passes `still check`. Each file's
header comment states what it demonstrates.

| Example | Shows |
|:--|:--|
| [`sentinel.still`](examples/sentinel.still) | Heartbeat silence watch plus invoice deadline with proof closure |
| [`calc.still`](examples/calc.still) | Derived values that recompute only when inputs change |
| [`pipeline.still`](examples/pipeline.still) | `emit` chaining, comparison/boolean flags, and a silence watch fed by an emitted event |
| [`bulk.still`](examples/bulk.still) | Time-slicing a large payload into budgeted chunks |
| [`slice-workflow.still`](examples/slice-workflow.still) | The same slicing delegated to Workflows steps |
| [`queue.still`](examples/queue.still) | Queue consumer routed to actor instances |
| [`queue-dlq.still`](examples/queue-dlq.still) | Dead-letter queue after retries |
| [`durable-fx.still`](examples/durable-fx.still) | Journaled queue sends with effectively-once processing |
| [`aggregate.still`](examples/aggregate.still) | Fleet-wide aggregates without per-query fan-out |
| [`fleet-watchdog.still`](examples/fleet-watchdog.still) | Expectations, aggregates and durable sends in one app |
| [`bindings.still`](examples/bindings.still) | KV, R2, D1, Queues and Analytics declarations |
| [`integrations.still`](examples/integrations.still) | Vectorize, Hyperdrive, Workflows and service bindings |

## Verification

```bash
npm test                 # 273 tests: framework, engine, backends, differentials
bash scripts/verify.sh   # full local gate: fuzz, soaks, workerd e2e, perf gate
```

`verify.sh` builds and typechecks generated apps, runs 20,000 fuzz mutations,
a 30-day soak with 1.9M simulated events, local workerd end-to-end suites for
alarms, area quorum, auth, slicing, queues, durable effects, aggregates and
specialization, then the deterministic performance gate. All of it local.
Production benchmarks have separate approval and separate scripts.

Editor support, grammar and snippets, lives in [`editors/vscode/`](editors/vscode/).
Install it from the folder; no marketplace package is published from this repo.

## Project status

Version 0.1.0, under active development. The core framework (checker, compiler, runtime),
specialized backends, cost certificates and local verification suite are
implemented and tested. A sentinel deployment has run on the project account.

What Still does not do, stated plainly:

- Not a faster JavaScript overall: in-process event CPU is at parity (per-shape backend) or about 8% faster (full backend) in the local Node rig, and workerd latency against an equivalent twin is parity.
- The full-runtime bundle is larger than a minimal hand-written object.
  Specialized backends exist for qualifying programs.
- `cpu` budgets are advisory, since Workers clocks freeze during synchronous
  execution. Request, write and neuron budgets are hard gates.
- Durable queue effects are effectively once within bounded windows, never
  exactly-once delivery.
- Hook implementations edited into generated files are overwritten on rebuild.
  Build with `--hooks` to keep them in a user-owned `src/hooks.ts` that
  rebuilds never touch.
- Switching backends on existing storage is unsupported.
- Production performance is unrefreshed since Phase 3 parity. The current rerun
  is blocked on account quota headroom, see
  [docs/PHASE5_STAGE8_REPORT.md](docs/PHASE5_STAGE8_REPORT.md).
- A memory advantage over JavaScript is unproven and not claimed.

Hyperdrive integration is excluded by owner decision. There is no dated
roadmap; next candidates are measurement-driven and listed in
[docs/STATUS_AND_ROADMAP.md](docs/STATUS_AND_ROADMAP.md).

## Documentation

The short path, starting from [docs/INDEX.md](docs/INDEX.md):

| Guide | Covers |
|:--|:--|
| [Getting started](docs/GETTING_STARTED.md) | Install, first program, local run, troubleshooting |
| [Declaration reference](docs/LANGUAGE_REFERENCE.md) | Every construct, checked against the parser and checker |
| [SPEC.md](SPEC.md) | Formal grammar and semantics |
| [Architecture](docs/ARCHITECTURE.md) | Compiler pipeline, runtime, storage, alarms, backends |
| [Cloudflare guide](docs/CLOUDFLARE_GUIDE.md) | Bindings, lifecycle, observability, production checklist |
| [Performance and limitations](docs/PERFORMANCE_AND_LIMITATIONS.md) | Methodology, results, negative results |
| [Design and positioning](docs/DESIGN_AND_POSITIONING.md) | Why Still exists, and the honest answer to "why not TypeScript" |
| [Developer guide](docs/DEVELOPER_GUIDE.md) | Repo layout, tests, adding a framework feature |
| [Progress log](docs/PROGRESS.md) | The dated engineering record, Phase 1 to today |

Phase reports, prototypes and research notes are preserved under `docs/` on
purpose, including the optimizations that were measured, found wanting, and
reverted. A framework about budgets keeps receipts.

## Paste this into your agent

```text
Read https://github.com/nexoratechsolutions/still first, then read README.md, docs/INDEX.md, docs/ARCHITECTURE.md, docs/LANGUAGE_REFERENCE.md, docs/DEVELOPER_GUIDE.md, SPEC.md, and examples/ to understand Still, and run npm test and bash scripts/verify.sh to verify changes.
```

## Contributing

```bash
npm run build
npm test
node dist/src/cli.js check examples/sentinel.still
bash scripts/verify.sh
```

Add framework features with parser, checker, compiler, engine, test, example and
documentation coverage in one change. Measure performance changes before and
after on a labeled rig, and keep the negative results. Production deployments
and benchmarks require explicit owner approval for the exact scope.

## License

MIT © Nexoratech Solutions, see [`LICENSE`](LICENSE) and [`package.json`](package.json).

<p align="center">
  <sub>Still is built for programs that are mostly silence and deadlines.</sub>
</p>
