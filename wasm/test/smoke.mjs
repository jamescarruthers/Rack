#!/usr/bin/env node
// Browser smoke test: serves a dist directory with wasm/serve.py, loads it in headless Chrome through the
// DevTools protocol, collects the console of the page and its Workers (pthreads), waits for a log line,
// and saves a screenshot.
//
//   node wasm/test/smoke.mjs [--dist wasm/dist] [--wait "Running window"] [--settle 5] [--timeout 120]
//                            [--screenshot out.png] [--log out.log] [--chrome PATH] [--headed]
//                            [--eval "JS expression evaluated in the page after settling"]
//
// Exit code 0 if the wait pattern was seen and no uncaught exception was reported, 1 otherwise.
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
const profile = fs.mkdtempSync(path.join(process.env.SMOKE_TMPDIR || os.tmpdir(), "rack-smoke-"));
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

	if (args.eval) {
		const r = await send("Runtime.evaluate", {expression: args.eval, returnByValue: true, awaitPromise: true}, sessionId);
		record(`[smoke] eval: ${JSON.stringify(r.result.value !== undefined ? r.result.value : r.result)}`);
	}
	if (args.screenshot) {
		const shot = await send("Page.captureScreenshot", {format: "png"}, sessionId);
		fs.writeFileSync(args.screenshot, Buffer.from(shot.data, "base64"));
		record(`[smoke] screenshot ${args.screenshot}`);
	}
	record(`[smoke] uncaught exceptions: ${exceptions}`);
	exitCode = sawPattern && exceptions === 0 ? 0 : 1;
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
