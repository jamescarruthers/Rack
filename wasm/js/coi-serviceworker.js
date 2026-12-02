// Service worker that makes the page cross-origin isolated on static hosts that cannot send the
// Cross-Origin-Opener-Policy / Cross-Origin-Embedder-Policy headers (e.g. GitHub Pages). Rack needs
// SharedArrayBuffer (threads, audio), which browsers enable only for cross-origin isolated pages.
//
// It passes every request through to the network unchanged and adds COOP, COEP and CORP headers to the
// responses. wasm/shell.html registers it only when the page finds itself not isolated, then reloads once.
// Hosts that send the headers themselves (wasm/serve.py) never register it.
//
// Written for this project; same idea as coi-serviceworker (https://github.com/gzuidhof/coi-serviceworker).
// SPDX-License-Identifier: GPL-3.0-or-later (like the rest of Rack)

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
	const request = event.request;
	// Requests the browser makes with this mode must not be answered from the network
	if (request.cache === "only-if-cached" && request.mode !== "same-origin")
		return;
	event.respondWith((async () => {
		const response = await fetch(request);
		// Opaque and error responses cannot be rewritten
		if (response.status === 0 || response.type === "opaque" || response.type === "opaqueredirect")
			return response;
		const headers = new Headers(response.headers);
		headers.set("Cross-Origin-Opener-Policy", "same-origin");
		headers.set("Cross-Origin-Embedder-Policy", "require-corp");
		headers.set("Cross-Origin-Resource-Policy", "cross-origin");
		return new Response(response.body, {status: response.status, statusText: response.statusText, headers});
	})());
});
