#!/usr/bin/env python3
"""Serve Liquid Pill Player on localhost and open it in the default browser.

    python serve.py            # pick a free port, open the browser
    python serve.py --port 8765
    python serve.py --no-open  # just serve

A tiny local server is used (instead of double-clicking index.html) so the
page can read the video frames into its WebGL glass shader and seek smoothly
with HTTP Range requests. Everything stays on 127.0.0.1 and nothing is sent
anywhere.
"""

import argparse
import os
import re
import threading
import time
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def log_message(self, fmt, *args):  # keep the console quiet
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("Accept-Ranges", "bytes")
        super().end_headers()

    def do_GET(self):
        path = self.translate_path(self.path)
        rng = self.headers.get("Range")
        if not rng or os.path.isdir(path):
            return super().do_GET()

        match = RANGE_RE.match(rng.strip())
        if not match:
            return super().do_GET()

        try:
            size = os.path.getsize(path)
        except OSError:
            return self.send_error(404)

        start_s, end_s = match.groups()
        try:
            if start_s == "":
                if end_s == "":
                    return super().do_GET()
                start = max(0, size - int(end_s))
                end = size - 1
            else:
                start = int(start_s)
                end = int(end_s) if end_s else size - 1
        except ValueError:
            return super().do_GET()

        end = min(end, size - 1)
        if start > end or start >= size:
            self.send_response(416)
            self.send_header("Content-Range", f"bytes */{size}")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        try:
            with open(path, "rb") as f:
                f.seek(start)
                data = f.read(end - start + 1)
        except OSError:
            return self.send_error(404)

        self.send_response(206)
        self.send_header("Content-Type", self.guess_type(path))
        self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def make_server(port):
    if port:
        return Server(("127.0.0.1", port), Handler)
    return Server(("127.0.0.1", 0), Handler)


def main():
    parser = argparse.ArgumentParser(description="Serve Liquid Pill Player locally.")
    parser.add_argument("--port", type=int, default=8765,
                        help="port to listen on (default: 8765, or a free one if busy)")
    parser.add_argument("--no-open", action="store_true",
                        help="do not open a browser window")
    args = parser.parse_args()

    try:
        server = make_server(args.port)
    except OSError:
        # preferred port is busy; let the OS pick a free one
        server = make_server(0)

    host, port = server.server_address[:2]
    url = f"http://{host}:{port}/"
    print(f"Liquid Pill Player  ->  {url}")
    print("Press Ctrl+C to stop.")

    if not args.no_open:
        def open_browser():
            time.sleep(0.35)
            webbrowser.open(url)
        threading.Thread(target=open_browser, daemon=True).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
