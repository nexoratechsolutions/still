#!/usr/bin/env python3
"""Production sustained-load head-to-head: Still sentinel vs hand-written
JS DO baseline (bench-default), interleaved on one rig for 60s.
20 client threads round-robin arms (still-ping / jsdo-ping) so temporal
drift and network conditions are shared. Reports per-arm req/s, p50/p95/p99,
errors. Cold first-ping is measured separately by redeploying each worker
and timing the first ping (see docs; wrangler Startup Time is also captured
by the calling shell script).
Usage: bench-prod-sustained.py <still-base> <js-base> [seconds] [threads]
"""
import json
import sys
import threading
import time
import urllib.request

STILL = sys.argv[1] + "/home/kitchen/event/ping"
JS = sys.argv[2] + "/event/ping"
SECONDS = float(sys.argv[3]) if len(sys.argv) > 3 else 60
THREADS = int(sys.argv[4]) if len(sys.argv) > 4 else 20

arms = {"still": [], "jsdo": []}
errors = {"still": 0, "jsdo": 0}
lock = threading.Lock()
deadline = time.perf_counter() + SECONDS


def hit(url):
    req = urllib.request.Request(url, method="POST", headers={"User-Agent": "curl/8.5.0"})
    t0 = time.perf_counter()
    with urllib.request.urlopen(req, timeout=30) as r:
        r.read()
    return (time.perf_counter() - t0) * 1000


def worker(wid):
    turn = wid % 2
    while time.perf_counter() < deadline:
        name, url = ("still", STILL) if turn == 0 else ("jsdo", JS)
        turn = 1 - turn
        try:
            ms = hit(url)
            with lock:
                arms[name].append(ms)
        except Exception:
            with lock:
                errors[name] += 1


def pct(xs, p):
    xs = sorted(xs)
    return round(xs[min(len(xs) - 1, int(p * len(xs)))], 1) if xs else None


threads = [threading.Thread(target=worker, args=(i,)) for i in range(THREADS)]
t0 = time.perf_counter()
for t in threads:
    t.start()
for t in threads:
    t.join()
wall = time.perf_counter() - t0

out = {"seconds": SECONDS, "threads": THREADS, "wallS": round(wall, 1), "arms": {}}
for name, xs in arms.items():
    out["arms"][name] = {
        "requests": len(xs),
        "errors": errors[name],
        "reqPerSec": round(len(xs) / SECONDS, 1),
        "p50ms": pct(xs, 0.50),
        "p95ms": pct(xs, 0.95),
        "p99ms": pct(xs, 0.99),
        "maxMs": round(max(xs), 1) if xs else None,
    }
print(json.dumps(out, indent=2))
