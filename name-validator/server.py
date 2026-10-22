import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from validator import validate_name

MAX_BODY_BYTES = 1024


class Handler(BaseHTTPRequestHandler):
    server_version = "MolitvaNameValidator/1.0"

    def _json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._json(200, {"status": "ok"})
        else:
            self._json(404, {"error": "not_found"})

    def do_POST(self):
        if self.path != "/internal/v1/names/validate":
            self._json(404, {"error": "not_found"})
            return
        try:
            length = int(self.headers.get("content-length", "0"))
        except ValueError:
            length = 0
        if length < 2 or length > MAX_BODY_BYTES:
            self._json(400, {"error": "invalid_body"})
            return
        try:
            payload = json.loads(self.rfile.read(length))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._json(400, {"error": "invalid_json"})
            return
        self._json(200, {"data": validate_name(payload.get("text") if isinstance(payload, dict) else None)})

    def log_message(self, message, *args):
        print(f"{self.address_string()} {message % args}", flush=True)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8080"))
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
