# Still — integrations: Queues, Vectorize, Hyperdrive, DO RPC vs current Cloudflare docs

Date: 2026-12-12. Scope: the Cloudflare platform bindings Still generates
today (`uses kv|r2|d1|queue|analytics|vectorize|hyperdrive|workflow`,
[SPEC.md](../SPEC.md) §Platform bindings / §Queue consumers) — judged against
current primary Cloudflare documentation. Companion to
[RESEARCH-2.md](RESEARCH-2.md) §2 (RPC vs fetch, gates in general), which this
document extends with queue/Vectorize/Hyperdrive specifics and the mapping
onto Still's generated code.

## Evidence tags

| Tag | Meaning |
|---|---|
| `[DOC]` | Primary Cloudflare documentation fetched for this document (URL given inline). |
| `[3P]` | Local Still evidence: source lines, tests, e2e scripts/logs in this repo. |
| `[DOC — absence]` | Searched the fetched primary pages; the claim is *not* documented there. |

## Headline verdicts

| Area | Still today | Headline gap |
|---|---|---|
| **Queues** | Sequential `await handleStillEvent` per message; result discarded (`src/compiler.ts:481-492`) | **Yes — `{ok:false}` (budget) messages are ack-dropped.** A normally-returning `queue()` handler acks the whole batch `[DOC]`, so budget-rejected jobs vanish silently: no retry, no DLQ. A *throwing* handler does the opposite damage: whole-batch redelivery re-applies already-processed messages. |
| **Vectorize** | Binding emitted as `{binding, index_name}` only (`src/compiler.ts:546-548`); helper defaults `topK: 10` (`src/runtime/bindings.ts:256`) | No local simulation exists `[DOC]` and Still emits no `remote: true`, so local dev gets the "not supported" warning and a dead binding `[3P: e2e-vec-wrangler.log:21,30]`. SPEC's "provisioned from the declaration" (`SPEC.md:144-145`) overclaims: index creation needs fixed dimensions+metric that wrangler config cannot express `[DOC]`. |
| **Hyperdrive** | `{id: "REPLACE_WITH_HYPERDRIVE_ID", localConnectionString: "postgres://user:password@localhost:5432/still_local"}` (`src/compiler.ts:549-555`) | Local dev works *directly against Postgres, bypassing Hyperdrive entirely* (no pooling, no caching) `[DOC]` — so the e2e proves the pg driver, not Hyperdrive. Production needs a pre-created Hyperdrive configuration whose id replaces the placeholder `[DOC]`; nothing in the generated app/README says so `[3P: src/cli.ts:110-140]`. |
| **DO RPC** | One RPC per event (`handleStillEvent`), awaited `drainHooks()` before flush/respond (`src/runtime/do-base.ts:165-176`) | Transport choice is already the documented shape. The real exposure is gates: the awaited hooks are non-storage I/O, so the input gate **opens** during `drainHooks()` — a second event to the same DO can interleave, and Still's state blob is still unflushed in memory during that window `[DOC rules] + [3P: src/runtime/blobstore.ts:16-17]`. Promise pipelining `[DOC]` is unused headroom here, not a current win. |

---

## 1. Queues — consumer retry/DLQ semantics, mapped onto the generated handler

### 1.1 Platform semantics `[DOC]`

Sources: [batching/retries/delays](https://developers.cloudflare.com/queues/configuration/batching-retries/) ·
[configure queues](https://developers.cloudflare.com/queues/configuration/configure-queues/) ·
[JavaScript APIs](https://developers.cloudflare.com/queues/configuration/javascript-apis/) ·
[how Queues works](https://developers.cloudflare.com/queues/reference/how-queues-works/) ·
[limits](https://developers.cloudflare.com/queues/platform/limits/) ·
[dead letter queues](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/) ·
[local development](https://developers.cloudflare.com/queues/configuration/local-development/).

**Batching defaults** (whichever limit hits first triggers delivery):

| Setting | Default | Range | Tag |
|---|---|---|---|
| `max_batch_size` | 10 messages | 1–100 | `[DOC: batching-retries, configure-queues]` |
| `max_batch_timeout` | 5 s | 0–60 s | `[DOC: batching-retries, configure-queues]` |
| `max_retries` | 3 | ≤100 | `[DOC: batching-retries, limits]` |
| `retry_delay` (consumer) | unset | — | `[DOC: batching-retries]` |
| Message size | 128 KB; `sendBatch` ≤100 msgs / 256 KB total | — | `[DOC: limits]` |
| Retention | 4 days default (60 s–14 d; Free fixed 24 h) | — | `[DOC: configure-queues, limits]` |
| Consumer wall clock | 15 min/invocation; ≤250 concurrent invocations; 5,000 msg/s/queue | — | `[DOC: limits]` |

**Throw vs return — the ack contract:**

- By default all messages in a batch are acknowledged **iff** (1) `queue()`
  has returned, (2) its returned promise resolved, and (3) all `waitUntil()`
  promises resolved. If `queue()` throws (or the promise/`waitUntil` rejects),
  **the entire batch** is a failure and is retried per consumer settings
  `[DOC: javascript-apis §Consumer]`.
- Worked example from the docs: batch of 10, 8th message fails → **all 10
  redelivered in full** `[DOC: batching-retries §Delivery failure]`.
- Escape hatches: per-message `msg.ack()` / `msg.retry({delaySeconds})`
  (negative ack) and batch `ackAll()` / `retryAll()`. `ackAll()` ≡ successful
  return `[DOC: batching-retries]`. Precedence: first call on a message wins
  (`ack()` then `retry()` → ack stands); per-message calls beat batch-level
  calls for that message `[DOC: batching-retries]`. Explicitly acked messages
  are **not** redelivered even if a later message in the batch throws
  `[DOC: batching-retries]`.
- Redelivery failure accounting: after `max_retries` failed deliveries the
  message is written to the configured `dead_letter_queue`, or **deleted
  permanently** if none is configured `[DOC: batching-retries, dead-letter-queues]`.
  Naming a non-existent DLQ auto-creates it in the source queue's jurisdiction
  `[DOC: dead-letter-queues]`; DLQ messages with no consumer persist 4 days
  (default retention) then are deleted `[DOC: dead-letter-queues]`.
- Retry pacing: `retryDelay` per message/batch (`delaySeconds` ≤24 h
  `[DOC: limits]`) or consumer-level `retry_delay`; the docs' recommended
  pattern is exponential backoff from `msg.attempts` (starts at 1)
  `[DOC: batching-retries §Apply a backoff algorithm, javascript-apis §Message]`.
  Each retry counts as an additional read operation (metered)
  `[DOC: batching-retries]`.

**Ordering — there is none to rely on:**

- "Queues does not guarantee that messages will be delivered to a consumer in
  the same order in which they are published" `[DOC: how-queues-works]`.
- `MessageBatch.messages` ordering is "best effort — not guaranteed to be
  exactly the same as the order in which they were published"
  `[DOC: javascript-apis §MessageBatch]`.
- Delivery is at-least-once; a queue has exactly one active (push) consumer,
  which "minimize[s] the risk of duplicate messages beyond that"
  `[DOC: how-queues-works]`. Concurrent consumer invocations (default scales
  toward the 250 cap `[DOC: limits]`) can also process batches in parallel.

**Local dev:** Queues *is* simulated locally by the same workerd code, but
consumer concurrency is not supported locally, producer `remote: true` is
ignored (sends go to the local queue), and `wrangler dev --remote` is not
supported for Queues `[DOC: local-development]`.

### 1.2 Mapping onto Still's generated handler — yes, `{ok:false}` ack-drops

Still's generated `queue()` handler (`src/compiler.ts:481-492`, reproduced
from `workerTs`):

```ts
async queue(batch: { queue: string; messages: { body: unknown }[] }, env: Record<string, ActorNamespace>) {
  const routes = QUEUE_ROUTES[batch.queue] ?? [];
  for (const message of batch.messages) {
    const bodyObj = message.body && typeof message.body === "object" ? (message.body as Record<string, unknown>) : null;
    const instance = bodyObj && typeof bodyObj["instance"] === "string" ? (bodyObj["instance"] as string) : "default";
    const payload = bodyObj && "body" in bodyObj ? JSON.stringify(bodyObj["body"]) : JSON.stringify(message.body ?? "");
    for (const r of routes) {
      const stub = env[r.binding]!.getByName(instance);
      if (typeof stub.handleStillEvent === "function") await stub.handleStillEvent(r.trigger, payload);
    }
  }
},
```

Failure analysis, path by path:

**(a) Budget/engine `{ok:false}` → silent ack-drop (the headline bug).**
`handleStillEvent` *returns* `{ok:false, error}` rather than throwing for
every budget path: requests budget (`src/runtime/engine.ts:632`), writes/
neurons `BudgetExceeded` converted at `engine.ts:716-718`, AI neuron budget
(`src/runtime/do-base.ts:161`), workflow-slice budget/missing-binding
(`do-base.ts:142,146`), and hook failure after `drainHooks()`
(`do-base.ts:169-172`). The generated queue handler awaits the call but
**discards the result** (`compiler.ts:489` — no assignment), then returns
normally. Per §1.1 that is an implicit `ackAll()`: the batch is consumed,
`max_retries` are not touched, no DLQ entry is produced. Contrast the HTTP
path, which maps the same result to `429` (`compiler.ts:445,460`;
`do-base.ts:191-192`). So a job actor at its daily request budget loses
queued work permanently, with no log, notification, or metric. The two
budget classes differ in retry-safety (this matters for the fix in §1.3):

- *Requests budget* (`engine.ts:631-632`) fires **before any action runs** —
  safe to redeliver later (e.g. after UTC midnight). Currently lost.
- *Writes/neurons `BudgetExceeded`* fires **mid-actions**
  (`engine.ts:560-562,543-544` thrown from `setState`/`spendNeurons`) —
  earlier actions in the same handler may already have applied. Blind retry
  replays them.
- *Hook failure* (`do-base.ts:169-172`) is "applied, then reported failed":
  sync actions ran, `blobStore.flush()` runs on the error path (`:170`)
  before `{ok:false}` is returned. Ack-dropping is the *safer* outcome here,
  but it is silent. Retrying this class would double-apply.

Today the handler cannot distinguish these: `HandleResult` carries only
`ok` + free-text `error` (`engine.ts:113-120`).

**(b) Thrown exceptions → whole-batch redelivery + duplicate application.**
Non-budget engine errors throw (`engine.ts:720`), non-budget AI errors throw
(`do-base.ts:162`), `wf.create()` in the slice-delegation path is uncaught
(`do-base.ts:151-154`), and `env[r.binding]!` (`compiler.ts:488`) throws a
`TypeError` if a route binding is absent. Any of these propagates out of the
nested loops: remaining messages/routes in the batch are **not attempted**
this delivery, and per §1.1 the **whole batch** is redelivered. Messages
already applied to their DOs are applied again — e.g. the canonical example
`on queue(JOBS) -> state.jobs = jobs + 1` (`examples/queue.still:11`) counts
duplicates on every partial-batch failure. With multiple routes per queue
(`compiler.ts:349-357`), earlier actors' effects also replay.

**(c) Unknown queue → ack-drop by empty loop.** `routes = QUEUE_ROUTES[...] ?? []`
(`compiler.ts:482`); an unrouted batch loops over nothing and returns
successfully = ack-all drop. In production the consumer only fires for
configured queues, but Still emits a consumer for **every** `uses queue`
name (`compiler.ts:538-543`), including producer-only queues that have no
`on queue(...)` handler — a silent sink. Route keys are lower-cased handler
args (`compiler.ts:353`), so a queue created externally with different
casing routes nowhere.

**(d) The platform ack/retry API is typed away.** Messages are typed as
`{ body: unknown }` (`compiler.ts:481`), so generated code has no access to
`ack()`, `retry()`, `attempts`, `id`, or `timestamp` (`[DOC: javascript-apis
§Message]`) even if it wanted to use them. `message.id` is the natural
dedupe key for at-least-once redelivery (§1.1) and is currently unused.

**(e) Producer-side shape bug (found while mapping).** The bindings helper
declares `sendBatch(messages: T[])` and forwards the raw array
(`src/runtime/bindings.ts:46-49,218-220`), but the platform contract is
`sendBatch(Iterable<MessageSendRequest<Body>>)` where each item is a
`{ body, contentType?, delaySeconds? }` wrapper `[DOC: javascript-apis
§Queue, §MessageSendRequest]`. As written, `bindings.queue("J").sendBatch(["two","three"])`
(as in the unit test `[3P: tests/bindings.test.ts:405-414]`, whose fake
asserts the *wrong* shape) passes bare strings where `{body}` objects are
expected. The fake-based test cannot catch this; only a workerd e2e would.
The helper also exposes neither `delaySeconds` (≤24 h `[DOC: limits]`) nor
`contentType` on send/sendBatch.

**(f) Envelope ambiguity.** Instance/payload extraction
(`compiler.ts:485-486`) treats a top-level `body` field as Still's envelope
and `instance` as routing. A producer using the platform `sendBatch`
`{body: …}` wrapper shape (e) would have its domain payload unwrapped
differently than a producer using `send(obj)`. Document or tighten this.

**(g) What the consumer config emits vs defaults.** Still emits only
`{queue, max_batch_size: 10}` (`compiler.ts:542`; asserted in
`[3P: tests/still.test.ts:721-724]`, `SPEC.md:163-164`). `max_batch_size: 10`
equals the default `[DOC]`, but `max_batch_timeout` is left to the 5 s
default `[DOC]` — a sparse job queue pays up to 5 s delivery latency per
batch (whichever-limit-first `[DOC: batching-retries]`). No `max_retries`,
`dead_letter_queue`, or `retry_delay` is emitted, so §1.2(a) drops cannot
reach a DLQ even if the handler were fixed to throw.

Sequential in-batch processing (`for…await`, `compiler.ts:483-491`) does give
per-batch, per-instance application order — but §1.1 ordering guarantees are
best-effort at the platform level, and concurrent consumer invocations +
DO-side interleaving (§4) mean "jobs applied in publish order" must not be
documented as a property.

### 1.3 Recommended exact handler changes (generated code only)

1. **Type messages fully** in the generated handler:
   `messages: { body: unknown; id: string; attempts: number; ack(): void; retry(o?: {delaySeconds?: number}): void }[]`
   (`compiler.ts:481`).
2. **Capture and classify the result.** Add a structured code to
   `HandleResult` (`engine.ts:113-120`), e.g.
   `errorKind?: "budget-requests" | "budget-writes" | "budget-neurons" | "hook" | "internal"`,
   set at `engine.ts:632,718`, `do-base.ts:142,146,161,172`. Interim
   without the engine change: classify on the existing message prefixes
   (`"requests budget exceeded"`, `"writes budget exceeded"`, `"neurons budget exceeded"`).
3. **Per-message `try/catch`; never abort the batch.** Ack each message
   immediately after its routes succeed — explicitly acked messages survive
   a later sibling failure `[DOC: batching-retries]`. On throw or retryable
   `{ok:false}`: `message.retry({ delaySeconds })` and **continue the loop**
   (this is the documented purpose of `retry()` `[DOC: batching-retries]`).
   Backoff: `delaySeconds = min(86400, backoffBase ** attempts)` per the
   docs' own example `[DOC: batching-retries]`; for daily budgets prefer
   seconds-until-next-UTC-midnight (Still budgets reset per UTC day,
   `SPEC.md:126`), capped at 24 h `[DOC: limits]`.
4. **Do not retry applied-then-failed classes.** `"hook"` failures
   (`do-base.ts:172`, actions already flushed) and mid-action writes-budget
   failures should `ack()` + journal a notification (or a dedicated
   DLQ-bound produce), **unless** DO-side dedupe by `message.id` exists.
   The existing `coalesceWindowMs` (`engine.ts:618-625`) dedupes identical
   payloads within a window but is off by default, in-memory only, and not
   keyed on message id — not sufficient alone.
5. **No routes → don't ack silently.** `console.error` + `message.retry(...)`
   so after `max_retries` the message lands in the DLQ for inspection
   `[DOC: dead-letter-queues]`, instead of today's invisible drop.
6. **Emit consumer guardrails in wrangler** (`compiler.ts:538-543`):
   `dead_letter_queue: "<queue>-dlq"` (auto-created `[DOC]`; note the
   4-day unconsumed retention `[DOC: dead-letter-queues]` — a DLQ with no
   consumer is a 4-day fuse, so also document/alert on it), keep
   `max_retries` at the default 3 unless backoff makes more useful, and
   consider explicit `max_batch_timeout` (default 5 s `[DOC]`; `0` allowed
   for latency-sensitive job queues). Update the exact-shape assertions in
   `tests/still.test.ts:146-148,723`.

Sketch of the generated handler after the change:

```ts
async queue(batch, env) {
  const routes = QUEUE_ROUTES[batch.queue] ?? [];
  for (const message of batch.messages) {
    try {
      if (!routes.length) { console.error(`still: no route for queue ${batch.queue}`); message.retry({ delaySeconds: 60 }); continue; }
      const bodyObj = /* …unchanged… */;
      const instance = /* … */; const payload = /* … */;
      let failure: { retryDelaySeconds: number } | null = null;
      for (const r of routes) {
        const result: any = await env[r.binding]!.getByName(instance).handleStillEvent?.(r.trigger, payload);
        if (result && result.ok === false) {
          if (result.errorKind === "budget-requests") failure = { retryDelaySeconds: secsToUtcMidnight() };
          else { console.error(`still: queue ${batch.queue} dropped (${result.errorKind}): ${result.error}`); }
          break;
        }
      }
      if (failure) message.retry({ delaySeconds: failure.retryDelaySeconds });
      else message.ack();
    } catch (e) {
      console.error(`still: queue ${batch.queue} handler threw:`, e);
      message.retry({ delaySeconds: Math.min(3600, 30 ** message.attempts) });
    }
  }
}
```

---

## 2. Vectorize — local-dev status, provisioning, limits vs Still's helper

Sources: [client API](https://developers.cloudflare.com/vectorize/reference/client-api/) ·
[limits](https://developers.cloudflare.com/vectorize/platform/limits/) ·
[create indexes](https://developers.cloudflare.com/vectorize/best-practices/create-indexes/) ·
[wrangler commands](https://developers.cloudflare.com/vectorize/reference/wrangler-commands/) ·
[Workers local development](https://developers.cloudflare.com/workers/local-development/).

### 2.1 Local development: there is none; `remote: true` is required `[DOC]`

- "Vectorize does not have a local simulation. To connect to your Vectorize
  index during local development, set … `"remote": true` on the binding in
  your Wrangler configuration file" `[DOC: client-api §Local development]`.
- Workers local-dev docs say the same, list Vectorize among bindings
  recommended/`requiring` `remote: true` ("If you omit `remote`, Wrangler
  warns and does not connect either binding"), and note `wrangler dev
  --local` disables remote bindings (binding then does not work)
  `[DOC: workers/local-development §Recommended remote bindings, §Defaults]`.
- With `remote: true` the Worker still runs locally; calls hit the real
  deployed index — writes/deletes affect actual data, normal costs and
  network latency apply `[DOC: workers/local-development §Important Considerations]`.
  The docs' recommended pattern is a separate staging/dev resource via
  Wrangler environments `[DOC: workers/local-development §Integration with environments]`.

**Still today:** the compiler emits `{binding, index_name}` with no
`remote` (`compiler.ts:546-548`). The local probe therefore logs
`env.INDEX (index) Vectorize Index not supported` and wrangler's
"set `remote: true`…" warning `[3P: e2e-vec-wrangler.log:21,30]`, and the
probe hook catches the failure as `hits = -2 // Vectorize has no local
simulation (needs remote/account)` `[3P: scripts/e2e-bindings-live.sh:64-70]`;
the script's own expectation line hedges "hits>=1 if Vectorize local sim
available, else -2" `[3P: scripts/e2e-bindings-live.sh:91-92]`. `SPEC.md:144-145`
("Vectorize index … names are provisioned from the declaration") is wrong
for Vectorize — see §2.2.

### 2.2 Provisioning: wrangler config binds; it does not create `[DOC]`

- Creating an index requires three inputs — name, **fixed** dimensions,
  **fixed** distance metric — and "the configuration of an index cannot be
  changed after creation" `[DOC: create-indexes]`. Create via
  `wrangler vectorize create <name> --dimensions=<N> --metric=<metric>`
  (or `--preset <model>` to derive both) `[DOC: create-indexes, wrangler-commands §vectorize create]`.
- The wrangler.jsonc binding is only `{binding, index_name}` (+ optional
  `remote`) `[DOC: client-api §Binding to a Worker]` — there is nowhere in
  it to supply dimensions/metric, so config alone cannot provision an index.
- Still's grammar has no slot for dimensions/metric/preset either: a binding
  declaration is just `kind IDENT` (`SPEC.md:16`), the compiler emits only
  `index_name: binding.toLowerCase()` (`compiler.ts:547-548`), and the
  generated README contains no create step (`[3P: src/cli.ts:110-140]`).
  Net: a fresh-clone deploy binds an index that does not exist until a human
  runs `wrangler vectorize create` with values Still never asked for.

### 2.3 Query/upsert limits vs Still's helper defaults

Platform limits `[DOC: limits]`: `topK` ≤100 bare, ≤50 with
`returnValues: true` or `returnMetadata: "all"` (V1 legacy indexes: ≤20);
upsert batch ≤1,000 vectors via Workers (5,000 via HTTP API); upload
≤100 MB; dimensions ≤1,536 (float32); vector id ≤64 bytes; metadata
≤10 KiB/vector; ≤10 metadata indexes per index, ≤64 indexed bytes/datum;
≤20M vectors/index; Free 100 indexes/account.

| Concern | Platform `[DOC]` | Still helper `[3P]` |
|---|---|---|
| Default `topK` | 5 (`client-api §Query`) | **10** (`bindings.ts:256` — `opts?.topK ?? 10`); asserted in `tests/bindings.test.ts:575` |
| `topK` ceiling | 100; **50** if values/`"all"` metadata returned (`client-api §topK`, `limits`) | No clamp. Wrapper can set `returnMetadata: "all"` (`bindings.ts:258`) with any `topK` — `topK: 100 + returnMetadataAll` asks for >50 and will be rejected server-side |
| `returnValues` | Supported, counts toward the 50 cap (`client-api`) | **Dropped**: raw interface has it (`bindings.ts:72`) but the wrapper opts (`bindings.ts:242`) omit it |
| Upsert batch | ≤1,000/batch Workers, ≤100 MB (`limits`) | Passthrough, no chunking/validation (`bindings.ts:248-250`) |
| Visibility | Upserts/deletes are async; "typically takes a few seconds" before queryable (`client-api §Upsert vectors, §Delete`) | Probe upserts then immediately queries in the same hook (`scripts/e2e-bindings-live.sh:65-67`) — a race dressed as an expectation |
| Missing surface | `insert` (no-overwrite), `queryById`, `describe()` (dims/metric), namespaces, metadata-index management (`client-api`) | Helper exposes only upsert/query/getByIds/deleteByIds (`bindings.ts:240-269`; `SPEC.md:148-149` matches). No `namespace` on vectors (`bindings.ts:55-59`) or query opts; `describe()` absence means a hook cannot verify its index's dimensions at runtime |

`filter` passthrough exists (`bindings.ts:257`) but only works on the ≤10
indexed metadata properties `[DOC: client-api §Create Metadata Index]` —
another provisioning step Still's config cannot express.

**Recommended config shape** (dev remote against a *staging* index, prod
bound normally — per the environments pattern `[DOC: workers/local-development]`):

```jsonc
"vectorize": [{ "binding": "INDEX", "index_name": "index" }],
"env": { "staging": { "vectorize": [{ "binding": "INDEX", "index_name": "index-staging", "remote": true }] } }
```

plus a generated-README step:
`npx wrangler vectorize create index-staging --dimensions=<N> --metric=cosine --preset=<model?>`.

---

## 3. Hyperdrive — local model, pooling, and what production needs

Sources: [local development](https://developers.cloudflare.com/hyperdrive/configuration/local-development/) ·
[get started](https://developers.cloudflare.com/hyperdrive/get-started/) ·
[how Hyperdrive works](https://developers.cloudflare.com/hyperdrive/concepts/how-hyperdrive-works/) ·
[connection pooling](https://developers.cloudflare.com/hyperdrive/concepts/connection-pooling/) ·
[query caching](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/) ·
[limits](https://developers.cloudflare.com/hyperdrive/platform/limits/).

### 3.1 The three local modes — and what each one does *not* test `[DOC]`

| Mode | Worker runs | Connects via | Pooling/caching |
|---|---|---|---|
| `wrangler dev` + `localConnectionString` (or `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>` env var) | Locally | **Directly to the DB, bypassing Hyperdrive** (local DB, or remote DB over TLS with `sslmode=require`) | **Off** — "Hyperdrive's connection pooling and query caching do not take effect" |
| `wrangler dev` + `remote: true` on the binding (Wrangler ≥4.152.0) | Locally | Deployed Hyperdrive configuration | **On** — docs: "Use a test configuration to avoid writing to your production database" |
| `wrangler dev --remote` | On Cloudflare | Deployed Hyperdrive configuration (`localConnectionString` ignored) | On; writes hit real data |

The env-var form is the docs' recommended way to avoid committing
credentials, and it takes precedence over the config file field
`[DOC: local-development]`. Still's repo pins wrangler `^4.173.1`
(`[3P: package.json:34]`), satisfying the ≥4.152 remote-binding requirement
`[DOC: local-development]`.

### 3.2 Production pooling/caching semantics Still inherits `[DOC]`

- **Connection setup:** Hyperdrive does edge-side setup and pooling near the
  origin DB, removing ~7 round trips (TCP 1×, TLS 3×, auth 3×) per fresh
  connection `[DOC: get-started, how-hyperdrive-works]`. Create a **new
  driver client per request**; Hyperdrive maintains the pool and cleans up
  the client when the request ends `[DOC: get-started §Write a Worker]`.
- **Pool:** transaction-mode pooler — a connection is held for one
  transaction, then returned and `RESET` (`SET` effects do not survive);
  session-level advisory locks unsupported (xact-level ones are) `[DOC:
  how-hyperdrive-works §Pooling mode]`. Pool size is a soft `max_size`,
  minimum 5 per configuration, ~20 origin connections/config on Free and up
  to 1,500 on Paid `[DOC: connection-pooling, limits]`. Long transactions →
  `Failed to acquire a connection from the pool.` `[DOC: limits §Connection errors]`.
  Sum configurations when sizing against the origin's own connection cap
  `[DOC: connection-pooling §Best practices]`.
- **Caching:** eligible read-only queries cached by default
  (`max_age` 60 s + `stale_while_revalidate` 15 s, max `max_age` 1 h;
  writes/volatile functions not cached) `[DOC: query-caching]`. **Writes do
  not invalidate cached reads** — read-after-write can be stale until
  `max_age` expires; the documented fix is a second, cache-disabled
  Hyperdrive configuration for fresh reads `[DOC: query-caching §Read-after-write]`.
- **Limits:** max query duration 60 s (then terminated); cached response
  ≤50 MB `[DOC: limits]`. Multiple sequential queries per request benefit
  from Worker Placement near the DB (1–3 ms vs 20–30 ms per round trip)
  `[DOC: how-hyperdrive-works §Reduce latency with Placement]`.

### 3.3 Gap analysis vs Still

- **Placeholder is not deployable.** `compiler.ts:551-555` emits
  `id: "REPLACE_WITH_HYPERDRIVE_ID"` plus a *committed, hardcoded*
  `localConnectionString: "postgres://user:password@localhost:5432/still_local"`.
  SPEC correctly flags Hyperdrive ids as placeholders (`SPEC.md:144`), but
  the generated app README (`src/cli.ts:110-140`) never says a Hyperdrive
  configuration must be created first, nor that
  `WRANGLER` will verify credentials by connecting during creation `[DOC:
  get-started §3]`. The e2e harness has to `sed`-rewrite the string
  (`[3P: scripts/e2e-bindings-live.sh:13]`) — evidence the emitted value is
  dead on arrival. Docs recommend the env var over committed credentials
  `[DOC: local-development]`; Still emits the committed form.
- **Local e2e proves direct mode only.** The probe creates a `pg` client
  from `connectionString` and runs a real `SELECT` against local Postgres
  (`[3P: scripts/e2e-bindings-live.sh:34-41]`). Per §3.1 that exercises
  *no* pooling, *no* caching, *no* transaction-mode `SET` reset, and no
  60 s cap — a hook that passes locally can still fail in production with
  pool exhaustion or stale reads. There is no `remote: true` test path in
  the repo today.
- **Helper is Postgres-shaped.** `hyperdrive()` returns only
  `{connectionString}` and validates just that field
  (`bindings.ts:78-80,271-278`). The MySQL driver pattern needs
  `host/user/password/database/port` off the binding `[DOC: get-started
  §Write a Worker (mysql2)]` — unreachable through Still's helper. No
  syntax/config exists for `--caching-disabled`, `--max-age`, pool size,
  or a second fresh-reads binding (`compiler.ts:497-518` emits none of
  these; `SPEC.md:16` binding grammar has no parameters).
- **What Still already gets right:** `nodejs_compat` is emitted
  (`compiler.ts:502`), which docs require for DB drivers `[DOC: get-started
  §Enable Node.js compatibility]`; and the helper fails fast on a missing/
  empty connection string (`bindings.ts:274-276`).

### 3.4 Production deploy checklist (what the placeholder lacks)

1. A **publicly accessible** Postgres/MySQL-compatible origin (private
   networks need Workers VPC) `[DOC: get-started §Prerequisites]`, with
   firewall rules admitting Hyperdrive (creation verifies by connecting —
   failure here is the first diagnostic `[DOC: get-started §3 note]`).
2. `wrangler hyperdrive create <name> --connection-string="postgres://…"`
   (optionally `--caching-disabled` / `--max-age <s>`) `[DOC: get-started,
   query-caching]`; paste the returned **real id** over
   `REPLACE_WITH_HYPERDRIVE_ID` (`compiler.ts:553`).
3. Decide the caching split up front: default cached config, plus a
   cache-disabled twin for read-after-write/auth-style reads `[DOC:
   query-caching]` — and count **both** pools against the origin's
   connection limit (min 5 each) `[DOC: connection-pooling]`.
4. Keep `localConnectionString` only as a dev convenience (prefer the
   `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>` env var
   `[DOC]`); test the pooled/cached path with `remote: true` against a
   *test* configuration before deploy `[DOC: local-development]`.
5. In hooks: new client per invocation, `end()`/close in `finally`
   (docs rely on request-end cleanup `[DOC: get-started]`; a DO hook
   drained via `drainHooks()` is not a fetch request lifecycle, so be
   explicit), short transactions, no session locks/`SET`-across-queries
   assumptions `[DOC: how-hyperdrive-works]`.

---

## 4. Durable Objects RPC — pipelining/latency guidance and gates × `drainHooks`

Sources: [Workers RPC](https://developers.cloudflare.com/workers/runtime-apis/rpc/) ·
[invoke methods](https://developers.cloudflare.com/durable-objects/best-practices/create-durable-object-stubs-and-send-requests/) ·
[Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/) ·
[DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/).
General RPC-vs-fetch economics are covered in
[RESEARCH-2.md](RESEARCH-2.md) §2; this section adds only what is new for
integrations: pipelining's actual applicability to Still, and the
input/output-gate reading of the awaited `drainHooks()`.

### 4.1 Pipelining and other RPC guidance `[DOC]`

- **Promise pipelining:** RPC returns a custom thenable; omitting the first
  `await` lets a chained call on the eventual result be sent speculatively,
  completing multiple chained calls in **one round trip**. If the first
  call throws, pipelined calls fail with the same exception `[DOC: rpc
  §Promise pipelining]`.
- **Limits/gotchas:** max serialized RPC payload **32 MiB** (use streams
  beyond that); exceptions propagate **without a stack trace**; Smart
  Placement is ignored for RPC (callee runs co-located with caller)
  `[DOC: rpc §Limitations; invoke-methods]`.
- **Billing:** every RPC *method call on a stub* is its own billed request
  (own RPC session); calls on a *returned* `RpcTarget` stub share the
  creating session and are not separately billed `[DOC: pricing fn.1]`.
- **No published latency table:** the invoke-methods page justifies RPC on
  ergonomics/type safety for compat-date ≥2024-04-03 projects, with no
  RPC-vs-fetch ms figures `[DOC — absence: invoke-methods]`. Still's local
  loopback gap (~6.2–6.5 ms RPC vs ~8.8–10.9 ms fetch) remains `[3P]`
  evidence only (RESEARCH-2 §2).

**Applicability to Still — mostly "not yet":** generated code makes exactly
one RPC per event (`compiler.ts:445` HTTP, `:477` email fan-out, `:489`
queue) plus the throttled area ping (`:457`, fire-and-forget via
`waitUntil`). There is no `getX().thenMutate()` chain to pipeline. Two
warnings for future splits:

1. Pipelining is *speculative execution*: a pipelined mutating second call
   runs before the first result (e.g. `{ok:false}` budget rejection) is
   known. Never pipeline a mutation behind `handleStillEvent`.
2. The session-billing discount only applies to calls on **returned
   `RpcTarget` stubs** `[DOC: pricing fn.1]`; Still returns a plain
   `HandleResult` object (`engine.ts:113-120`), so splitting
   `getState()`+`handleEvent()` into two stub calls would double-bill with
   no pipelining rescue. Keep one-method-per-event.

Still's payload sizes are safely under the RPC cap: HTTP events are capped
at 8 MiB (`compiler.ts:438-444`; `SPEC.md:169-170`) vs the 32 MiB RPC limit
`[DOC]`. (Queue messages face the much tighter 128 KB cap `[DOC: queues
limits]` — see §1.)

### 4.2 Input/output gates × `awaited drainHooks()` — the load-bearing mapping `[DOC]`

Gate rules `[DOC: rules §Understand how input and output gates work]`:

- **Input gates** block new events while synchronous JS runs. Awaiting
  async ops (`fetch()`, KV) **opens** the gate — other requests interleave —
  *except* while a storage op is outstanding, when no events deliver.
- **Output gates** hold outgoing network messages (responses, new fetches)
  until pending storage writes complete; a failed write discards held
  messages/reset semantics protect durability-before-visibility.
- Multiple writes with no intervening `await` coalesce into one atomic
  implicit transaction (write coalescing) `[DOC: rules]`.
- Gates protect across **events**, not across a non-storage I/O span inside
  one event: `fetch()`/R2-class awaits interleave, so read→await→write
  needs optimistic check-and-set `[DOC: rules §Avoid race conditions with
  non-storage I/O]`.
- `blockConcurrencyWhile()` blocks *all* events (~5 ms/call ⇒ ~200 req/s
  cap); reserve for init/migrations `[DOC: rules]`.

Still's `handleStillEvent` timeline (`src/runtime/do-base.ts:133-177`),
read against those rules:

| Phase | Code | Gate state | Consequence |
|---|---|---|---|
| `await maybeAiParse(...)` | `do-base.ts:159` (AI binding/fetch in `src/runtime/do-ai.ts:10`, `src/runtime/do.ts:23`) | **Open** during the model call (non-storage I/O) | A second event/RPC/alarm to the same DO can run to completion first; events then apply in *parse-completion* order, not arrival order. `now()` is sampled inside the engine at apply time (`engine.ts:634`), so expectation timestamps stay self-consistent. The neuron charge itself is safe: `spendNeurons` runs synchronously *before* the model await (`src/runtime/ai.ts:216-218,230`), i.e. inside the closed-gate sync window. |
| `engine.handleEvent(...)` (sync) | `do-base.ts:164` | **Closed** | Actions + budget counters run atomically w.r.t. other events. Blob-key writes go to the in-memory `BlobKvStore` buffer, *not* yet to platform storage (`blobstore.ts:75-77`; one coalesced `blob:main` put at flush, `blobstore.ts:116-138`) `[3P]`. Non-blob keys (notifications) pass through as sync puts immediately (`blobstore.ts:77`). |
| `await engine.drainHooks()` | `do-base.ts:168`; `engine.ts:325-331` (`Promise.allSettled`, rethrow first rejection) | **Open** for the whole hook span (bindings/R2/Vectorize/Hyperdrive/`fetch`) | **Interleaving window.** Event B to the same DO can execute and flush while A's hooks are in flight. Reads still see A's writes *within the same wake* because `BlobKvStore.get` checks the shared buffer first (`blobstore.ts:63-65`) and B's flush merges the shared buffer+cache (`blobstore.ts:118,136`) `[3P]` — but: (i) a hook doing read→await→`setField` can **overwrite B's intervening write** (lost update) — exactly the docs' race pattern `[DOC: rules]`; (ii) A's blob writes remain **unflushed in memory** for the hook duration (flush only at `do-base.ts:174`, or `:170` on error) — eviction/crash in the window loses them after hook side-effects already happened; the store's own header acknowledges "unflushed buffer is lost on eviction" `[3P: blobstore.ts:16-17]`. Note the platform output gate cannot order this for you: it tracks *platform* storage writes, and Still's pre-flush buffer is invisible to it until `flush()` issues the sync `put` — durability-before-visibility holds only from `:174` onward, where the sync-KV flush precedes the RPC return `[DOC: rules §Output gates]`. |
| `flush()` + background `syncAlarm()` | `do-base.ts:174-175`, `:114-119` | Storage write outstanding → protected | Response is held by the output gate until the blob commit lands `[DOC]` — correct durability-before-visibility for the *flushed* state. Alarm sync is deliberately backgrounded via `waitUntil` (no caller-visible delay) `[3P]`. |

Error-path corollary: a hook rejection converts the event to
`{ok:false}` **after** sync actions applied and (on error path) flushed
(`do-base.ts:169-172`) — "applied but reported failed" (see §1.2(a) for why
queues must not blindly retry this class). The alarm path has the same
shape (`do-base.ts:209-224`): sync `engine.alarm()`, awaited hooks, flush;
on failure it re-arms ~1 s out and flushes, relying on engine-side
mark-before-notify idempotence (`do-base.ts:214-216`) `[3P]`.

Still correctly avoids `blockConcurrencyWhile()` (constructor does sync
init only, `do-base.ts:36-54`) `[3P]` — per docs that pattern would cap the
object at ~200 req/s if used per-request `[DOC: rules]`.

**Contract to document (and ideally test):** hooks must not do
read-modify-write across an `await` without re-reading after the await
(check-and-set); the engine cache's "cannot go stale in-wake" assumption
(`SPEC.md:54-55`) holds for the sync phase only. A cheap guardrail is
flushing *before* `drainHooks()` (paying up to one extra blob row when
hooks also write) so hook side-effects never precede durability — trade-off
against the rows-written meter (RESEARCH-2 §3). A workerd e2e with a
slow hook + concurrent second ping would pin the actual behaviour.

---

## 5. Ranked next integration moves (max 5)

Ranking criterion: platform-meter or correctness movement per unit of new
risk, for v0.1-shaped programs `[3P judgement]`. Each move: change · metric
it moves · risk.

| # | Move | Metric it moves | Risk |
|---|---|---|---|
| 1 | **Queue ack/retry classification + DLQ** — generated handler per §1.3 (`compiler.ts:481-492,538-543`): capture result, `errorKind` on `HandleResult` (`engine.ts:113-120`), per-message ack/retry with backoff, `dead_letter_queue` in consumer config | Budget-rejected (`{ok:false}`) messages silently lost: **100% → ~0%** (retried to next UTC day or DLQ); duplicate applications on partial-batch throw: whole-batch replay → per-message only. Test: local queue e2e with requests budget = 0/1 asserting redelivery/DLQ counts | Retry replays partially-applied writes/neuron spends (§1.2a) — mitigated by errorKind split (retry only pre-action budget class) + message.id dedupe follow-up. DLQ unconsumed expires in 4 days `[DOC]` — needs an alert/consumer story |
| 2 | **Fix `sendBatch` wrapping + expose `delaySeconds`** — `bindings.ts:46-49,209-222`: wrap `{body}` per platform contract `[DOC: javascript-apis]`, fix the fake-shape test (`tests/bindings.test.ts:405-414`), add workerd e2e | `sendBatch` against real workerd: currently sends bare values where `MessageSendRequest[]` is expected `[DOC]` → correct bodies; delayed-job capability (≤24 h `[DOC: queues limits]`) unlocked for `slice`-style deferral | Breaking change for any user who worked around it by passing `{body}` objects manually — double-wrap detection (pass through objects that already have a `body` key) needed |
| 3 | **Vectorize provisioning + remote dev path** — compiler emits staging `env` with `remote: true` + separate index (`compiler.ts:546-548`); generated README gains the `wrangler vectorize create --dimensions/--metric/--preset` step (`src/cli.ts:110-140`); helper clamps `topK` to ≤50 when `returnMetadataAll`, exposes `returnValues` (`bindings.ts:242,251-259`) | Fresh-clone `wrangler dev` Vectorize: dead binding / `hits=-2` `[3P: e2e-vec-wrangler.log:30]` → working queries; clean-account deploy no longer binds a nonexistent index; `topK`-cap rejections → client-side clamp | `remote: true` dev writes hit a real index (cost/data) `[DOC: workers/local-development]` — mitigated by staging-index env split, never blanket-remote the base config. Dimensions/metric are immutable once created `[DOC]`, so the create step must ask/record them |
| 4 | **Hyperdrive deployability** — stop committing the local string (env-var form `[DOC: local-development]`), README gains `wrangler hyperdrive create` + id-paste + caching-split steps, helper exposes full connection fields (MySQL) (`compiler.ts:549-555`, `bindings.ts:78-80,271-278`), optional second cache-disabled binding | Deployable without the e2e's `sed` hack (`scripts/e2e-bindings-live.sh:13`); read-after-write staleness for fresh reads: 60 s `max_age` `[DOC: query-caching]` → 0 on the cache-disabled binding; prod pooling actually exercised via `remote: true` test config | Two Hyperdrive configs ⇒ ≥5 origin connections each `[DOC: connection-pooling]` — can exceed a small origin's connection cap if not sized; cache-disabled twin must be opt-in per binding, not default |
| 5 | **Pin the `drainHooks` gate contract** — document no-read-modify-write-across-await in hooks (`engine.ts:177-186`), add workerd e2e (slow hook + concurrent ping: assert final state/order), evaluate flush-before-drain (`do-base.ts:165-176`) | Lost-update / unflushed-blob loss window: currently unmeasured — metric is "concurrent slow-hook events with lost/interleaved writes" in the new e2e (target 0 under the documented contract); flush-before-drain costs ≤+1 blob row/event only when hooks write | Flush-before-drain spends rows-written quota (RESEARCH-2 §3 meter) and still doesn't atomize hook spans — it narrows, not closes, the window. `blockConcurrencyWhile` is explicitly *not* the fix `[DOC: rules]` |

### Explicitly not in the top 5

- **Promise pipelining the event RPC** — no chained calls exist to pipeline
  (§4.1); speculative pipelining of a mutation behind `handleStillEvent`
  would execute it even on budget rejection `[DOC: rpc]`.
- **Blanket `remote: true` on all bindings in the base config** — turns
  every `wrangler dev` into production writes/costs `[DOC:
  workers/local-development]`; remote belongs in a staging env (Vectorize,
  Hyperdrive-test) only.
- **Raising `max_batch_size`** (Still: 10 = default `[DOC]`) — fewer
  invocations, but a larger whole-batch replay blast radius while §1.2(b)
  throw paths exist, and worse head-of-line latency under sequential
  in-batch `await`. Revisit only after move #1 lands per-message ack.
- **Treating `wrangler dev` direct-Hyperdrive or current local Vectorize
  results as production evidence** — both bypass the platform features
  (pooling/caching `[DOC]`; the index itself `[DOC]`) they purport to test.

---

## Source index (all fetched 2026-12-12)

**Queues** — batching/retries/delays: <https://developers.cloudflare.com/queues/configuration/batching-retries/> ·
configure: <https://developers.cloudflare.com/queues/configuration/configure-queues/> ·
JavaScript APIs: <https://developers.cloudflare.com/queues/configuration/javascript-apis/> ·
how it works: <https://developers.cloudflare.com/queues/reference/how-queues-works/> ·
limits: <https://developers.cloudflare.com/queues/platform/limits/> ·
DLQs: <https://developers.cloudflare.com/queues/configuration/dead-letter-queues/> ·
local dev: <https://developers.cloudflare.com/queues/configuration/local-development/>

**Vectorize** — client API: <https://developers.cloudflare.com/vectorize/reference/client-api/> ·
limits: <https://developers.cloudflare.com/vectorize/platform/limits/> ·
create indexes: <https://developers.cloudflare.com/vectorize/best-practices/create-indexes/> ·
wrangler commands: <https://developers.cloudflare.com/vectorize/reference/wrangler-commands/> ·
Workers local development (remote bindings): <https://developers.cloudflare.com/workers/local-development/>

**Hyperdrive** — local development: <https://developers.cloudflare.com/hyperdrive/configuration/local-development/> ·
get started: <https://developers.cloudflare.com/hyperdrive/get-started/> ·
how it works: <https://developers.cloudflare.com/hyperdrive/concepts/how-hyperdrive-works/> ·
connection pooling: <https://developers.cloudflare.com/hyperdrive/concepts/connection-pooling/> ·
query caching: <https://developers.cloudflare.com/hyperdrive/concepts/query-caching/> ·
limits: <https://developers.cloudflare.com/hyperdrive/platform/limits/>

**Durable Objects / RPC** — RPC: <https://developers.cloudflare.com/workers/runtime-apis/rpc/> ·
invoke methods: <https://developers.cloudflare.com/durable-objects/best-practices/create-durable-object-stubs-and-send-requests/> ·
rules of DOs (gates): <https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/> ·
pricing: <https://developers.cloudflare.com/durable-objects/platform/pricing/>

**Local Still evidence** — `SPEC.md`, `README.md`, `docs/RESEARCH-2.md`,
`src/compiler.ts`, `src/cli.ts`, `src/runtime/bindings.ts`,
`src/runtime/do-base.ts`, `src/runtime/engine.ts`, `src/runtime/ai.ts`,
`src/runtime/blobstore.ts`, `examples/queue.still`, `examples/integrations.still`,
`examples/bindings-live.still`, `scripts/e2e-bindings-live.sh`,
`e2e-vec-wrangler.log`, `tests/bindings.test.ts`, `tests/still.test.ts` (this repo).
