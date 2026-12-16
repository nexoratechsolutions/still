# Still — hybrid execution strategy

Decision record: what runs where, why, and what Still generates for each.
Evidence tags: `[ML]` measured here · `[DOC]` Cloudflare/workerd docs ·
`[3P]` third-party. Production-edge numbers are labeled preview-account
where used; local workerd numbers are never presented as production.

## The matrix

| Workload | Best home | Why | Still today | Gap / next step |
|---|---|---|---|---|
| Events, alarms, deadlines, silence watches, orchestration | **Workers JS + DOs** | µs wake, hibernation = $0 idle, startup snapshots (6ms reported on preview deploy) `[ML preview]` | Core engine: 1 alarm/actor, quantized, zero polling (43,200 polls → 3 alarms/30d) | — |
| Stateful coordination (queues of work per key, counters, presence) | **DOs (SQLite)** | Serialized per-instance, storage-local compute | Actors + SerialChain + blob row diet (1 row/event) | Same-instance concurrent throughput −16% vs bare JS locally (documented) |
| Pure CPU kernels (parsing, transforms, math over large data) | **Wasm on Workers** (lazy instantiate) | Measured 10–35× eval vs interpreter at ≥31 nodes `[ML]` | Not generated (reverted): e2e latency identical at realistic sizes; top-level Wasm use **forfeits startup snapshot** `[DOC]` | Revisit only for profiled hot pure functions with ≳100k-node or per-request-hundreds-of-evals workloads; instantiate lazily, never top-level |
| Native binaries / legacy services / long-running processes (ffmpeg, custom runtimes, headless tooling) | **Cloudflare Containers** (Paid, beta) | Real Linux VMs, any language, DO-associated lifecycle `[DOC]` | **Not generated** (see below) | Generation path documented; blocked here on Docker daemon + paid plan + credentials |
| Relational DB | **External DB via Hyperdrive** | Pooling/edge proximity without owning connections | Helper + local PG SQL round-trip proven (`pgRows=77`) `[ML]`; config generation credential-free by default | Production config id provisioning (DEPLOY.md §4) |
| Vector search | **Vectorize service** | Dedicated ANN infrastructure | Helper + `remote:true` generation; live blocked (10159, needs pre-provisioned index + token) | Account + `wrangler vectorize create` |
| Media / browser automation | **Images / Stream / Browser Rendering** services | Specialized infra, binding fetch | Via `bindings.service()` passthrough | First-class syntax only if a workload proves need |
| Long multi-step jobs | **Workflows** (`step.do`) or DO-alarm slices | Persisted steps vs actor-local checkpoints | Both backends from one `slice` declaration; A/B 29 invocations vs 29 steps `[ML]` | Completion write-back for workflow backend (documented v1 limit) |
| Fan-out messaging | **Queues** (+DLQ) | At-least-once, per-message settlement | Consumer syntax + ack/retry + DLQ proven locally (`dead=2`) | Production DLQ verification needs deploy |
| External systems (Fly, Lambda, own servers, Tunnel) | **Service bindings / fetch / Tunnel** | Interop without replatforming | `bindings.service()` passthrough; self-fetch proven (`svcOk=1`) | Tunnel generation is DEPLOY.md runbook territory |
| AI inference | **Workers AI** (neurons budget) | Edge GPUs, no serving | Neuron-gated parse-due fallback + `bindings.ai()` | Live-model quality eval needs account |

## Containers: exact generation path (deferred, documented)

Current API (durable-object scheduling policy, beta) `[DOC]`:

```jsonc
// wrangler.jsonc additions
"containers": [{ "class_name": "MyContainer", "scheduling_policy": "durable_object",
                 "images": { "base": { "dockerfile": "./Dockerfile" } } }],
"durable_objects": { "bindings": [{ "name": "MY_CONTAINER", "class_name": "MyContainer" }] },
"exports": { "MyContainer": { "type": "durable-object", "storage": "sqlite" } }
```

```ts
export class MyContainer extends DurableObject {
  async fetch(request: Request) {
    const c = this.ctx.container!;
    if (!c.running) c.start({ image: c.images.base, instance: "lite", enableInternet: false });
    await c.setInactivityTimeout(120_000);
    // readiness probe via c.getTcpPort(PORT).fetch("http://container/health")...
    return c.getTcpPort(8080).fetch(forwardedRequest);
  }
}
```

Why not generated yet (all three verified blockers, not preferences):
1. **`exports` vs `migrations` conflict**: Still emits legacy
   `migrations: [{new_sqlite_classes}]`; container association via
   `exports` cannot combine with it — generation requires migrating the
   whole app's DO declarations to `exports` format first.
2. **Docker daemon unavailable** in this environment (`docker info` fails),
   and wrangler builds/pushes images with Docker at deploy; local dev
   containers also need Docker.
3. **Paid plan + credentials** required (Containers are Paid-only `[DOC]`),
   and the API is beta (config shape changed materially in 2026:
   named images + `ctx.container.start({instance})`).

When those align, generation is: `uses container NAME;` declaration →
`containers` + DO binding + `exports` sections, a generated
`<Actor>Container extends DurableObject` shell (start-on-first-use +
readiness probe + inactivity timeout, from the pattern above), and
`bindings.service("NAME")`-style fetch forwarding from hooks. Until
then, hooks needing native deps should call them via service bindings /
external URLs — which works today.

## What else could be hybrid (ranked, evidence-gated)

1. **Lazy Wasm kernels for profiled pure hot loops** — only with a
   measured per-request saving >0.5ms end-to-end (current best case at
   realistic graph sizes is ~0.09ms). Instantiate lazily (snapshot-safe).
2. **Container sidecars via service bindings** — generation after the
   `exports` migration; measure cold container boot (~seconds) vs DO wake
   (~ms) before recommending for anything latency-sensitive.
3. **External compute via service bindings** — already possible today;
   document per-workload in examples when a real workload demands it.
4. **Smart Placement / regional hints** — platform feature, no codegen
   needed; user-side wrangler option documented in DEPLOY.md if relevant.

## Bottom line

Still's hybrid answer today: **JS on Workers for everything event-shaped**
(our measured wins are quota/latency/writes), **managed services via
bindings for storage/search/AI/orchestration**, **Wasm only where a
profile proves it**, and **Containers as the documented next rung** —
blocked by environment/plan/API-churn specifics above, not by design.
