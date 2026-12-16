#!/usr/bin/env bash
# Reproduce Stage 5C canary 500/1101 locally: fresh boot -> smoke ->
# kill -> wait (alarm overdue while down) -> restart same state dir ->
# ping/notifications/state. Logs captured for exception text.
set -u
APP=/tmp/s7-still
PORT=9301
rm -rf "$APP/.wrangler/state"
boot() {
  (cd "$APP" && npx wrangler dev --local --port $PORT --ip 127.0.0.1 > /tmp/p5-incident-boot.log 2>&1 & echo $! > /tmp/p5-incident.pid)
  for i in $(seq 1 60); do grep -q "Ready on" /tmp/p5-incident-boot.log 2>/dev/null && break; sleep 0.5; done
}
killserver() {
  kill $(cat /tmp/p5-incident.pid) 2>/dev/null
  sleep 2
  kill -9 $(cat /tmp/p5-incident.pid) 2>/dev/null
  sleep 1
}
echo "== boot 1 (fresh)"
boot
echo -n "ping: "; curl -s -m 15 -w " HTTP %{http_code}\n" -X POST http://127.0.0.1:$PORT/home/kitchen/event/ping
sleep 3
echo -n "notifications after alarm: "; curl -s -m 15 "http://127.0.0.1:$PORT/home/kitchen/notifications?limit=1000" | head -c 260; echo
killserver
echo "== server down 4s (alarm becomes overdue while down)"
sleep 4
echo "== boot 2 (restart, persisted state, overdue alarm)"
boot
echo -n "ping after restart: "; curl -s -m 15 -w " HTTP %{http_code}\n" -X POST http://127.0.0.1:$PORT/home/kitchen/event/ping
echo -n "state after restart: "; curl -s -m 15 -w " HTTP %{http_code}\n" http://127.0.0.1:$PORT/home/kitchen/state | head -c 300; echo
sleep 3
echo -n "notifications after restart+3s: "; curl -s -m 15 "http://127.0.0.1:$PORT/home/kitchen/notifications?limit=1000" | head -c 400; echo
echo "== wrangler log exceptions/errors:"
grep -iE "error|exception|1101|throw|failed" /tmp/p5-incident-boot.log | head -10
killserver
echo done
