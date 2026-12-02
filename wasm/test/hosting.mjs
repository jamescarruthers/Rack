#!/usr/bin/env node
// WP6 hosting test: the page on hosts other than wasm/serve.py, and its messages when a requirement is missing.
//
//   node wasm/test/hosting.mjs [--dist wasm/dist] [--out DIR]
//
// 1. Static server without COOP/COEP headers (python3 -m http.server): the page registers coi-serviceworker.js,
//    reloads once, and boots cross-origin isolated.
// 2. The same with ?coi=0 (service worker disabled): an explanation instead of a blank page.
// 3. WebGL 2 unavailable (Chrome --disable-webgl2): an explanation.
// 4. Compressed delivery: a server that sends Content-Encoding: gzip for Rack.wasm, Rack.data and Rack.js (with
//    COOP/COEP): boots, and the loading indicator shows progress.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import {fileURLToPath} from "node:url";
import {launch, startServer, sleep, parseArgs, tmpRoot, DEFAULT_CHROME, Checks} from "./lib/harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2), {
	dist: path.join(here, "..", "dist"),
	out: "",
	chrome: DEFAULT_CHROME,
	headed: false,
	timeout: "120",
});
const outDir = args.out || fs.mkdtempSync(path.join(tmpRoot, "rack-hosting-"));
fs.mkdirSync(outDir, {recursive: true});
const log = (line, kind) => {
	if (kind === "console" && !/Running window|isolation|service|error/i.test(line)) return;
	process.stdout.write(line + "\n");
};
const T = new Checks("hosting", log);
const check = T.check.bind(T);

const messageText = (page) => page.evaluate("(() => { const m = document.getElementById('message'); return m && m.style.display === 'block' ? m.textContent : null; })()");

async function withPage(opts, fn) {
	const page = await launch({chrome: args.chrome, headed: args.headed, autoplay: "allow", log, ...opts});
	try {
		await fn(page);
	}
	catch (e) {
		check("no error", false, e.stack);
	}
	finally {
		await page.close();
	}
}

/** Static server with gzip Content-Encoding for every file, plus COOP/COEP. Records what it sent. */
function gzipServer(dir) {
	const sent = [];
	const types = {".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".data": "application/octet-stream"};
	const cache = new Map();
	const server = http.createServer((req, res) => {
		const name = decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/$/, "/index.html");
		const file = path.join(dir, path.normalize(name));
		if (!file.startsWith(dir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
			res.writeHead(404);
			res.end();
			return;
		}
		if (!cache.has(file)) cache.set(file, zlib.gzipSync(fs.readFileSync(file), {level: 6}));
		const body = cache.get(file);
		sent.push({name, bytes: body.length, raw: fs.statSync(file).size});
		res.writeHead(200, {
			"Content-Type": types[path.extname(file)] || "application/octet-stream",
			"Content-Encoding": "gzip",
			"Content-Length": body.length,
			"Cross-Origin-Opener-Policy": "same-origin",
			"Cross-Origin-Embedder-Policy": "require-corp",
			"Cache-Control": "no-store",
		});
		res.end(body);
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({url: `http://127.0.0.1:${server.address().port}/`, sent, kill: () => server.close()})));
}

const dist = path.resolve(args.dist);
let exitCode = 1;
try {
	// 1. No headers: service worker
	{
		const server = await startServer(dist, {plain: true});
		await withPage({}, async (page) => {
			const mark = await page.navigate(server.url);
			await page.waitConsole(/Running window/, mark, +args.timeout * 1000);
			await sleep(1500);
			const r = await page.evaluate("({isolated: crossOriginIsolated, controlled: !!navigator.serviceWorker.controller, nav: performance.getEntriesByType('navigation')[0].type})");
			await page.screenshot(path.join(outDir, "1_static_host.png"));
			check("static host without headers: boots cross-origin isolated through the service worker after one reload", r.isolated && r.controlled && r.nav === "reload", JSON.stringify(r));
			// A second visit is controlled from the start (no reload)
			const mark2 = await page.navigate(server.url);
			await page.waitConsole(/Running window/, mark2, +args.timeout * 1000);
			const r2 = await page.evaluate("({isolated: crossOriginIsolated, nav: performance.getEntriesByType('navigation')[0].type})");
			check("static host: next visit is isolated without a reload", r2.isolated && r2.nav === "navigate", JSON.stringify(r2));
		});
		// 2. Service worker disabled
		await withPage({}, async (page) => {
			await page.navigate(server.url + "?coi=0");
			await sleep(3000);
			const m = await messageText(page);
			await page.screenshot(path.join(outDir, "2_no_isolation.png"));
			check("no isolation and no service worker: the page explains why", m && /Cross-origin isolation/.test(m), JSON.stringify(m && m.slice(0, 100)));
		});
		server.kill();
	}

	// 3. No WebGL 2
	{
		const server = await startServer(dist);
		await withPage({extraArgs: ["--disable-webgl2"]}, async (page) => {
			await page.navigate(server.url);
			await sleep(3000);
			const m = await messageText(page);
			await page.screenshot(path.join(outDir, "3_no_webgl2.png"));
			check("WebGL 2 unavailable: the page explains why", m && /WebGL 2/.test(m), JSON.stringify(m && m.slice(0, 100)));
		});
		server.kill();
	}

	// 4. gzip
	{
		const server = await gzipServer(dist);
		await withPage({}, async (page) => {
			await page.send("Page.addScriptToEvaluateOnNewDocument", {source: "window.__progress = []; new MutationObserver(() => { const s = document.getElementById('status'); if (s) __progress.push(s.textContent); }).observe(document, {subtree: true, childList: true, characterData: true});"});
			const mark = await page.navigate(server.url);
			await page.waitConsole(/Running window/, mark, +args.timeout * 1000);
			const progress = await page.evaluate("[...new Set(__progress)]");
			const sent = server.sent.filter((s) => /Rack\.(wasm|data|js)$/.test(s.name));
			check("gzip Content-Encoding: boots", true, sent.map((s) => `${s.name} ${(s.raw / 1048576).toFixed(2)} MB -> ${(s.bytes / 1048576).toFixed(2)} MB`).join(", "));
			check("loading indicator shows download progress", progress.some((p) => /Downloading Rack \(\d/.test(p)), JSON.stringify(progress.slice(0, 6)));
		});
		server.kill();
	}
	exitCode = T.failed.length ? 1 : 0;
}
catch (e) {
	check("no error", false, e.stack);
}
log(`${T.summary()}. Screenshots in ${outDir}`, "result");
process.exit(exitCode);
