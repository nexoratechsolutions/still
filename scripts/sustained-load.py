#!/usr/bin/env python3
"""Sustained parallel load against a booted wrangler-dev server.
Usage: sustained-load.py <port> <url-template {i}> <seconds> <concurrency> <label>
Prints windowed throughput (10s windows) + final percentile summary as JSON.
"""
import http.client
import json
import sys
import threading
import time

port = int(sys.argv[1])
template = sys.argv[2]
seconds = float(sys.argv[3])
workers = int(sys.argv[4])
label = sys.argv[5]

deadline = time.perf_counter() + seconds
times = []
errors = 0
completed = 0
lock = threading.Lock()


def hit(i):
    path = "/" + template.format(i=i).split("/", 3)[3]
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        t0 = time.perf_counter()
        conn.request("POST", path, body=b"")
        resp = conn.getresponse()
        resp.read()
        return (time.perf_counter() - t0) * 1000, resp.status
    finally:
        conn.close()


def worker(wid):
    global errors, completed
    while time.perf_counter() < deadline:
        ms, status = hit(wid)
        with lock:
            times.append(ms)
            completed += 1
            if status != 200:
                errors += 1


threads = [threading.Thread(target=worker, args=(i,)) for i in range(workers)]
start = time.perf_counter()
for t in threads:
    t.start()
windows = []
last_count = 0
last_t = start
while time.perf_counter() < deadline:
    time.sleep(10)
    now = time.perf_counter()
    with lock:
        c = completed
    windows.append(round((c - last_count) / (now - last_t), 1))
    last_count = c
    last_t = now
for t in threads:
    t.join()
elapsed = time.perf_counter() - start
times_sorted = sorted(times)


def pct(p):
    return round(times_sorted[min(len(times_sorted) - 1, int(p * len(times_sorted)))], 2)


print(json.dumps({
    "label": label,
    "seconds": round(elapsed, 1),
    "requests": completed,
    "errors": errors,
    "throughputReqPerSec": round(completed / elapsed, 1),
    "windowThroughputReqPerSec": windows,
    "p50ms": pct(0.50),
    "p95ms": pct(0.95),
    "p99ms": pct(0.99),
}, indent=2))
