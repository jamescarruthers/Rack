#!/usr/bin/env node
// WP5 plugin test, derived from wasm/test/smoke.mjs. Needs a build made with WASM_TEST=1 (exports from
// wasm/test/wp5_plugin_test.cpp). Loads the page in headless Chrome, takes a screenshot of the default patch,
// then (with --models) instantiates every model of every loaded plugin once: preview widget, Module +
// ModuleWidget added to the rack, a few frames drawn, removed. Prints one line per model with any exception
// and every warning/error log line emitted while that model existed, and writes a JSON report.
//
//   make -C wasm BUILD=build-wp5 WASM_TEST=1
//   node wasm/test/wp5_models.mjs --dist wasm/build-wp5/dist --models [--report out.json]
//        [--wait "Running window"] [--settle 5] [--timeout 120] [--screenshot default.png]
//        [--screenshot-after after.png] [--frames 4] [--keep "Fundamental/VCO,..."]
//        [--log out.log] [--chrome PATH] [--headed] [--eval "JS expression evaluated after settling"]
//
// --keep adds the listed models to the rack after the per-model loop (for a screenshot with --screenshot-after).
// Exit code 0 if the wait pattern was seen, no uncaught exception was reported and every model passed.
// Requires Node >= 22 (global WebSocket and fetch).

import {spawn} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2), {
	dist: path.join(here, "..", "dist"),
	wait: "Running window",
	settle: "5",
	timeout: "120",
	screenshot: "",
	log: "",
	chrome: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	headed: false,
	eval: "",
	models: false,
	report: "",
	frames: "4",
	keep: "",
	"screenshot-after": "",
	width: "1280",
	height: "800",
});

function parseArgs(argv, defaults) {
	const out = {...defaults};
	for (let i = 0; i < argv.length; i++) {
		const key = argv[i].replace(/^--/, "");
		if (!(key in defaults)) throw new Error(`Unknown option ${argv[i]}`);
		if (typeof defaults[key] === "boolean") out[key] = true;
		else out[key] = argv[++i];
	}
	return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lines = [];
function record(line) {
	lines.push(line);
	process.stdout.write(line + "\n");
}

// Start the server on a free port
const server = spawn("python3", [path.join(here, "..", "serve.py"), "--port", "0", "--dir", args.dist], {stdio: ["ignore", "pipe", "inherit"]});
const baseUrl = await new Promise((resolve, reject) => {
	let buf = "";
	server.stdout.on("data", (d) => {
		buf += d;
		const m = buf.match(/at (http:\/\/\S+)/);
		if (m) resolve(m[1]);
	});
	server.on("exit", (code) => reject(new Error(`serve.py exited with ${code}`)));
});

// Start Chrome
const profile = fs.mkdtempSync(path.join(process.env.SMOKE_TMPDIR || os.tmpdir(), "rack-wp5-"));
const chromeArgs = [
	`--user-data-dir=${profile}`,
	"--remote-debugging-port=0",
	"--no-first-run",
	"--no-default-browser-check",
	"--use-angle=swiftshader",
	"--enable-unsafe-swiftshader",
	"--autoplay-policy=no-user-gesture-required",
	`--window-size=${args.width},${args.height}`,
	"about:blank",
];
if (!args.headed) chromeArgs.unshift("--headless=new");
const chrome = spawn(args.chrome, chromeArgs, {stdio: ["ignore", "ignore", "pipe"]});
let chromeStderr = "";
chrome.stderr.on("data", (d) => (chromeStderr += d));

let exitCode = 1;
try {
	// Wait for the DevTools port
	const portFile = path.join(profile, "DevToolsActivePort");
	for (let i = 0; i < 200 && !fs.existsSync(portFile); i++) await sleep(100);
	const [port] = fs.readFileSync(portFile, "utf8").split("\n");
	const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();

	const ws = new WebSocket(version.webSocketDebuggerUrl);
	await new Promise((r) => ws.addEventListener("open", r, {once: true}));
	let nextId = 1;
	const pending = new Map();
	const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
		const id = nextId++;
		pending.set(id, {resolve, reject});
		ws.send(JSON.stringify({id, method, params, sessionId}));
	});

	let sawPattern = false;
	let exceptions = 0;
	const sessionNames = new Map();
	const waitRe = new RegExp(args.wait);

	const formatArg = (a) => (a.value !== undefined ? String(a.value) : a.description || a.type);
	ws.addEventListener("message", async (ev) => {
		const msg = JSON.parse(ev.data);
		if (msg.id && pending.has(msg.id)) {
			const p = pending.get(msg.id);
			pending.delete(msg.id);
			msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
			return;
		}
		const src = sessionNames.get(msg.sessionId) || "?";
		const p = msg.params;
		if (msg.method === "Target.attachedToTarget") {
			const name = p.targetInfo.type === "page" ? "page" : `${p.targetInfo.type}:${p.targetInfo.title || p.targetInfo.url}`.slice(0, 40);
			sessionNames.set(p.sessionId, name);
			send("Runtime.enable", {}, p.sessionId).catch(() => {});
			send("Target.setAutoAttach", {autoAttach: true, waitForDebuggerOnStart: false, flatten: true}, p.sessionId).catch(() => {});
		}
		else if (msg.method === "Runtime.consoleAPICalled") {
			const text = p.args.map(formatArg).join(" ");
			record(`[${src}] console.${p.type}: ${text}`);
			if (waitRe.test(text)) sawPattern = true;
		}
		else if (msg.method === "Runtime.exceptionThrown") {
			exceptions++;
			const d = p.exceptionDetails;
			record(`[${src}] UNCAUGHT EXCEPTION: ${d.exception ? d.exception.description : d.text} (${d.url || ""}:${d.lineNumber})`);
		}
		else if (msg.method === "Log.entryAdded") {
			record(`[${src}] log.${p.entry.level}: ${p.entry.text} ${p.entry.url || ""}`);
		}
	});

	const {targetId} = await send("Target.createTarget", {url: "about:blank"});
	const {sessionId} = await send("Target.attachToTarget", {targetId, flatten: true});
	sessionNames.set(sessionId, "page");
	await send("Runtime.enable", {}, sessionId);
	await send("Log.enable", {}, sessionId);
	await send("Page.enable", {}, sessionId);
	await send("Target.setAutoAttach", {autoAttach: true, waitForDebuggerOnStart: false, flatten: true}, sessionId);
	await send("Emulation.setDeviceMetricsOverride", {width: +args.width, height: +args.height, deviceScaleFactor: 1, mobile: false}, sessionId);
	record(`[smoke] loading ${baseUrl}`);
	await send("Page.navigate", {url: baseUrl}, sessionId);

	const t0 = Date.now();
	while (!sawPattern && Date.now() - t0 < args.timeout * 1000) await sleep(200);
	record(sawPattern ? `[smoke] saw /${args.wait}/ after ${((Date.now() - t0) / 1000).toFixed(1)} s` : `[smoke] TIMEOUT waiting for /${args.wait}/`);
	await sleep(args.settle * 1000);

	if (args.screenshot) {
		const shot = await send("Page.captureScreenshot", {format: "png"}, sessionId);
		fs.writeFileSync(args.screenshot, Buffer.from(shot.data, "base64"));
		record(`[smoke] screenshot ${args.screenshot}`);
	}
	let modelsFailed = 0;
	if (args.models) {
		const t = await send("Runtime.evaluate", {expression: "Module._rack_wasm_test_plugins(), globalThis.rackTestResult", returnByValue: true}, sessionId);
		record(`[wp5] static plugins: ${JSON.stringify(t.result.value)}`);
		const expr = `(async () => {
			const frames = (n) => new Promise((resolve) => {
				let k = 0;
				const f = () => (++k >= n ? resolve() : requestAnimationFrame(f));
				requestAnimationFrame(f);
			});
			const n = Module._rack_wasm_test_model_count();
			const out = [];
			for (let i = 0; i < n; i++) {
				globalThis.wp5Progress = {i, n, t: performance.now()};
				Module._rack_wasm_test_add(i);
				const add = globalThis.rackTestResult;
				// Draw at least --frames frames, then until all framebuffers have rendered (max 300 frames)
				let drawn = 0;
				while (drawn < ${+args.frames} || (Module._rack_wasm_test_pending() > 0 && drawn < 300)) {
					await frames(1);
					drawn++;
				}
				Module._rack_wasm_test_remove();
				globalThis.rackTestResult.frames = drawn;
				const remove = globalThis.rackTestResult;
				out.push({add, remove});
			}
			return out;
		})()`;
		// WP6: one run under heavy machine load never finished this evaluation. Bound it, and say where it stopped.
		const loopTimeout = 600000;
		let r = await Promise.race([
			send("Runtime.evaluate", {expression: expr, returnByValue: true, awaitPromise: true}, sessionId),
			sleep(loopTimeout).then(() => null),
		]);
		if (!r) {
			const p = await Promise.race([
				send("Runtime.evaluate", {expression: "JSON.stringify({progress: globalThis.wp5Progress, now: performance.now(), hidden: document.hidden, visibility: document.visibilityState})", returnByValue: true}, sessionId),
				sleep(10000).then(() => ({result: {value: "(the page did not answer within 10 s: main thread blocked)"}})),
			]);
			r = {exceptionDetails: {text: `model loop did not finish within ${loopTimeout / 1000} s: ${p.result.value}`}};
		}
		await sleep(1000);
		if (r.exceptionDetails) {
			record(`[wp5] model loop threw: ${JSON.stringify(r.exceptionDetails).slice(0, 2000)}`);
			modelsFailed++;
		}
		const results = r.result.value || [];
		// Attribute warning/error log lines to the model that was alive when they were printed
		const logsByModel = new Map();
		let current = null;
		for (const line of lines) {
			let m = line.match(/WP5TEST begin (\S+)/);
			if (m) { current = m[1]; logsByModel.set(current, []); continue; }
			m = line.match(/WP5TEST end (\S+)/);
			if (m) { current = null; continue; }
			if (current && /warn|error|fatal|exception|abort/i.test(line)) logsByModel.get(current).push(line);
		}
		const report = [];
		for (const {add, remove} of results) {
			const name = add.model;
			const logs = logsByModel.get(name) || [];
			const ok = add.ok === true && remove.ok === true && logs.length === 0;
			if (!ok) modelsFailed++;
			report.push({model: name, ok, add, remove, logs});
			record(`[wp5] ${ok ? "PASS" : "FAIL"} ${name} size=${JSON.stringify(add.size)} menuItems=${add.menuItems} framebuffers=${remove.framebuffersRendered}/${remove.framebuffers} frames=${remove.frames}${add.error ? " error=" + add.error : ""}${remove.error ? " error=" + remove.error : ""}${logs.length ? " logs=" + JSON.stringify(logs) : ""}`);
		}
		record(`[wp5] models tested: ${results.length}, failed: ${modelsFailed}`);
		if (args.report) fs.writeFileSync(args.report, JSON.stringify(report, null, "\t"));
	}
	if (args.keep) {
		const slugs = JSON.stringify(args.keep.split(","));
		const expr = `(async () => {
			const n = Module._rack_wasm_test_model_count();
			const want = ${slugs};
			const names = [];
			for (let i = 0; i < n; i++) {
				// _add leaves the module in the rack until _remove is called
				Module._rack_wasm_test_add(i);
				const name = globalThis.rackTestResult.model;
				if (!want.includes(name)) Module._rack_wasm_test_remove();
				else names.push(name);
			}
			await new Promise((r) => setTimeout(r, 2000));
			return names;
		})()`;
		const r = await send("Runtime.evaluate", {expression: expr, returnByValue: true, awaitPromise: true}, sessionId);
		record(`[wp5] kept: ${JSON.stringify(r.result.value)}`);
	}
	if (args["screenshot-after"]) {
		const shot = await send("Page.captureScreenshot", {format: "png"}, sessionId);
		fs.writeFileSync(args["screenshot-after"], Buffer.from(shot.data, "base64"));
		record(`[smoke] screenshot ${args["screenshot-after"]}`);
	}

	if (args.eval) {
		const r = await send("Runtime.evaluate", {expression: args.eval, returnByValue: true, awaitPromise: true}, sessionId);
		record(`[smoke] eval: ${JSON.stringify(r.result.value !== undefined ? r.result.value : r.result)}`);
	}
	record(`[smoke] uncaught exceptions: ${exceptions}`);
	exitCode = sawPattern && exceptions === 0 && modelsFailed === 0 ? 0 : 1;
	ws.close();
}
catch (e) {
	record(`[smoke] ERROR ${e.stack}`);
	if (chromeStderr) record(chromeStderr.slice(-2000));
}
finally {
	chrome.kill();
	server.kill();
	if (args.log) fs.writeFileSync(args.log, lines.join("\n") + "\n");
	await sleep(300);
	fs.rmSync(profile, {recursive: true, force: true});
}
process.exit(exitCode);
