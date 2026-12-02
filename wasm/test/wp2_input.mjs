#!/usr/bin/env node
// WP2 window/input test: drives the wasm build in headless Chrome through the DevTools protocol with synthesized mouse,
// wheel and keyboard input, and saves a screenshot after each step for inspection.
//
//   node wasm/test/wp2_input.mjs [--dist wasm/build-wp2/dist] [--out DIR] [--width 1100] [--height 700] [--scale 2]
//                                [--platform other|mac] [--steps steps.mjs] [--chrome PATH] [--headed]
//                                [--angle swiftshader|metal]
//
// --platform sets ?rackPlatform= (Cmd or Ctrl as the shortcut modifier); default "other" (Ctrl).
// --steps loads a module whose default export is `async (t) => {...}` and runs it instead of the built-in sequence.
// `t` has: mouseMove(x, y), click(x, y, opts), drag(x0, y0, x1, y1, opts), wheel(x, y, dx, dy, opts),
// key(name, opts), type(text), shot(name), evaluate(expr), sleep(ms), frames(n), log(msg), mods.
// Coordinates are CSS pixels. Exit code 0 if every check passed and no uncaught exception was reported.
// Requires Node >= 22.

import {spawn} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2), {
	dist: path.join(here, "..", "build-wp2", "dist"),
	out: path.join(os.tmpdir(), "rack-wp2"),
	width: "1100",
	height: "700",
	scale: "2",
	platform: "other",
	steps: "",
	timeout: "120",
	chrome: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	angle: "metal",
	headed: false,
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
fs.mkdirSync(args.out, {recursive: true});
const logLines = [];
function record(line) {
	logLines.push(line);
	process.stdout.write(line + "\n");
}

const server = spawn("python3", [path.join(here, "..", "serve.py"), "--port", "0", "--dir", args.dist], {stdio: ["ignore", "pipe", "ignore"]});
const baseUrl = await new Promise((resolve, reject) => {
	let buf = "";
	server.stdout.on("data", (d) => {
		buf += d;
		const m = buf.match(/at (http:\/\/\S+)/);
		if (m) resolve(m[1]);
	});
	server.on("exit", (code) => reject(new Error(`serve.py exited with ${code}`)));
});

const profile = fs.mkdtempSync(path.join(process.env.SMOKE_TMPDIR || os.tmpdir(), "rack-wp2-"));
const chromeArgs = [
	`--user-data-dir=${profile}`,
	"--remote-debugging-port=0",
	"--no-first-run",
	"--no-default-browser-check",
	`--use-angle=${args.angle}`,
	"--enable-unsafe-swiftshader",
	"--autoplay-policy=no-user-gesture-required",
	`--window-size=${args.width},${args.height}`,
	"about:blank",
];
if (!args.headed) chromeArgs.unshift("--headless=new");
const chrome = spawn(args.chrome, chromeArgs, {stdio: ["ignore", "ignore", "ignore"]});

let failures = 0;
let exceptions = 0;
try {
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

	let running = false;
	const formatArg = (a) => (a.value !== undefined ? String(a.value) : a.description || a.type);
	ws.addEventListener("message", (ev) => {
		const msg = JSON.parse(ev.data);
		if (msg.id && pending.has(msg.id)) {
			const p = pending.get(msg.id);
			pending.delete(msg.id);
			msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
			return;
		}
		const p = msg.params;
		if (msg.method === "Runtime.consoleAPICalled") {
			const text = p.args.map(formatArg).join(" ");
			if (/Running window/.test(text)) running = true;
			// Keep the log readable: drop routine info lines
			if (!/ info /.test(text) || /Window\.cpp|Running window|clipboard|[Ff]ullscreen/.test(text))
				record(`[page] console.${p.type}: ${text}`);
		}
		else if (msg.method === "Runtime.exceptionThrown") {
			exceptions++;
			const d = p.exceptionDetails;
			record(`[page] UNCAUGHT EXCEPTION: ${d.exception ? d.exception.description : d.text}`);
		}
		else if (msg.method === "Log.entryAdded") {
			record(`[page] log.${p.entry.level}: ${p.entry.text}`);
		}
	});

	const {targetId} = await send("Target.createTarget", {url: "about:blank"});
	const {sessionId: sid} = await send("Target.attachToTarget", {targetId, flatten: true});
	await send("Runtime.enable", {}, sid);
	await send("Log.enable", {}, sid);
	await send("Page.enable", {}, sid);
	await send("Emulation.setDeviceMetricsOverride", {width: +args.width, height: +args.height, deviceScaleFactor: +args.scale, mobile: false}, sid);
	// Headless pages are not focused by default; clipboard and keyboard focus need it.
	await send("Emulation.setFocusEmulationEnabled", {enabled: true}, sid);
	const origin = new URL(baseUrl).origin;
	await send("Browser.grantPermissions", {origin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"]}).catch((e) => record(`[wp2] grantPermissions: ${e.message}`));
	const url = `${baseUrl}?rackPlatform=${args.platform}`;
	record(`[wp2] loading ${url} viewport ${args.width}x${args.height} @${args.scale}x`);
	await send("Page.navigate", {url}, sid);
	const t0 = Date.now();
	while (!running && Date.now() - t0 < args.timeout * 1000) await sleep(100);
	if (!running) throw new Error("Rack did not reach 'Running window'");
	await sleep(2000);

	// Modifier bits for Input.dispatch*Event
	const MOD = {alt: 1, ctrl: 2, meta: 4, shift: 8};
	const KEYS = {
		Control: {code: "ControlLeft", vk: 17}, Shift: {code: "ShiftLeft", vk: 16}, Alt: {code: "AltLeft", vk: 18}, Meta: {code: "MetaLeft", vk: 91},
		Enter: {code: "Enter", vk: 13, text: "\r"}, Escape: {code: "Escape", vk: 27}, Backspace: {code: "Backspace", vk: 8},
		Tab: {code: "Tab", vk: 9}, Delete: {code: "Delete", vk: 46}, F11: {code: "F11", vk: 122},
		ArrowLeft: {code: "ArrowLeft", vk: 37}, ArrowRight: {code: "ArrowRight", vk: 39}, ArrowUp: {code: "ArrowUp", vk: 38}, ArrowDown: {code: "ArrowDown", vk: 40},
	};
	function keyInfo(name) {
		if (KEYS[name]) return {key: name, ...KEYS[name]};
		if (name.length === 1) {
			const upper = name.toUpperCase();
			let code;
			if (/[a-z]/i.test(name)) code = "Key" + upper;
			else if (/[0-9]/.test(name)) code = "Digit" + name;
			else code = {" ": "Space", "-": "Minus", "=": "Equal", ".": "Period", ",": "Comma", "/": "Slash", "'": "Quote", ";": "Semicolon", "!": "Digit1", "?": "Slash"}[name] || "";
			const vk = /[a-z0-9]/i.test(name) ? upper.charCodeAt(0) : ({" ": 32, "-": 189, "=": 187, ".": 190, ",": 188, "/": 191, "'": 222, ";": 186, "!": 49, "?": 191}[name] || 0);
			return {key: name, code, vk, text: name};
		}
		throw new Error(`Unknown key ${name}`);
	}
	const isMac = args.platform === "mac";
	let buttons = 0;
	let mouseX = 0, mouseY = 0;

	const t = {
		mods: MOD,
		// The modifier Rack treats as Ctrl on the emulated platform
		ctrlName: isMac ? "Meta" : "Control",
		ctrlBit: isMac ? MOD.meta : MOD.ctrl,
		sleep,
		log: (m) => record(`[wp2] ${m}`),
		// Rack polls the cursor position once per frame and applies button events at the last polled position, so
		// input steps wait for a few frames (headless SwiftShader runs at about 25 fps).
		frames: (n = 3) => sleep(n * 50),
		async mouseMove(x, y, modifiers = 0) {
			mouseX = x; mouseY = y;
			await send("Input.dispatchMouseEvent", {type: "mouseMoved", x, y, modifiers, buttons, button: buttons ? "left" : "none"}, sid);
		},
		async mouseDown(x, y, {button = "left", modifiers = 0, clickCount = 1} = {}) {
			await t.mouseMove(x, y, modifiers);
			await t.frames(3);
			buttons |= button === "left" ? 1 : button === "right" ? 2 : 4;
			await send("Input.dispatchMouseEvent", {type: "mousePressed", x, y, button, buttons, clickCount, modifiers}, sid);
		},
		async mouseUp(x, y, {button = "left", modifiers = 0, clickCount = 1} = {}) {
			buttons &= ~(button === "left" ? 1 : button === "right" ? 2 : 4);
			await send("Input.dispatchMouseEvent", {type: "mouseReleased", x, y, button, buttons, clickCount, modifiers}, sid);
		},
		async click(x, y, opts = {}) {
			await t.mouseDown(x, y, opts);
			await t.frames(2);
			await t.mouseUp(x, y, opts);
			await t.frames(4);
		},
		async drag(x0, y0, x1, y1, {steps = 12, ...opts} = {}) {
			await t.mouseDown(x0, y0, opts);
			await t.frames(2);
			for (let i = 1; i <= steps; i++) {
				const x = x0 + (x1 - x0) * i / steps;
				const y = y0 + (y1 - y0) * i / steps;
				await send("Input.dispatchMouseEvent", {type: "mouseMoved", x, y, buttons, button: "left", modifiers: opts.modifiers || 0}, sid);
				await t.frames(1);
			}
			await t.frames(2);
			await t.mouseUp(x1, y1, opts);
			await t.frames(4);
		},
		async wheel(x, y, deltaX, deltaY, {modifiers = 0, count = 1} = {}) {
			await t.mouseMove(x, y);
			await t.frames(2);
			for (let i = 0; i < count; i++) {
				await send("Input.dispatchMouseEvent", {type: "mouseWheel", x, y, deltaX, deltaY, modifiers}, sid);
				await t.frames(1);
			}
			await t.frames(3);
		},
		async keyDown(name, {modifiers = 0, commands} = {}) {
			const k = keyInfo(name);
			const text = (modifiers & (MOD.ctrl | MOD.meta)) ? undefined : k.text;
			const p = {type: text ? "keyDown" : "rawKeyDown", key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers, text, unmodifiedText: text};
			if (commands) p.commands = commands;
			await send("Input.dispatchKeyEvent", p, sid);
		},
		async keyUp(name, {modifiers = 0} = {}) {
			const k = keyInfo(name);
			await send("Input.dispatchKeyEvent", {type: "keyUp", key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers}, sid);
		},
		/** Presses a key with optional modifier names held, e.g. key("z", {with: ["ctrl"]}). "ctrl" means the platform's
		shortcut modifier (Cmd for --platform mac); "control" is always the Control key. */
		async key(name, {with: held = [], commands} = {}) {
			const names = held.map((h) => h === "ctrl" ? t.ctrlName : h === "control" ? "Control" : h === "shift" ? "Shift" : h === "alt" ? "Alt" : h === "meta" ? "Meta" : h);
			let modifiers = 0;
			for (const n of names) {
				modifiers |= {Control: MOD.ctrl, Shift: MOD.shift, Alt: MOD.alt, Meta: MOD.meta}[n];
				await t.keyDown(n, {modifiers});
			}
			await t.keyDown(name, {modifiers, commands});
			await t.frames(2);
			await t.keyUp(name, {modifiers});
			for (const n of names.reverse()) {
				modifiers &= ~{Control: MOD.ctrl, Shift: MOD.shift, Alt: MOD.alt, Meta: MOD.meta}[n];
				await t.keyUp(n, {modifiers});
			}
			await t.frames(3);
		},
		async type(text) {
			for (const ch of text) {
				const shift = /[A-Z!?]/.test(ch);
				await t.keyDown(ch, {modifiers: shift ? MOD.shift : 0});
				await t.keyUp(ch, {modifiers: shift ? MOD.shift : 0});
				await t.frames(1);
			}
			await t.frames(3);
		},
		async evaluate(expression) {
			const r = await send("Runtime.evaluate", {expression, returnByValue: true, awaitPromise: true, userGesture: true}, sid);
			if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text}`);
			return r.result.value;
		},
		async shot(name) {
			await t.frames(4);
			const file = path.join(args.out, `${name}.png`);
			const shot = await send("Page.captureScreenshot", {format: "png"}, sid);
			fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
			record(`[wp2] screenshot ${file}`);
			return file;
		},
		check(name, ok, detail = "") {
			if (!ok) failures++;
			record(`[wp2] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
		},
		send: (method, params) => send(method, params, sid),
		args,
	};

	const steps = args.steps ? (await import(pathToFileURL(path.resolve(args.steps)).href)).default : (await import("./wp2_steps.mjs")).default;
	await steps(t);
	ws.close();
}
catch (e) {
	failures++;
	record(`[wp2] ERROR ${e.stack}`);
}
finally {
	record(`[wp2] failures: ${failures}, uncaught exceptions: ${exceptions}`);
	fs.writeFileSync(path.join(args.out, "wp2.log"), logLines.join("\n") + "\n");
	chrome.kill();
	server.kill();
	await sleep(300);
	fs.rmSync(profile, {recursive: true, force: true});
}
process.exit(failures === 0 && exceptions === 0 ? 0 : 1);
