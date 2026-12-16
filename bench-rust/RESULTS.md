# bench-rust — minimal Rust Cloudflare Worker (workers-rs) measurement

Minimal Rust equivalent of a ping handler, measured locally with
`wrangler dev --local` (workerd on this machine). **Nothing was deployed to
Cloudflare's edge.** All latencies below include local curl process startup,
a loopback TCP connection, and workerd's HTTP handling — they are local
floors, not edge numbers. Ratios/differences are the usable signal.

## What was built

Official workers-rs 0.9 template layout
(`templates/hello-world` in cloudflare/workers-rs, fetched 2026-12-12):

- `Cargo.toml` — `worker = "0.9"`, `worker-macros = "0.9"`, `[lib] crate-type =
  ["cdylib"]`, plus `[profile.release] opt-level = "z"`, `lto = true`,
  `codegen-units = 1`.
- `src/lib.rs` — one `#[event(fetch)]` handler, no Router, no serde structs
  (JSON bodies are built as strings; `content-type: application/json` set via
  `Response::builder()`):
  - `GET|POST /event/ping` → `200 {"ok":true}` (other methods → 405)
  - `GET /fib?n=<n>` → naive recursive `fib` (no memoisation), body
    `{"n":<n>,"result":<fib(n)>}`; missing/invalid `n` → 400, `n > 40` → 400
  - anything else → 404
- `wrangler.toml` — `main = "build/index.js"`, `compatibility_date =
  "2025-01-01"`, build command exactly as in the template:
  `cargo install -q "worker-build@^0.9" && worker-build --release`
  (`worker-build` emits `build/index.js` + `build/index_bg.wasm`, then runs
  wasm-opt and esbuild bundling).

There is deliberately **no Durable Object, no storage, no bindings** in this
worker: it measures the Rust/wasm handler floor only. It is *not*
feature-equivalent to the DO-based ping handlers in `bench-default/`
(storage `put` + `setAlarm` per ping). Compare accordingly.

## Environment

```
rustc 1.100.1 (20ddd0171 2026-11-25)
cargo 1.100.1 (3acc79c0c 2026-11-05)
wasm32-unknown-unknown target: installed
worker-build 0.9.0      (cargo install worker-build@0.9.0, 31.3s cold)
worker crate 0.9.0      (Cargo.lock; wasm-bindgen 0.2.130)
wrangler 4.173.1        (npx, resolved from ../node_modules in the repo root)
node v22.24.0
```

Note: `~/.cargo/bin` is not on the default PATH in this environment; every
cargo command below was run with `export PATH="$HOME/.cargo/bin:$PATH"`.

## Exact commands

```bash
export PATH="$HOME/.cargo/bin:$PATH"
cargo install worker-build@0.9.0                      # one-time, 31.3s
cd bench-rust
cargo build --release --target wasm32-unknown-unknown # raw .wasm (16.9s)
worker-build --release                                # build/ output (2.1s, incl. downloads)
npx wrangler dev --local --port 8793 --ip 127.0.0.1   # boot + serve (see below)
for i in $(seq 1 20); do
  curl -s -o /dev/null -w "%{time_total}\n" -X POST http://127.0.0.1:8793/event/ping
done
for i in $(seq 1 5); do
  curl -s -o /dev/null -w "%{time_total}\n" "http://127.0.0.1:8793/fib?n=28"
done
npx wrangler deploy --dry-run --outdir /tmp/still-rust-bench/dryrun-out  # bundle size only
```

Boot-ready was timed from spawning `wrangler dev` to the first HTTP 200 from
`GET /event/ping` (polled every 0.25s). Wrangler's `[build]` command runs
during boot: with a warm cargo cache `cargo install -q` is a ~0.04s no-op and
`worker-build --release` re-runs to "Finished in 0.04s" (cargo) + 0.27s
wasm-opt + esbuild. The first request then pays wasm isolate init — wrangler
logged `GET /event/ping 200 OK (251ms)` for that first hit in run 1. A fully
cold boot (no cargo cache) would add the 16.9s cargo build above.

## Endpoint verification (run 1)

```
GET  /event/ping      -> 200 application/json {"ok":true}
POST /event/ping      -> 200 application/json {"ok":true}
PUT  /event/ping      -> 405 {"ok":false,"error":"method not allowed"}
GET  /fib?n=10        -> 200 {"n":10,"result":55}
GET  /fib?n=28        -> 200 {"n":28,"result":317811}
GET  /nope            -> 404 {"ok":false,"error":"not found"}
```

## Results

### Boot-ready (`wrangler dev --local`, first HTTP 200, incl. worker-build)

| run | boot-ready |
|---|---|
| 1 | 2.652 s |
| 2 | 2.536 s |

### Ping latency (20× `curl -w %{time_total}`, fresh curl process per request)

Median = average of 10th/11th sorted values (`statistics.median`); the
10th-sorted value used by `scripts/latency-compare.sh` is also shown.

| run / request | median | 10th sorted | min | max | mean |
|---|---|---|---|---|---|
| run 1, POST `/event/ping` ×20 | **3.956 ms** | 3.950 ms | 3.603 ms | 4.826 ms | 4.017 ms |
| run 1, GET `/event/ping` ×20 | **3.842 ms** | 3.827 ms | 3.616 ms | 5.148 ms | 3.982 ms |
| run 2, POST `/event/ping` ×20 (repeat) | **4.171 ms** | 4.171 ms | 3.851 ms | 5.130 ms | — |

Raw run-1 POST seconds:
`0.004826 0.004031 0.004421 0.003733 0.004229 0.004644 0.003871 0.003963
0.003915 0.004534 0.003693 0.004260 0.003618 0.004148 0.003676 0.003950
0.003603 0.003961 0.003614 0.003641`

For context only: wrangler's own per-request log lines show 3–4 ms for these
pings, vs 7–10 ms in `bench-wrangler.log` for the hand-written JS Durable
Object ping (which does a storage put + alarm per ping — not equivalent work).

### fib latency (`GET /fib?n=28`, `curl -w %{time_total}`, incl. HTTP floor above)

| measurement | result |
|---|---|
| run 1, `fib?n=28` ×5 (median of 5) | **4.792 ms** total (raw s: 0.004829 0.004791 0.004792 0.004536 0.005071) |
| run 2, `fib?n=28` ×3 | 7.905 ms (first), then 4.901 ms, 5.027 ms |
| implied fib(28) compute (total − ping median ≈ 3.9–4.0 ms) | ≈ 0.8–0.9 ms (estimate, not directly instrumented) |

Scaling check (run 2, total curl time, medians of 3): fib(30) 6.695 ms,
fib(32) 10.535 ms, fib(35) 31.482 ms. The deltas over the ping floor grow by
≈×2.6 per +2 (φ²) and ≈×4.2 per +3 (φ³), confirming the naive recursion
really runs each time (no caching/memoisation). Cross-check in plain Node
(`bench-wasm/bench.mjs`, compute-only, no HTTP): JS fib(28) median 3.12 ms,
AssemblyScript wasm fib(28) median 2.29 ms — so the Rust-in-workerd figure
above is an HTTP-inclusive total and its ~0.9 ms delta is only an estimate.

### Bundle sizes

| artifact | bytes | KiB |
|---|---|---|
| `target/wasm32-unknown-unknown/release/still_bench_rust.wasm` (raw `cargo build`) | 1,126,363 | 1099.96 |
| `build/index_bg.wasm` (after worker-build's wasm-opt) | 346,670 | 338.55 |
| `build/index.js` (esbuild bundle + shim) | 21,306 | 20.81 |
| build/ JS+wasm total | 367,976 | 359.35 |
| `npx wrangler deploy --dry-run` report | **Total Upload: 371.48 KiB / gzip: 129.51 KiB** | |

(Wrangler's dry-run total is slightly larger than build/'s sum because its
own bundling emits a 33 KiB `index.js` + sourcemap. gzip-9 of
`index_bg.wasm` alone measured locally: 120,839 B.)

## Caveats

- Local workerd only (`--local`); no deployment, no edge network, no CPU
  limits enforced as on the paid/free Workers plans.
- Latencies are dominated by loopback HTTP + curl process startup (~4 ms
  floor even for the trivial ping); compute differences under ~1 ms are
  estimates by subtraction, not direct timings.
- Release profile is `opt-level = "z"`, `lto = true`, `codegen-units = 1`
  (size-oriented); worker-build additionally runs wasm-opt (which is where
  most of the 1,126,363 → 346,670 B reduction happens).
- Boot times assume a warm cargo cache (see above); cold-cache costs are
  listed separately (worker-build install 31.3s, cargo wasm build 16.9s).

## Cleanup

Dev servers were started only on port 8793 and killed after each run;
verified afterwards: `ss -ltnp | grep 8793` → free, no wrangler/workerd
processes from this bench remain. Build outputs live in `bench-rust/build/`
and `bench-rust/target/` (gitignored).

## Feature-equivalent DO variant (added after the pure-handler measurement)

The pure handler above does no storage. This variant adds the same work the
Still/JS baselines do per ping — store `lastSeen`, set an alarm 2s out — via a
real Durable Object, so latencies are comparable. Code changes (only in
`bench-rust/`):

- `src/lib.rs` — `#[durable_object(alarm)] pub struct PingHome { state: State,
  _env: Env }` implementing `worker::DurableObject`:
  - DO `fetch` `POST /event/ping`: `storage.put("lastSeen", now_ms)` then
    `storage.set_alarm(2000_i64)` (2s offset), returns `{"ok":true}`
  - DO `fetch` `GET /state`: returns `{"lastSeen":<ms|0>,"alerts":<n|0>}`
    from two storage gets
  - `alarm()`: if `now - lastSeen >= 2000`, increments storage key `alerts`
    by 1 (once; **no re-arm** — see differences below)
  - Worker routes added (pure `/event/ping` and `/fib` unchanged):
    `POST /do-ping` → `env.durable_object("PING_HOME")?.get_by_name("kitchen")?`
    then `stub.fetch_with_request(Request::new("https://do.internal/event/ping",
    Method::Post))`; `GET /do-state` likewise to `https://do.internal/state`.
    Wrong methods on these routes → 405 at the worker, before the DO.
- `wrangler.toml` — binding `PING_HOME` → class `PingHome`, migration
  `new_classes = ["PingHome"]` (tag `v1`). `new_classes`, not
  `new_sqlite_classes`, because storage is the KV-style
  `state.storage().put/get` API, not `state.storage().sql()`.

Difference from the JS baseline's alarm (honest semantics note): the
hand-written JS `Home.alarm()` in `bench-default/` re-arms `setAlarm(now+2000)`
and appends notification entries every 2s while silence continues. The Rust
variant above increments a counter once per alarm and does not re-arm, so
`alerts` stays at the incremented value until the next ping sets a new alarm.
Per-ping storage work is the same shape (1 put + 1 setAlarm).

### DO measurement commands

```bash
export PATH="$HOME/.cargo/bin:$PATH"
cd bench-rust
cargo build --release --target wasm32-unknown-unknown   # 2.01s (deps cached), 1,189,693 B
worker-build --release                                  # build/index_bg.wasm 407,706 B
rm -rf .wrangler                                        # clean local DO state (alerts starts at 0)
npx wrangler dev --local --port 8793 --ip 127.0.0.1     # boot-ready 2.615s (same poll definition)
curl -s -X POST http://127.0.0.1:8793/do-ping           # sanity/warmup
for i in $(seq 1 20); do
  curl -s -o /dev/null -w "%{time_total}\n" -X POST http://127.0.0.1:8793/do-ping
done
sleep 3; curl -s http://127.0.0.1:8793/do-state         # alarm verification
npx wrangler deploy --dry-run --outdir /tmp/still-rust-bench/dryrun-out-do
```

### DO ping latency (20× `curl -w %{time_total}`, POST `/do-ping`)

| run | median | 10th sorted | min | max | mean |
|---|---|---|---|---|---|
| run 1 | **8.567 ms** | 8.561 ms | 7.720 ms | 9.544 ms | 8.562 ms |
| run 2 (repeat burst) | **8.419 ms** | 8.310 ms | 7.726 ms | 9.180 ms | 8.458 ms |

Raw run-1 seconds:
`0.009544 0.008771 0.008277 0.008574 0.008139 0.008873 0.008218 0.007901
0.009110 0.008592 0.008392 0.009523 0.008053 0.008622 0.008368 0.009177
0.008561 0.008167 0.007720 0.008665`

Context (numbers supplied for the sibling baselines on the same local rig,
not re-measured here): Still ≈6.2–6.5 ms, hand-written JS ≈9.3–10.9 ms.
Rust DO at 8.4–8.6 ms sits between them, and ≈4.6 ms above the pure Rust
handler's 3.956 ms median — that delta is the DO stub RPC + `put` + `set_alarm`
path. Wrangler's own log lines agree: 7–9 ms per `POST /do-ping` (vs 3–4 ms
for the pure ping); the first `/do-state` took 14 ms (DO instance init).

### Alarm verification timeline (clean `.wrangler` state, singleton `kitchen`)

```
GET  /do-state  (initial)                  -> {"lastSeen":0,"alerts":0}
POST /do-ping   (1 sanity ping)            -> {"ok":true}
GET  /do-state  (immediately after)        -> {"lastSeen":1797103595760,"alerts":0}
GET  /do-ping / POST /do-state             -> 405 (worker-side)
POST /do-ping x20 (run 1 burst)
GET  /do-state  (immediately after burst)  -> {"lastSeen":1797103596075,"alerts":0}
sleep 3
GET  /do-state                             -> {"lastSeen":1797103596075,"alerts":1}   # alarm fired
sleep 2.5 more
GET  /do-state                             -> {"lastSeen":1797103596075,"alerts":1}   # no re-arm
POST /do-ping x20 (run 2 burst); sleep 3
GET  /do-state                             -> {"lastSeen":1797103601870,"alerts":2}   # increments again
```

### DO variant bundle sizes

| artifact | DO variant | pure handler (above) | delta |
|---|---|---|---|
| raw `cargo build` wasm | 1,189,693 B | 1,126,363 B | +63,330 B |
| `build/index_bg.wasm` | 407,706 B (398.15 KiB) | 346,670 B | +61,036 B |
| `build/index.js` | 25,160 B | 21,306 B | +3,854 B |
| build/ JS+wasm | 432,866 B (422.72 KiB) | 367,976 B | +64,890 B |
| `wrangler deploy --dry-run` | **Total Upload: 438.19 KiB / gzip: 148.79 KiB** | 371.48 KiB / 129.51 KiB | +66.71 / +19.28 KiB |

Dry-run also confirms the binding is recognised:
`env.PING_HOME (PingHome) Durable Object`.

### DO variant cleanup

Dev server killed via its process group after the run; verified
`ss -ltnp | grep 8793` → free and no 8793 processes remain. Local DO state
from this run lives in `bench-rust/.wrangler/` (gitignored) and was removed
before the run to start from `alerts=0`.
