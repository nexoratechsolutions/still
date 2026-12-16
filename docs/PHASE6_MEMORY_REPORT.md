# Phase 6 Priority 3: memory and allocation measurement (2026-12-14)

Question: can Still's memory behavior be measured well enough to compare
against equivalent JavaScript, and what does it show? Until this rig, the
honest answer was "unproven": retained-heap proxies existed, but no valid
allocation-rate measurement. This report builds the rig, publishes what it
can and cannot measure, and makes no claim the instrumentation does not
support.

## Rig

`scripts/bench-memory.mjs`, `[LOCAL-NODE]`, one arm per fresh process:

```bash
node --expose-gc scripts/bench-memory.mjs still
node --expose-gc scripts/bench-memory.mjs js
```

Output: `results/p6-memory/<arm>.json` (three runs per arm preserved).

Workload: 120,000 ping events at 60 s simulated spacing on the
sentinel-Home shape (state `lastSeen`, interval-expectation metadata,
per-day budget counters), after a 5,000-op warmup kept outside every
measured window. Budgets are sized large in both arms so the workload
stays on the admitted path.

Equivalence scope, stated plainly: both arms use the same `MemoryStore`
and perform the same logical store operations per ping (budget bumps,
state write, expectation metadata update with capped interval history).
The Still arm is the real `Engine` (from `dist/`). The JS arm is a
hand-written handler performing those operations directly; it models the
twin's store operations, including a per-op ISO date string for the day
key. The `BlobKvStore` coalescing layer and workerd SQLite serialization
are out of scope for this rig; storage operation counts and bytes are
measured by the counting rigs. A generated-app-level in-process
comparison is not possible in Node because generated classes import
`cloudflare:workers`.

Instrumentation (real measurement, not proxies):

- **Allocation sampling**: V8 `HeapProfiler` precise sampling via the
  inspector protocol, started after warmup (inspector self-warmup cycle
  discarded), interval 2048 B.
- **GC events**: `PerformanceObserver('gc')`, flushed with a delay
  before disconnect. Forced `global.gc()` calls from the retained-heap
  cycles appear as major events (16 per run in both arms, by
  construction) and are reported separately from minor scavenges.
- **Retained heap**: `v8.getHeapStatistics().used_heap_size` after two
  forced GCs every 15,000 ops.
- **Peak**: `heapUsed` sampled every 1,000 ops.

## Results (3 runs per arm, medians)

| Measure | Still Engine | JS model | Reading |
|---|---:|---:|---|
| Wall time, 120k ops | 149 to 154 ms | 219 to 223 ms | Model-dependent (see limitations) |
| Retained heap after GC | 5,113 KiB, flat | 4,946 KiB, flat | Still +167 KiB (+3.4%), no growth in either arm |
| Peak sampled heapUsed | 8,612 KiB | 6,962 KiB | Still higher transient high-water |
| Minor GCs (kind 1) | 16 every run | 65 every run | JS model scavenges 4x as often |
| Forced major GCs | 16 | 16 | By construction (retained cycles) |
| GC total duration | about 34 ms | about 35 ms | Dominated by forced GCs, both arms |
| Sampled allocation bytes | 107 to 117 KiB | 108 to 133 KiB | **Not reliable. See blind spot below.** |

Top allocating functions (sampled, Still arm): `budgetCount`, `set`,
`handleEvent`, `recomputeNextAlarm`. The JS model's sampled leaders are
its own handler frames. Sampling totals overlap between arms across runs
and are not used for any claim.

## The sampling blind spot (methodology finding)

HeapProfiler allocation sampling totals contradict the GC evidence:
the JS model scavenges 4x as often (its per-op churn is young-generation
string and array allocation, for example the ISO day string and interval
array copies), yet its sampled byte total is in the same noise band as
Still's. V8 allocation sampling at these intervals undercounts
short-lived young-generation allocations, which are exactly what a
per-operation allocation comparison needs to count. A first rig version
also demonstrated two further traps: sampling started before arm
construction attributes inspector-internal allocations to the workload,
and disconnecting the GC observer without a flush delay records zero
events. Both are fixed in the shipped harness (warmup exclusion,
observer flush delay).

## Conclusions

- **Retained heap is measurable and measured**: flat over 120,000 ops in
  both arms (no growth or leak signature), with the Still engine arm
  retaining about 167 KiB more (+3.4%) than the JS model. That delta is
  consistent with engine config/index structures held per instance. It
  is a retained-size observation at this scale, not a per-operation
  allocation claim.
- **GC minor-scavenge frequency is measurable**: 16 vs 65 events over
  the same admitted workload, stable across repeats. In this model the
  hand-written handler allocates more short-lived young-generation
  garbage per op (date strings, array spreads). The model caveat is
  real (its day-key computation is its own choice), so this is reported
  as a rig observation, not a general memory advantage claim.
- **Allocation rate per operation remains unproven.** The available
  sampling instrumentation cannot reliably count small short-lived
  allocations in this environment. No allocation-rate or
  memory-efficiency claim over JavaScript is made. A future rig needs
  either heap-snapshot allocation diffing with GC disabled during the
  window (distorts behavior) or a workerd-level allocation counter,
  neither of which exists today.

## Limitations

- `[LOCAL-NODE]` in-process only. Workerd heap behavior, SQLite
  serialization buffers, and storage cloning in generated apps are
  separate measurements (counting rigs cover ops and bytes).
- The JS arm is an independent model of the twin's operations, not the
  generated-app twin itself (which requires `cloudflare:workers`).
  Wall-time differences partly reflect model choices such as ISO string
  day keys and are not reported as a performance result.
- Peak heap sampled every 1,000 ops includes inspector and observer
  overhead, identical across arms by construction but not zero.

Reproduce with the two commands above (add `--expose-gc`).
