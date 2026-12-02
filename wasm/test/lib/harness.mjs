// Shared harness for the browser tests in wasm/test/ (WP6): starts a static server and headless Chrome, attaches to a
// page through the DevTools protocol, records its console (including Workers), and offers real input events
// (Input.dispatch*), JavaScript dialogs, the file chooser, downloads, screenshots and a small PNG decoder.
//
// The older suites (smoke.mjs, wp2_input.mjs, ...) carry their own copy of the same code; new tests use this.
// Requires Node >= 22 (global WebSocket and fetch).

import {spawn} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {fileURLToPath} from "node:url";

export const here = path.dirname(fileURLToPath(import.meta.url));
export const wasmDir = path.resolve(here, "..", "..");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const tmpRoot = process.env.SMOKE_TMPDIR || os.tmpdir();
export const DEFAULT_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export function parseArgs(argv, defaults) {
	const out = {...defaults};
	for (let i = 0; i < argv.length; i++) {
		const key = argv[i].replace(/^--/, "");
		if (!(key in defaults)) throw new Error(`Unknown option ${argv[i]}`);
		if (typeof defaults[key] === "boolean") out[key] = true;
		else out[key] = argv[++i];
	}
	return out;
}

/** Serves `dist`. With `plain`, uses `python3 -m http.server` (no COOP/COEP headers, like a static host),
otherwise wasm/serve.py. Resolves to {url, kill}. */
export async function startServer(dist, {plain = false} = {}) {
	let proc, re;
	if (plain) {
		proc = spawn("python3", ["-u", "-m", "http.server", "0", "--bind", "127.0.0.1", "--directory", dist], {stdio: ["ignore", "pipe", "pipe"]});
		re = /port (\d+)/;
	}
	else {
		proc = spawn("python3", [path.join(wasmDir, "serve.py"), "--port", "0", "--dir", dist], {stdio: ["ignore", "pipe", "pipe"]});
		re = /at http:\/\/[^:]+:(\d+)\//;
	}
	const url = await new Promise((resolve, reject) => {
		let buf = "";
		const onData = (d) => {
			buf += d;
			const m = buf.match(re);
			if (m) resolve(`http://127.0.0.1:${m[1]}/`);
		};
		proc.stdout.on("data", onData);
		proc.stderr.on("data", onData);
		proc.on("exit", (code) => reject(new Error(`server exited with ${code}: ${buf}`)));
	});
	return {url, kill: () => proc.kill()};
}

/** Launches Chrome and opens one page. `autoplay` "gesture" requires a user activation before audio may start
(the default policy for a real user), "allow" lets the AudioContext start without one. */
export async function launch({chrome = DEFAULT_CHROME, headed = false, autoplay = "gesture", width = 1280, height = 800, scale = 1, angle = "swiftshader", downloadDir = null, extraArgs = [], log = () => {}} = {}) {
	const profile = fs.mkdtempSync(path.join(tmpRoot, "rack-test-profile-"));
	const chromeArgs = [
		`--user-data-dir=${profile}`,
		"--remote-debugging-port=0",
		"--no-first-run",
		"--no-default-browser-check",
		`--use-angle=${angle}`,
		"--enable-unsafe-swiftshader",
		autoplay === "allow" ? "--autoplay-policy=no-user-gesture-required" : "--autoplay-policy=document-user-activation-required",
		`--window-size=${width},${height}`,
		...extraArgs,
		"about:blank",
	];
	if (!headed) chromeArgs.unshift("--headless=new");
	const proc = spawn(chrome, chromeArgs, {stdio: ["ignore", "ignore", "pipe"]});
	let stderr = "";
	proc.stderr.on("data", (d) => (stderr += d));

	const portFile = path.join(profile, "DevToolsActivePort");
	for (let i = 0; i < 300 && !fs.existsSync(portFile); i++) await sleep(100);
	const [port] = fs.readFileSync(portFile, "utf8").split("\n");
	const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
	const ws = new WebSocket(version.webSocketDebuggerUrl);
	await new Promise((r) => ws.addEventListener("open", r, {once: true}));

	const page = new Page(ws, log);
	await page.init({width, height, scale, downloadDir});
	page.close = async () => {
		try { ws.close(); } catch (e) {}
		proc.kill();
		await sleep(500);
		fs.rmSync(profile, {recursive: true, force: true});
	};
	page.chromeStderr = () => stderr;
	return page;
}

const MOD = {alt: 1, ctrl: 2, meta: 4, shift: 8};
const KEYS = {
	Control: {code: "ControlLeft", vk: 17}, Shift: {code: "ShiftLeft", vk: 16}, Alt: {code: "AltLeft", vk: 18}, Meta: {code: "MetaLeft", vk: 91},
	Enter: {code: "Enter", vk: 13, text: "\r"}, Escape: {code: "Escape", vk: 27}, Backspace: {code: "Backspace", vk: 8},
	Tab: {code: "Tab", vk: 9}, Delete: {code: "Delete", vk: 46},
	ArrowLeft: {code: "ArrowLeft", vk: 37}, ArrowRight: {code: "ArrowRight", vk: 39}, ArrowUp: {code: "ArrowUp", vk: 38}, ArrowDown: {code: "ArrowDown", vk: 40},
};
function keyInfo(name) {
	if (KEYS[name]) return {key: name, ...KEYS[name]};
	if (name.length === 1) {
		const upper = name.toUpperCase();
		let code;
		if (/[a-z]/i.test(name)) code = "Key" + upper;
		else if (/[0-9]/.test(name)) code = "Digit" + name;
		else code = {" ": "Space", "-": "Minus", "=": "Equal", ".": "Period", ",": "Comma", "/": "Slash"}[name] || "";
		const vk = /[a-z0-9]/i.test(name) ? upper.charCodeAt(0) : ({" ": 32, "-": 189, "=": 187, ".": 190, ",": 188, "/": 191}[name] || 0);
		return {key: name, code, vk, text: name};
	}
	throw new Error(`Unknown key ${name}`);
}

export class Page {
	constructor(ws, log) {
		this.ws = ws;
		this.log = log;
		this.nextId = 1;
		this.pending = new Map();
		this.sessionNames = new Map();
		this.sid = null;
		this.console = [];
		this.exceptions = [];
		// JavaScript dialogs: entries {type, accept, text, delayMs} answered in order; unplanned ones are accepted
		// (alert, beforeunload) or dismissed (confirm, prompt)
		this.dialogPlan = [];
		this.dialogs = [];
		this.chooserFiles = [];
		this.choosers = [];
		this.downloads = new Map();
		this.buttons = 0;
		this.mods = MOD;
		ws.addEventListener("message", (ev) => this.onMessage(JSON.parse(ev.data)));
	}

	/** Sends a command to the page session, or to `sessionId` (null: the browser target). */
	send(method, params = {}, sessionId = this.sid) {
		return new Promise((resolve, reject) => {
			const id = this.nextId++;
			this.pending.set(id, {resolve, reject});
			const msg = {id, method, params};
			if (sessionId) msg.sessionId = sessionId;
			this.ws.send(JSON.stringify(msg));
		});
	}

	onMessage(msg) {
		if (msg.id && this.pending.has(msg.id)) {
			const p = this.pending.get(msg.id);
			this.pending.delete(msg.id);
			msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
			return;
		}
		const src = this.sessionNames.get(msg.sessionId) || "?";
		const p = msg.params;
		const fmt = (a) => (a.value !== undefined ? String(a.value) : a.description || a.type);
		switch (msg.method) {
			case "Target.attachedToTarget": {
				this.sessionNames.set(p.sessionId, p.targetInfo.type);
				this.send("Runtime.enable", {}, p.sessionId).catch(() => {});
				this.send("Target.setAutoAttach", {autoAttach: true, waitForDebuggerOnStart: false, flatten: true}, p.sessionId).catch(() => {});
				break;
			}
			case "Runtime.consoleAPICalled": {
				const text = p.args.map(fmt).join(" ");
				this.console.push({src, type: p.type, text, time: Date.now()});
				this.log(`[${src}] console.${p.type}: ${text}`, "console");
				break;
			}
			case "Runtime.exceptionThrown": {
				const d = p.exceptionDetails;
				const text = d.exception ? d.exception.description : d.text;
				this.exceptions.push(text);
				this.log(`[${src}] UNCAUGHT EXCEPTION: ${text}`, "error");
				break;
			}
			case "Log.entryAdded": {
				this.log(`[${src}] log.${p.entry.level}: ${p.entry.text} ${p.entry.url || ""}`, p.entry.level === "error" ? "error" : "console");
				break;
			}
			case "Page.javascriptDialogOpening": {
				const plan = this.dialogPlan.shift();
				let accept, text, delayMs = 0;
				if (plan) {
					({accept, text, delayMs = 0} = plan);
					if (plan.type && plan.type !== p.type) this.log(`!! expected a ${plan.type} dialog, got ${p.type}`, "error");
				}
				else {
					accept = p.type === "alert" || p.type === "beforeunload";
					this.log(`!! unplanned ${p.type} dialog`, "error");
				}
				this.dialogs.push({type: p.type, message: p.message, accept, text, time: Date.now()});
				this.log(`dialog ${p.type}: ${JSON.stringify(p.message.slice(0, 120))} -> ${accept ? "accept" : "dismiss"}${text !== undefined ? " " + JSON.stringify(text) : ""}${delayMs ? ` after ${delayMs} ms` : ""}`, "step");
				setTimeout(() => this.send("Page.handleJavaScriptDialog", {accept, promptText: text}, msg.sessionId).catch((e) => this.log("handleJavaScriptDialog failed " + e, "error")), delayMs);
				break;
			}
			case "Page.fileChooserOpened": {
				const file = this.chooserFiles.shift();
				this.choosers.push({mode: p.mode, file, time: Date.now()});
				this.log(`file chooser opened (${p.mode}) -> ${file || "(none planned)"}`, "step");
				if (file) this.send("DOM.setFileInputFiles", {files: [file], backendNodeId: p.backendNodeId}, msg.sessionId).catch((e) => this.log("setFileInputFiles failed " + e, "error"));
				break;
			}
			case "Browser.downloadWillBegin": {
				this.downloads.set(p.guid, {name: p.suggestedFilename, state: "begin", time: Date.now()});
				this.log(`download begins: ${p.suggestedFilename}`, "step");
				break;
			}
			case "Browser.downloadProgress": {
				const d = this.downloads.get(p.guid);
				if (d) d.state = p.state;
				break;
			}
		}
	}

	async init({width, height, scale, downloadDir}) {
		if (downloadDir) await this.send("Browser.setDownloadBehavior", {behavior: "allow", downloadPath: downloadDir, eventsEnabled: true}, null);
		const {targetId} = await this.send("Target.createTarget", {url: "about:blank"}, null);
		const {sessionId} = await this.send("Target.attachToTarget", {targetId, flatten: true}, null);
		this.sid = sessionId;
		this.targetId = targetId;
		this.sessionNames.set(sessionId, "page");
		await this.send("Runtime.enable");
		await this.send("Log.enable");
		await this.send("Page.enable");
		await this.send("DOM.enable");
		await this.send("Page.setInterceptFileChooserDialog", {enabled: true});
		await this.send("Target.setAutoAttach", {autoAttach: true, waitForDebuggerOnStart: false, flatten: true});
		await this.send("Emulation.setDeviceMetricsOverride", {width, height, deviceScaleFactor: scale, mobile: false});
		// Headless pages are not focused by default; keyboard focus needs it.
		await this.send("Emulation.setFocusEmulationEnabled", {enabled: true});
	}

	/** Evaluates `expression` in the page. `userGesture` is false by default: actions must come from real input events. */
	async evaluate(expression, {userGesture = false, timeoutMs = 20000} = {}) {
		const r = await Promise.race([
			this.send("Runtime.evaluate", {expression, returnByValue: true, awaitPromise: true, userGesture}),
			sleep(timeoutMs).then(() => ({timeout: true})),
		]);
		if (r.timeout) throw new Error(`page did not answer within ${timeoutMs} ms: ${expression.slice(0, 80)}`);
		if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text}`);
		return r.result.value;
	}

	async waitUntil(what, fn, timeoutMs = 20000, intervalMs = 100) {
		const t0 = Date.now();
		while (Date.now() - t0 < timeoutMs) {
			const v = await fn();
			if (v) return v;
			await sleep(intervalMs);
		}
		throw new Error(`timeout after ${timeoutMs} ms waiting for ${what}`);
	}

	/** Waits for a console line matching `re` logged after console index `from`. */
	waitConsole(re, from = 0, timeoutMs = 60000) {
		return this.waitUntil(`console ${re}`, () => this.console.slice(from).find((l) => re.test(l.text)), timeoutMs);
	}

	async navigate(url) {
		const mark = this.console.length;
		await this.send("Page.navigate", {url});
		return mark;
	}

	async screenshot(file) {
		const shot = await this.send("Page.captureScreenshot", {format: "png"});
		const buf = Buffer.from(shot.data, "base64");
		if (file) fs.writeFileSync(file, buf);
		return buf;
	}

	// Input. Coordinates are CSS pixels. Rack applies button events at the cursor position, so moves come first and
	// steps wait for a few frames (headless SwiftShader renders at roughly 20 to 30 fps).
	frames(n = 3) {
		return sleep(n * 50);
	}
	async mouseMove(x, y, modifiers = 0) {
		await this.send("Input.dispatchMouseEvent", {type: "mouseMoved", x, y, modifiers, buttons: this.buttons, button: this.buttons ? "left" : "none"});
	}
	async mouseDown(x, y, {button = "left", modifiers = 0, clickCount = 1} = {}) {
		await this.mouseMove(x, y, modifiers);
		await this.frames(3);
		this.buttons |= button === "left" ? 1 : button === "right" ? 2 : 4;
		await this.send("Input.dispatchMouseEvent", {type: "mousePressed", x, y, button, buttons: this.buttons, clickCount, modifiers});
	}
	async mouseUp(x, y, {button = "left", modifiers = 0, clickCount = 1} = {}) {
		this.buttons &= ~(button === "left" ? 1 : button === "right" ? 2 : 4);
		await this.send("Input.dispatchMouseEvent", {type: "mouseReleased", x, y, button, buttons: this.buttons, clickCount, modifiers});
	}
	async click(x, y, opts = {}) {
		await this.mouseDown(x, y, opts);
		await this.frames(2);
		await this.mouseUp(x, y, opts);
		await this.frames(4);
	}
	async drag(x0, y0, x1, y1, {steps = 12, ...opts} = {}) {
		await this.mouseDown(x0, y0, opts);
		await this.frames(2);
		for (let i = 1; i <= steps; i++) {
			const x = x0 + (x1 - x0) * i / steps;
			const y = y0 + (y1 - y0) * i / steps;
			await this.send("Input.dispatchMouseEvent", {type: "mouseMoved", x, y, buttons: this.buttons, button: "left", modifiers: opts.modifiers || 0});
			await this.frames(1);
		}
		await this.frames(2);
		await this.mouseUp(x1, y1, opts);
		await this.frames(4);
	}
	async keyDown(name, {modifiers = 0, autoRepeat = false} = {}) {
		const k = keyInfo(name);
		const text = (modifiers & (MOD.ctrl | MOD.meta)) ? undefined : k.text;
		await this.send("Input.dispatchKeyEvent", {type: text ? "keyDown" : "rawKeyDown", key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers, text, unmodifiedText: text, autoRepeat});
	}
	async keyUp(name, {modifiers = 0} = {}) {
		const k = keyInfo(name);
		await this.send("Input.dispatchKeyEvent", {type: "keyUp", key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers});
	}
	async key(name) {
		await this.keyDown(name);
		await this.frames(2);
		await this.keyUp(name);
		await this.frames(3);
	}
	async type(text) {
		for (const ch of text) {
			const shift = /[A-Z]/.test(ch);
			await this.keyDown(ch, {modifiers: shift ? MOD.shift : 0});
			await this.keyUp(ch, {modifiers: shift ? MOD.shift : 0});
			await this.frames(1);
		}
		await this.frames(3);
	}

	async waitDownload(name, downloadDir, timeoutMs = 20000) {
		await this.waitUntil(`download ${name}`, () => [...this.downloads.values()].some((d) => d.name === name && d.state === "completed"), timeoutMs);
		const file = path.join(downloadDir, name);
		await this.waitUntil(`file ${file}`, () => fs.existsSync(file), 5000);
		return file;
	}
}

/** Minimal PNG decoder (8-bit RGB/RGBA, non-interlaced, as Chrome's screenshots are). Returns {width, height, data}
with RGBA pixels. */
export function decodePng(buf) {
	let pos = 8, width = 0, height = 0, colorType = 0, idat = [];
	while (pos < buf.length) {
		const len = buf.readUInt32BE(pos);
		const type = buf.toString("ascii", pos + 4, pos + 8);
		const body = buf.subarray(pos + 8, pos + 8 + len);
		if (type === "IHDR") {
			width = body.readUInt32BE(0);
			height = body.readUInt32BE(4);
			if (body[8] !== 8 || body[12] !== 0) throw new Error("unsupported PNG");
			colorType = body[9];
		}
		else if (type === "IDAT") idat.push(body);
		else if (type === "IEND") break;
		pos += 12 + len;
	}
	const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
	if (!bpp) throw new Error(`unsupported PNG colour type ${colorType}`);
	const raw = zlib.inflateSync(Buffer.concat(idat));
	const stride = width * bpp;
	const out = Buffer.alloc(width * height * 4);
	let prev = Buffer.alloc(stride);
	for (let y = 0; y < height; y++) {
		const f = raw[y * (stride + 1)];
		const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
		for (let i = 0; i < stride; i++) {
			const a = i >= bpp ? line[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
			let v = line[i];
			if (f === 1) v += a;
			else if (f === 2) v += b;
			else if (f === 3) v += (a + b) >> 1;
			else if (f === 4) {
				const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
				v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
			}
			line[i] = v & 255;
		}
		for (let x = 0; x < width; x++) {
			out[(y * width + x) * 4] = line[x * bpp];
			out[(y * width + x) * 4 + 1] = line[x * bpp + 1];
			out[(y * width + x) * 4 + 2] = line[x * bpp + 2];
			out[(y * width + x) * 4 + 3] = bpp === 4 ? line[x * bpp + 3] : 255;
		}
		prev = line;
	}
	return {width, height, data: out};
}

/** Mean RGB of a rectangle of a decoded image. */
export function meanColor(img, x0, y0, w, h) {
	let r = 0, g = 0, b = 0, n = 0;
	for (let y = y0; y < y0 + h; y++)
		for (let x = x0; x < x0 + w; x++) {
			const i = (y * img.width + x) * 4;
			r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; n++;
		}
	return [r / n, g / n, b / n].map((v) => Math.round(v));
}

/** Mean absolute difference per channel between the same rectangle of two decoded images. */
export function regionDiff(a, b, x0, y0, w, h) {
	let d = 0, n = 0;
	for (let y = y0; y < y0 + h; y++)
		for (let x = x0; x < x0 + w; x++) {
			const i = (y * a.width + x) * 4;
			d += Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]);
			n += 3;
		}
	return d / n;
}

/** Collects checks and prints PASS/FAIL lines. */
export class Checks {
	constructor(prefix, log) {
		this.prefix = prefix;
		this.log = log;
		this.results = [];
	}
	check(name, ok, detail = "") {
		this.results.push({name, ok: !!ok, detail});
		this.log(`[${this.prefix}] ${ok ? "PASS" : "FAIL"} ${name}${detail ? " -- " + detail : ""}`, "result");
		return !!ok;
	}
	get failed() {
		return this.results.filter((r) => !r.ok);
	}
	summary() {
		return `[${this.prefix}] ${this.results.length - this.failed.length}/${this.results.length} checks passed`;
	}
}
