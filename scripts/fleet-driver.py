#!/usr/bin/env python3
"""Fleet scenario driver: drives IDENTICAL HTTP scenarios at a Still app and
a hand-written TS app, compares normalized outcomes.
Usage: fleet-driver.py <still-base-url> <ts-base-url>
Scenario per implementation: 20 sensors x (2 readings + 1 ping), 1 duplicate
ping (same logical alert key), then poll aggregate + alerter state.
Reports driver HTTP request count + wall time per implementation (internal
RPC amplification is measured separately in bench-aggregate-workload.mjs).
"""
import json
import sys
import time
import urllib.request

UA = {"User-Agent": "curl/8.5.0"}


def call(base, path, method="GET", body=None, timeout=30):
    req = urllib.request.Request(base + path, method=method, data=body.encode() if body else None, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def normalize_agg(raw):
    # Still: {actor, fields:{tempC:{sum,count,mean,max,min,watermarks}}}
    # TS:    {sum,count,mean,max,min,watermarks}
    f = raw.get("fields", {}).get("tempC", raw)
    return {k: f.get(k) for k in ("sum", "count", "mean", "max", "min")}


def normalize_alerts(raw):
    # Still: {actor, state:{alerts}}  TS: {alerts}
    return raw.get("state", raw).get("alerts")


def run_scenario(label, base, run_id=""):
    counter = {"requests": 0}

    def timed(fn):
        counter["requests"] += 1
        return fn()

    suf = f"-{run_id}" if run_id else ""
    # Alerter instance is fixed by producer routing in both apps; its DO
    # storage persists across redeploys, so assert on the DELTA (+20).
    alerts_before = 0
    for _ in range(10):
        try:
            alerts_before = normalize_alerts(call(base, "/alerter/alerter/state")) or 0
            break
        except Exception:
            time.sleep(0.5)
    expected_alerts = alerts_before + 20
    t0 = time.perf_counter()
    for i in range(20):
        s = f"sensor-{i}{suf}"
        timed(lambda s=s: call(base, f"/sensor/{s}/event/reading", "POST", ""))
        timed(lambda s=s: call(base, f"/sensor/{s}/event/reading", "POST", ""))
        timed(lambda s=s: call(base, f"/sensor/{s}/event/ping", "POST", f"alert-{i}{suf}"))
    # duplicate logical alert (same key) — must not double-process
    timed(lambda: call(base, f"/sensor/sensor-3{suf}/event/ping", "POST", f"alert-3{suf}"))

    agg = None
    deadline = time.time() + 25
    while time.time() < deadline:
        try:
            agg = normalize_agg(timed(lambda: call(base, "/aggregate/sensor/state")))
        except Exception:
            agg = None
        if agg and agg.get("count") == 20:
            break
        time.sleep(0.5)

    alerts = None
    deadline = time.time() + 25
    while time.time() < deadline:
        try:
            alerts = normalize_alerts(timed(lambda: call(base, "/alerter/alerter/state")))
        except Exception:
            alerts = None
        if alerts == expected_alerts:
            break
        time.sleep(0.5)

    wall_ms = round((time.perf_counter() - t0) * 1000, 1)
    expected_agg = {"sum": 4040, "count": 20, "mean": 202, "max": 202, "min": 202}
    ok = agg == expected_agg and alerts == expected_alerts
    return {
        "label": label,
        "driverRequests": counter["requests"],
        "wallMs": wall_ms,
        "aggregate": agg,
        "alerts": alerts,
        "alertsBefore": alerts_before,
        "expectedAlerts": expected_alerts,
        "expectedAggregate": expected_agg,
        "ok": ok,
    }


def main():
    still_base, ts_base = sys.argv[1], sys.argv[2]
    run_id = sys.argv[3] if len(sys.argv) > 3 else ""
    out = {"scenario": "20 sensors x (2 readings + ping alert), 1 duplicate alert, aggregate+alerts poll",
           "runId": run_id,
           "still": run_scenario("still", still_base, run_id), "ts": run_scenario("ts", ts_base, run_id)}
    out["comparison"] = {
        "bothCorrect": out["still"]["ok"] and out["ts"]["ok"],
        "wallMsRatioTsOverStill": round(out["ts"]["wallMs"] / out["still"]["wallMs"], 2) if out["still"]["wallMs"] else None,
    }
    print(json.dumps(out, indent=2))
    if not out["comparison"]["bothCorrect"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
