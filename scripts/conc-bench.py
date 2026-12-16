#!/usr/bin/env python3
"""Concurrent HTTP bench against a booted wrangler-dev server.
Usage: conc-bench.py <port> <url-template with {i}> <label>
Measures: sequential warm percentiles, parallel same-instance, parallel distributed.
"""
import http.client
import json
import sys
import threading
import time

port = int(sys.argv[1])
template = sys.argv[2]  # e.g. http://127.0.0.1:8798/home/kitchen/event/ping or .../inst{i}/...
label = sys.argv[3]


def hit(i):
    url = template.format(i=i)
    # strip scheme/host
    path = url.split("/", 3)[3]
    path = "/" + path
    t0 = time.perf_counter()
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        conn.request("POST", path, body=b"")
        resp = conn.getresponse()
        resp.read()
        return (time.perf_counter() - t0) * 1000, resp.status
    finally:
        conn.close()


def pct(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(p * len(xs)))]


def run_parallel(url_i, workers=25, rounds=4):
    times = []
    errors = 0
    lock = threading.Lock()

    def worker(wid):
        nonlocal errors
        for _ in range(rounds):
            ms, status = hit(url_i(wid))
            with lock:
                times.append(ms)
                if status != 200:
                    errors += 1

    start = time.perf_counter()
    threads = [threading.Thread(target=worker, args=(i,)) for i in range(workers)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    elapsed = time.perf_counter() - start
    return {
        "requests": len(times),
        "errors": errors,
        "throughputReqPerSec": round(len(times) / elapsed, 1),
        "p50ms": round(pct(times, 0.50), 2),
        "p95ms": round(pct(times, 0.95), 2),
        "p99ms": round(pct(times, 0.99), 2),
    }


# Warm sequential percentiles (same instance i=0).
seq = []
for _ in range(100):
    ms, _ = hit(0)
    seq.append(ms)
out = {
    "label": label,
    "warmSequential": {
        "p50ms": round(pct(seq, 0.50), 2),
        "p95ms": round(pct(seq, 0.95), 2),
        "p99ms": round(pct(seq, 0.99), 2),
    },
    "parallelSameInstance25x4": run_parallel(lambda wid: 0),
    "parallelDistributed25x4": run_parallel(lambda wid: wid),
}
print(json.dumps(out, indent=2))
