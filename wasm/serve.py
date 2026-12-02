#!/usr/bin/env python3
"""Development server for the wasm build.

Sends the Cross-Origin-Opener-Policy and Cross-Origin-Embedder-Policy headers that browsers require
before they enable SharedArrayBuffer (needed by Emscripten pthreads), and disables caching.

    python3 wasm/serve.py [--port 8000] [--dir wasm/dist] [--bind 127.0.0.1]

--port 0 picks a free port; the chosen URL is printed on the first line of output.
"""

import argparse
import functools
import http.server
import os
import sys


class Handler(http.server.SimpleHTTPRequestHandler):
	extensions_map = {
		**http.server.SimpleHTTPRequestHandler.extensions_map,
		".js": "text/javascript",
		".mjs": "text/javascript",
		".wasm": "application/wasm",
		".data": "application/octet-stream",
	}

	def end_headers(self):
		self.send_header("Cross-Origin-Opener-Policy", "same-origin")
		self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
		self.send_header("Cross-Origin-Resource-Policy", "same-origin")
		self.send_header("Cache-Control", "no-store")
		super().end_headers()


def main():
	here = os.path.dirname(os.path.abspath(__file__))
	parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
	parser.add_argument("--port", type=int, default=8000)
	parser.add_argument("--bind", default="127.0.0.1")
	parser.add_argument("--dir", default=os.path.join(here, "dist"))
	args = parser.parse_args()

	directory = os.path.abspath(args.dir)
	if not os.path.isfile(os.path.join(directory, "index.html")):
		sys.exit(f"{directory}/index.html not found. Run `make -C wasm` first.")

	handler = functools.partial(Handler, directory=directory)
	server = http.server.ThreadingHTTPServer((args.bind, args.port), handler)
	host, port = server.server_address[:2]
	print(f"Serving {directory} at http://{host}:{port}/", flush=True)
	try:
		server.serve_forever()
	except KeyboardInterrupt:
		pass


if __name__ == "__main__":
	main()
