# bench-counting — workerd counting-KV rig (Phase 4 E0)

A bench Durable Object that performs counted synchronous kv
operations inside workerd and reports ops, JSON-serialized bytes,
and wall time per iteration/op. Specs mirror Still's storage shapes:

- `small` — coalesced blob row (~200B): put+get per iteration
- `blob58` — blob with `fxSeen`-sized id array (~58KB): put+get
- `row98` — fxintent-sized done row (~98KB): put+get
- `notif` — journal row put (+delete every other): put/delete
- `list1000` — `list({prefix:"notif:"})` over 1000 seeded rows

Run via `node scripts/paired-bench.mjs --mode counting` (boots the
app with `wrangler dev --local`, rotates spec order across reps).
Rig label: `[LOCAL-WORKERD]`. This measures platform storage costs;
it does not instrument Still or the twin (their op/byte counts come
from the `[LOCAL-NODE]` counting rigs in `paired-bench --mode node-cpu`).
