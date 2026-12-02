#!/usr/bin/env node
// WP6 Firefox smoke test over WebDriver BiDi (built into Firefox; no geckodriver or other software needed):
// boot, cross-origin isolation, a click to start audio, a held key on the computer keyboard MIDI driver, and the
// analyser reading of the output. Skips (exit 0) if Firefox is not installed.
//
//   node wasm/test/firefox.mjs [--dist wasm/dist] [--firefox /Applications/Firefox.app/Contents/MacOS/firefox] [--out DIR]

import {spawn} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {startServer, sleep, parseArgs, tmpRoot, Checks} from "./lib/harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2), {
	dist: path.join(here, "..", "dist"),
	firefox: "/Applications/Firefox.app/Contents/MacOS/firefox",
	out: "",
	headed: false,
	timeout: "120",
});
const log = (line) => process.stdout.write(line + "\n");
if (!fs.existsSync(args.firefox)) {
	log(`[firefox] SKIP: ${args.firefox} not found`);
	process.exit(0);
}
const outDir = args.out || fs.mkdtempSync(path.join(tmpRoot, "rack-firefox-"));
fs.mkdirSync(outDir, {recursive: true});
const T = new Checks("firefox", log);
const check = T.check.bind(T);

const profile = fs.mkdtempSync(path.join(tmpRoot, "rack-firefox-profile-"));
fs.writeFileSync(path.join(profile, "user.js"), [
	// Let the AudioContext start without a gesture as well (the test also clicks)
	'user_pref("media.autoplay.default", 0);',
	'user_pref("media.autoplay.blocking_policy", 0);',
	'user_pref("browser.shell.checkDefaultBrowser", false);',
	'user_pref("browser.startup.homepage_override.mstone", "ignore");',
	'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
	'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
	'user_pref("app.update.disabledForTesting", true);',
	'user_pref("browser.aboutwelcome.enabled", false);',
].join("\n") + "\n");

const server = await startServer(args.dist);
const ffArgs = ["--profile", profile, "--no-remote", "--remote-debugging-port", "0", "--window-size", "1280,800", "about:blank"];
if (!args.headed) ffArgs.unshift("--headless");
const ff = spawn(args.firefox, ffArgs, {stdio: ["ignore", "pipe", "pipe"]});
let ffOut = "";
const wsUrl = await new Promise((resolve) => {
	const onData = (d) => {
		ffOut += d;
		const m = ffOut.match(/WebDriver BiDi listening on (ws:\/\/\S+)/);
		if (m) resolve(m[1]);
	};
	ff.stdout.on("data", onData);
	ff.stderr.on("data", onData);
	setTimeout(() => resolve(null), 45000);
});
if (!wsUrl) {
	// The browser itself did not come up (seen with Firefox 117 on macOS 27: it hangs at start-up without writing its
	// profile). That is an environment problem, not a Rack failure, so the suite is skipped rather than failed.
	log(`[firefox] SKIP: Firefox did not start its WebDriver BiDi listener within 45 s. Its output:\n${ffOut.trim()}`);
	ff.kill("SIGKILL");
	server.kill();
	await sleep(500);
	fs.rmSync(profile, {recursive: true, force: true});
	process.exit(0);
}

let exitCode = 1;
const consoleLines = [];
let ws;
try {
	ws = new WebSocket(wsUrl.replace(/\/?$/, "/session"));
	await new Promise((r, j) => {
		ws.addEventListener("open", r, {once: true});
		ws.addEventListener("error", j, {once: true});
	});
	let nextId = 1;
	const pending = new Map();
	ws.addEventListener("message", (ev) => {
		const msg = JSON.parse(ev.data);
		if (msg.id && pending.has(msg.id)) {
			const p = pending.get(msg.id);
			pending.delete(msg.id);
			msg.type === "error" ? p.reject(new Error(`${msg.error}: ${msg.message}`)) : p.resolve(msg.result);
			return;
		}
		if (msg.method === "log.entryAdded") {
			const text = msg.params.text || "";
			consoleLines.push(text);
			if (/Running window|Web Audio|error|Error|isolat/i.test(text) && !/favicon/.test(text)) log(`[page] ${msg.params.level}: ${text.slice(0, 300)}`);
		}
	});
	const send = (method, params = {}) => new Promise((resolve, reject) => {
		const id = nextId++;
		pending.set(id, {resolve, reject});
		ws.send(JSON.stringify({id, method, params}));
	});

	const session = await send("session.new", {capabilities: {}});
	log(`[firefox] ${session.capabilities.browserName} ${session.capabilities.browserVersion} (${args.headed ? "headed" : "headless"})`);
	await send("session.subscribe", {events: ["log.entryAdded"]});
	const tree = await send("browsingContext.getTree", {});
	const context = tree.contexts[0].context;
	const evaluate = async (expression) => {
		const r = await send("script.evaluate", {expression: `(async () => JSON.stringify(await (${expression})))()`, target: {context}, awaitPromise: true});
		if (r.type !== "success") throw new Error(`evaluate failed: ${JSON.stringify(r.exceptionDetails && r.exceptionDetails.text)}`);
		return r.result.value === undefined ? undefined : JSON.parse(r.result.value);
	};
	const shot = async (name) => {
		const r = await send("browsingContext.captureScreenshot", {context});
		const file = path.join(outDir, `${name}.png`);
		fs.writeFileSync(file, Buffer.from(r.data, "base64"));
		log(`[firefox] screenshot ${file}`);
	};
	const pointer = (actions) => send("input.performActions", {context, actions: [{type: "pointer", id: "mouse", parameters: {pointerType: "mouse"}, actions}]});
	const key = (actions) => send("input.performActions", {context, actions: [{type: "key", id: "keyboard", actions}]});

	await send("browsingContext.setViewport", {context, viewport: {width: 1280, height: 800}}).catch((e) => log(`[firefox] setViewport: ${e.message}`));
	const t0 = Date.now();
	await send("browsingContext.navigate", {context, url: server.url, wait: "complete"});
	while (!consoleLines.some((l) => /Running window/.test(l)) && Date.now() - t0 < +args.timeout * 1000) await sleep(200);
	const booted = consoleLines.some((l) => /Running window/.test(l));
	check("boots (Running window)", booted, `${((Date.now() - t0) / 1000).toFixed(1)} s`);
	const env = await evaluate("({isolated: crossOriginIsolated, sab: typeof SharedArrayBuffer, worklet: typeof AudioWorkletNode, userActivation: !!navigator.userActivation, message: document.getElementById('message').style.display === 'block' ? document.getElementById('message').textContent : null})");
	check("cross-origin isolated with SharedArrayBuffer", env.isolated && env.sab === "function", JSON.stringify(env));
	await sleep(3000);
	await shot("1_boot");
	if (booted) {
		// Click "Close" on the welcome tips (a user gesture), then hold Q
		await pointer([{type: "pointerMove", x: 863, y: 481}, {type: "pause", duration: 200}, {type: "pointerDown", button: 0}, {type: "pause", duration: 100}, {type: "pointerUp", button: 0}]);
		await sleep(2000);
		const s = await evaluate("RackWebAudio.stats()");
		check("AudioContext runs and the device thread streams", s.state === "running" && s.thread === "streaming", JSON.stringify({state: s.state, thread: s.thread, sampleRate: s.sampleRate, underruns: s.underruns, safety: s.safety}));
		await pointer([{type: "pointerMove", x: 1200, y: 700}]);
		await key([{type: "keyDown", value: "q"}]);
		await sleep(1500);
		const an = await evaluate("RackWebAudio.analyse(16384)");
		await shot("2_note_held");
		await key([{type: "keyUp", value: "q"}]);
		check("holding Q gives a tone with a harmonic of C3 (130.8 Hz) as the spectral peak", an && an.rms > 0.02 && Math.abs(an.peakHz / 130.81 - Math.round(an.peakHz / 130.81)) < 0.03, JSON.stringify(an));
		await sleep(3000);
		const s2 = await evaluate("RackWebAudio.stats()");
		check("no underruns over the test (after the initial adaptation)", s2.underruns - s.underruns <= 2, `${s2.underruns - s.underruns} underruns in ~5 s, safety margin ${s2.safety}, adapts ${s2.adapts}`);
		// File menu with a real click
		await pointer([{type: "pointerMove", x: 22, y: 14}, {type: "pause", duration: 200}, {type: "pointerDown", button: 0}, {type: "pause", duration: 100}, {type: "pointerUp", button: 0}]);
		await sleep(1500);
		await shot("3_file_menu");
	}
	const errors = consoleLines.filter((l) => /Uncaught|Aborted|RuntimeError/.test(l));
	check("no uncaught errors in the console", errors.length === 0, errors.slice(0, 3).join(" | "));
	await send("session.end", {}).catch(() => {});
	exitCode = T.failed.length ? 1 : 0;
}
catch (e) {
	check("no error", false, e.stack);
}
finally {
	ws?.close();
	ff.kill();
	server.kill();
	fs.writeFileSync(path.join(outDir, "firefox.log"), consoleLines.join("\n") + "\n");
	await sleep(1000);
	fs.rmSync(profile, {recursive: true, force: true});
}
log(`${T.summary()}. Output in ${outDir}`);
process.exit(exitCode);
