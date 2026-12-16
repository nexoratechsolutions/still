#!/usr/bin/env python3
"""Test webhook receiver: POST /hook records bodies to /tmp/webhook-hits.jsonl.
If /tmp/webhook-down exists, responds 500 without recording (simulates outage)."""
import http.server
import os


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length).decode("utf-8", "replace") if length else ""
        if os.path.exists("/tmp/webhook-down"):
            self.send_response(500)
            self.end_headers()
            return
        with open("/tmp/webhook-hits.jsonl", "a") as f:
            f.write(body.replace("\n", " ") + "\n")
        self.send_response(200)
        self.end_headers()

    def do_GET(self):
        hits = 0
        try:
            hits = sum(1 for _ in open("/tmp/webhook-hits.jsonl"))
        except FileNotFoundError:
            pass
        data = str(hits).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


http.server.HTTPServer(("127.0.0.1", 8899), Handler).serve_forever()
