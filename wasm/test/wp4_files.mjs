#!/usr/bin/env node
// WP4 acceptance test: files, persistence and dialogs, in headless Chrome over the DevTools protocol.
// Needs a build with test hooks:  make -C wasm BUILD=build-wp4 WASM_TEST=1
//
//   node wasm/test/wp4_files.mjs [--dist wasm/build-wp4/dist] [--out DIR] [--chrome PATH] [--headed] [--keep] [--menu]
//
// One Chrome profile is kept for the whole run (reloads keep IndexedDB) and deleted at the end.
// Test commands go through _rack_test_call() (wasm/src/files_test.cpp), which calls the same functions as
// the menu items. Browser dialogs, the file chooser, downloads and drops are real and driven through CDP.

import {spawn, execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2), {
	dist: path.join(here, "..", "build-wp4", "dist"),
	out: "",
	chrome: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	headed: false,
	keep: false,
	menu: false,
	timeout: "120",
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
const tmpRoot = process.env.SMOKE_TMPDIR || os.tmpdir();
const outDir = args.out || fs.mkdtempSync(path.join(tmpRoot, "rack-wp4-out-"));
const downloadDir = path.join(outDir, "downloads");
fs.mkdirSync(downloadDir, {recursive: true});
const logLines = [];
function log(line) {
	logLines.push(line);
	process.stdout.write(line + "\n");
}

// Results
const results = [];
function check(name, ok, detail = "") {
	results.push({name, ok: !!ok, detail});
	log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " -- " + detail : ""}`);
}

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

const profile = fs.mkdtempSync(path.join(tmpRoot, "rack-wp4-profile-"));
const chromeArgs = [
	`--user-data-dir=${profile}`,
	"--remote-debugging-port=0",
	"--no-first-run",
	"--no-default-browser-check",
	"--use-angle=swiftshader",
	"--enable-unsafe-swiftshader",
	"--autoplay-policy=no-user-gesture-required",
	"--window-size=1280,800",
	"about:blank",
];
if (!args.headed) chromeArgs.unshift("--headless=new");
const chrome = spawn(args.chrome, chromeArgs, {stdio: ["ignore", "ignore", "pipe"]});

let exitCode = 1;
let ws;
try {
	const portFile = path.join(profile, "DevToolsActivePort");
	for (let i = 0; i < 200 && !fs.existsSync(portFile); i++) await sleep(100);
	const [port] = fs.readFileSync(portFile, "utf8").split("\n");
	// WP6: under heavy load the port file can appear before the endpoint answers ("fetch failed"), so retry
	let version;
	for (let i = 0; ; i++) {
		try {
			version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
			break;
		}
		catch (e) {
			if (i >= 50) throw e;
			await sleep(200);
		}
	}
	ws = new WebSocket(version.webSocketDebuggerUrl);
	await new Promise((r) => ws.addEventListener("open", r, {once: true}));

	let nextId = 1;
	const pending = new Map();
	const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
		const id = nextId++;
		pending.set(id, {resolve, reject});
		ws.send(JSON.stringify({id, method, params, sessionId}));
	});

	// Console lines, with a cursor for "wait for a line after now"
	const consoleLines = [];
	let exceptions = 0;
	// Dialogs
	const dialogs = [];
	const dialogPlan = [];
	// File chooser
	const chooserFiles = [];
	let choosersOpened = 0;
	// Downloads
	const downloads = new Map();

	let sessionId;
	const sessionNames = new Map();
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
			sessionNames.set(p.sessionId, `${p.targetInfo.type}`);
			send("Runtime.enable", {}, p.sessionId).catch(() => {});
			send("Target.setAutoAttach", {autoAttach: true, waitForDebuggerOnStart: false, flatten: true}, p.sessionId).catch(() => {});
		}
		else if (msg.method === "Runtime.consoleAPICalled") {
			const text = p.args.map(formatArg).join(" ");
			consoleLines.push(text);
			logLines.push(`[${src}] console.${p.type}: ${text}`);
		}
		else if (msg.method === "Runtime.exceptionThrown") {
			exceptions++;
			const d = p.exceptionDetails;
			log(`[${src}] UNCAUGHT EXCEPTION: ${d.exception ? d.exception.description : d.text}`);
		}
		else if (msg.method === "Page.javascriptDialogOpening") {
			const plan = dialogPlan.shift();
			let accept, promptText;
			if (plan) {
				accept = plan.accept;
				promptText = plan.text;
				if (plan.type && plan.type !== p.type) log(`  !! expected a ${plan.type} dialog, got ${p.type}`);
			}
			else {
				accept = p.type === "alert" || p.type === "beforeunload";
				log(`  !! unplanned ${p.type} dialog`);
			}
			dialogs.push({type: p.type, message: p.message, accept, promptText});
			log(`  dialog ${p.type}: ${JSON.stringify(p.message.slice(0, 160))} -> ${accept ? "accept" : "dismiss"}${promptText !== undefined ? " " + JSON.stringify(promptText) : ""}`);
			send("Page.handleJavaScriptDialog", {accept, promptText}, msg.sessionId).catch((e) => log("handleJavaScriptDialog failed " + e));
		}
		else if (msg.method === "Page.fileChooserOpened") {
			choosersOpened++;
			const file = chooserFiles.shift();
			log(`  file chooser opened (mode ${p.mode}) -> ${file || "(no file planned)"}`);
			if (file) send("DOM.setFileInputFiles", {files: [file], backendNodeId: p.backendNodeId}, msg.sessionId).catch((e) => log("setFileInputFiles failed " + e));
		}
		else if (msg.method === "Browser.downloadWillBegin") {
			downloads.set(p.guid, {name: p.suggestedFilename, state: "begin"});
			log(`  download begins: ${p.suggestedFilename}`);
		}
		else if (msg.method === "Browser.downloadProgress") {
			const d = downloads.get(p.guid);
			if (d) d.state = p.state;
		}
	});

	await send("Browser.setDownloadBehavior", {behavior: "allow", downloadPath: downloadDir, eventsEnabled: true});
	const {targetId} = await send("Target.createTarget", {url: "about:blank"});
	({sessionId} = await send("Target.attachToTarget", {targetId, flatten: true}));
	sessionNames.set(sessionId, "page");
	await send("Runtime.enable", {}, sessionId);
	await send("Page.enable", {}, sessionId);
	await send("DOM.enable", {}, sessionId);
	await send("Page.setInterceptFileChooserDialog", {enabled: true}, sessionId);
	await send("Target.setAutoAttach", {autoAttach: true, waitForDebuggerOnStart: false, flatten: true}, sessionId);
	await send("Emulation.setDeviceMetricsOverride", {width: 1280, height: 800, deviceScaleFactor: 1, mobile: false}, sessionId);

	const evaluate = async (expression, userGesture = true) => {
		const r = await send("Runtime.evaluate", {expression, returnByValue: true, awaitPromise: true, userGesture}, sessionId);
		if (r.exceptionDetails) throw new Error("evaluate: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
		return r.result.value;
	};
	const waitUntil = async (what, fn, timeoutMs = 20000) => {
		const t0 = Date.now();
		while (Date.now() - t0 < timeoutMs) {
			const v = await fn();
			if (v) return v;
			await sleep(100);
		}
		throw new Error(`timeout waiting for ${what}`);
	};
	const waitConsole = (re, fromIndex, timeoutMs = 60000) => waitUntil(`console ${re}`, () => consoleLines.slice(fromIndex).some((l) => re.test(l)), timeoutMs);

	// Runs a test command (see files_test.cpp) and returns the JSON state
	const rack = async (cmd) => {
		const out = await evaluate(`(() => { Module.FS.writeFile('/tmp/test_cmd', ${JSON.stringify(cmd)}); Module._rack_test_call(); return Module.FS.readFile('/tmp/test_out', {encoding: 'utf8'}); })()`);
		const j = JSON.parse(out);
		if (j.error) log(`  rack ${cmd}: error ${j.error}`);
		return j;
	};
	const fsExists = (p) => evaluate(`Module.FS.analyzePath(${JSON.stringify(p)}).exists`);
	const fsList = (p) => evaluate(`(() => { try { return Module.FS.readdir(${JSON.stringify(p)}).filter(e => e[0] !== '.'); } catch (e) { return null; } })()`);
	const waitDownload = async (name) => {
		await waitUntil(`download ${name}`, () => [...downloads.values()].some((d) => d.name === name && d.state === "completed"));
		const file = path.join(downloadDir, name);
		await waitUntil(`file ${file}`, () => fs.existsSync(file));
		return file;
	};
	const load = async (label) => {
		const mark = consoleLines.length;
		const t0 = Date.now();
		await waitConsole(/Running window/, mark, args.timeout * 1000);
		log(`  ${label}: Running window after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
		// Let the first frames run
		await sleep(2000);
		return mark;
	};
	const MENU_SAVEAS_Y = +(process.env.MENU_SAVEAS_Y || 120);
	const findModule = (state, model) => state.modules.find((m) => m.model === model);

	// --- 1. First visit
	log(`[wp4] loading ${baseUrl} (profile ${profile})`);
	let mark = consoleLines.length;
	await send("Page.navigate", {url: baseUrl}, sessionId);
	await load("first visit");
	check("first visit: /user loaded from IndexedDB", consoleLines.slice(mark).some((l) => /\[files\] Loaded \/user from IndexedDB/.test(l)));
	check("first visit: no dialogs at start-up", dialogs.length === 0, JSON.stringify(dialogs));
	let s = await rack("state");
	const templateCount = s.modules.length;
	log(`  template modules: ${s.modules.map((m) => m.plugin + "/" + m.model).join(", ")}`);

	// Build a patch
	s = await rack("addModule Core AudioInterface2");
	const audio = s.modules[s.modules.length - 1];
	check("add module", audio && audio.model === "AudioInterface2" && audio.params.length >= 1, JSON.stringify(audio));
	const mid = audio.id;
	s = await rack(`setParam ${mid} 0 1.5`);
	check("patch unsaved after change", s.saved === false);

	// --- (1) Save As: prompt for the name, store in /user/patches, download
	dialogPlan.push({type: "prompt", accept: true, text: "wp4test"});
	s = await rack("saveAs");
	const savedVcv = await waitDownload("wp4test.vcv");
	check("Save As: path is /user/patches/wp4test.vcv", s.path === "/user/patches/wp4test.vcv", s.path);
	check("Save As: saved state and recent list", s.saved === true && s.recent[0] === "/user/patches/wp4test.vcv");
	{
		const bytes = fs.readFileSync(savedVcv);
		const magic = bytes.subarray(0, 4).toString("hex");
		const extractDir = fs.mkdtempSync(path.join(tmpRoot, "rack-wp4-extract-"));
		let listing = "", patchJ = null;
		try {
			listing = execFileSync("sh", ["-c", `zstd -dc "$1" | tar -tvf -`, "sh", savedVcv]).toString();
			execFileSync("sh", ["-c", `zstd -dc "$1" | tar -xf - -C "$2"`, "sh", savedVcv, extractDir]);
			patchJ = JSON.parse(fs.readFileSync(path.join(extractDir, "patch.json"), "utf8"));
		}
		catch (e) {
			log("  extract failed: " + e.message);
		}
		fs.rmSync(extractDir, {recursive: true, force: true});
		log(`  downloaded ${savedVcv}: ${bytes.length} bytes, magic ${magic}\n${listing.trim().split("\n").map((l) => "    " + l).join("\n")}`);
		const am = patchJ && patchJ.modules.find((m) => m.id === mid);
		check("Save As: download is a zstd tar with patch.json", magic === "28b52ffd" && patchJ && Array.isArray(patchJ.modules), `${patchJ ? patchJ.modules.length : 0} modules, version ${patchJ && patchJ.version}`);
		check("Save As: patch.json has the module and its parameter, no path", am && Math.abs(am.params[0].value - 1.5) < 1e-6 && !("path" in patchJ), JSON.stringify(am && am.params));
	}
	check("Save As: stored in /user/patches", (await fsList("/user/patches") || []).includes("wp4test.vcv"));

	// Save As over an existing name asks before replacing it (dismiss: nothing saved)
	dialogPlan.push({type: "prompt", accept: true, text: "wp4test"}, {type: "confirm", accept: false});
	let nd = dialogs.length;
	s = await rack("saveAs");
	check("Save As existing name: confirm replace (cancel keeps state)", dialogs.length === nd + 2 && /already exists/.test(dialogs[nd + 1].message));

	// --- (4) Module preset: save (stored + downloaded), load from the Preset menu path and from the file chooser
	dialogPlan.push({type: "prompt", accept: true, text: "wp4preset"});
	await rack(`presetSave ${mid}`);
	const presetFile = await waitDownload("wp4preset.vcvm");
	let pd = await rack(`presetDir ${mid}`);
	check("preset save: stored in the user preset directory", pd.entries.some((e) => e.endsWith("/wp4preset.vcvm")), JSON.stringify(pd));
	check("preset save: download is the module JSON", (() => { try { const j = JSON.parse(fs.readFileSync(presetFile, "utf8")); return j.model === "AudioInterface2" && Math.abs(j.params[0].value - 1.5) < 1e-6; } catch (e) { return false; } })());
	await rack(`setParam ${mid} 0 0.25`);
	s = await rack(`presetLoadPath ${mid} ${pd.dir}/wp4preset.vcvm`);
	check("preset load from user preset (Preset menu item)", Math.abs(s.modules.find((m) => m.id === mid).params[0] - 1.5) < 1e-6);
	await rack(`setParam ${mid} 0 0.5`);
	chooserFiles.push(presetFile);
	let co = choosersOpened;
	await rack(`presetLoad ${mid}`);
	await waitUntil("preset load via chooser", async () => {
		const st = await rack("state");
		return Math.abs(st.modules.find((m) => m.id === mid).params[0] - 1.5) < 1e-6;
	}).then(() => check("preset load via file chooser", choosersOpened === co + 1), (e) => check("preset load via file chooser", false, e.message));

	// --- Selection: save (download only) and import through the file chooser
	dialogPlan.push({type: "prompt", accept: true, text: "wp4sel"});
	await rack("saveSelection");
	const selFile = await waitDownload("wp4sel.vcvs");
	check("selection save: downloaded, /tmp/export cleaned", fs.statSync(selFile).size > 0 && ((await fsList("/tmp/export")) || []).length === 0);
	chooserFiles.push(selFile);
	const before = (await rack("state")).modules.length;
	await rack("loadSelection");
	await waitUntil("selection import", async () => (await rack("state")).modules.length === 2 * before).then(
		() => check("selection import via file chooser", true, `${before} -> ${2 * before} modules`),
		(e) => check("selection import via file chooser", false, e.message));
	// Back to the saved file (unsaved changes: confirm)
	dialogPlan.push({type: "confirm", accept: true});
	await rack("revert");
	s = await rack("state");
	check("revert to stored patch", s.modules.length === before && s.saved === true && s.path === "/user/patches/wp4test.vcv", `${s.modules.length} modules`);

	// --- (5) Settings change, and (2) an unsaved patch change, then reload
	s = await rack("setCableOpacity 0.123");
	s = await rack(`setParam ${mid} 0 0.75`);
	// make it unsaved in the history sense too (setParam does not push history)
	s = await rack("addModule Core Notes");
	const notesId = s.modules[s.modules.length - 1].id;
	check("unsaved before reload", s.saved === false);
	nd = dialogs.length;
	dialogPlan.push({type: "beforeunload", accept: true});
	mark = consoleLines.length;
	await send("Page.reload", {}, sessionId);
	await load("reload 1");
	const bu = dialogs.slice(nd).filter((d) => d.type === "beforeunload");
	check("leave-page prompt when unsaved", bu.length === 1);
	check("reload: no crash dialog or other dialogs at start-up", dialogs.length === nd + bu.length, JSON.stringify(dialogs.slice(nd)));
	s = await rack("state");
	const a2 = s.modules.find((m) => m.id === mid);
	check("reload: autosave restored the patch", a2 && Math.abs(a2.params[0] - 0.75) < 1e-6 && s.modules.some((m) => m.id === notesId), `${s.modules.length} modules`);
	check("reload: patch path and unsaved flag restored", s.path === "/user/patches/wp4test.vcv" && s.saved === false, `${s.path} saved=${s.saved}`);
	check("reload: settings change survived (cable opacity)", Math.abs(s.cableOpacity - 0.123) < 1e-4, String(s.cableOpacity));
	check("reload: recent list survived", s.recent[0] === "/user/patches/wp4test.vcv");

	// --- (3) Open the downloaded .vcv through File > Open (file chooser). Unsaved changes: confirm first.
	dialogPlan.push({type: "confirm", accept: true});
	chooserFiles.push(savedVcv);
	co = choosersOpened;
	await rack("open");
	await waitUntil("open via chooser", async () => {
		const st = await rack("state");
		const m = st.modules.find((x) => x.id === mid);
		return st.saved && m && Math.abs(m.params[0] - 1.5) < 1e-6 && !st.modules.some((x) => x.id === notesId);
	}).then(() => check("File > Open via file chooser loads the downloaded patch", choosersOpened === co + 1), (e) => check("File > Open via file chooser", false, e.message));
	s = await rack("state");
	check("File > Open: identical file reuses the stored path", s.path === "/user/patches/wp4test.vcv", s.path);

	// --- (3) Drop a .vcv on the canvas (a renamed copy, so it is imported under its own name)
	const dropFile = path.join(outDir, "dropped patch.vcv");
	fs.copyFileSync(savedVcv, dropFile);
	await rack(`setParam ${mid} 0 0.1`);
	await rack("addModule Core Notes");
	dialogPlan.push({type: "confirm", accept: true});
	const dragData = {items: [], files: [dropFile], dragOperationsMask: 1};
	await send("Input.dispatchDragEvent", {type: "dragEnter", x: 640, y: 400, data: dragData}, sessionId);
	await send("Input.dispatchDragEvent", {type: "dragOver", x: 640, y: 400, data: dragData}, sessionId);
	await send("Input.dispatchDragEvent", {type: "drop", x: 640, y: 400, data: dragData}, sessionId);
	await waitUntil("drop load", async () => {
		const st = await rack("state");
		const m = st.modules.find((x) => x.id === mid);
		return st.saved && m && Math.abs(m.params[0] - 1.5) < 1e-6;
	}).then(() => check("drop .vcv on canvas loads it", true), (e) => check("drop .vcv on canvas loads it", false, e.message));
	s = await rack("state");
	check("drop: imported into /user/patches under its name", s.path === "/user/patches/dropped patch.vcv" && s.recent[0] === s.path, s.path);

	// --- Save (Ctrl+S): writes the stored path, no prompt, no download
	await rack(`setParam ${mid} 0 0.9`);
	await rack("addModule Core Notes");
	nd = dialogs.length;
	const nDownloads = downloads.size;
	s = await rack("save");
	await sleep(500);
	check("Save: no dialog, no download, saved", dialogs.length === nd && downloads.size === nDownloads && s.saved === true);
	await rack(`setParam ${mid} 0 0.2`);
	s = await rack("revert");
	const a3 = s.modules.find((m) => m.id === mid);
	check("Revert reloads the stored file written by Save", a3 && Math.abs(a3.params[0] - 0.9) < 1e-6);

	// --- Save a copy: download only, path unchanged
	dialogPlan.push({type: "prompt", accept: true, text: "wp4copy"});
	s = await rack("saveCopy");
	await waitDownload("wp4copy.vcv");
	check("Save a copy: downloaded, path unchanged, not stored", s.path === "/user/patches/dropped patch.vcv" && !((await fsList("/user/patches")) || []).includes("wp4copy.vcv") && ((await fsList("/tmp/export")) || []).length === 0);

	// --- Open recent of a stored patch
	dialogPlan.length = 0;
	s = await rack("openPath /user/patches/wp4test.vcv");
	check("Open recent loads a stored patch", s.path === "/user/patches/wp4test.vcv" && s.recent[0] === s.path);

	// --- (6) Confirm and alert dialogs
	// File > Overwrite template: confirm. Cancel writes nothing, OK writes /user/template.vcv.
	dialogPlan.push({type: "confirm", accept: false});
	nd = dialogs.length;
	await rack("saveTemplate");
	check("Save template, confirm -> Cancel: not written", dialogs.length === nd + 1 && dialogs[nd].type === "confirm" && !(await fsExists("/user/template.vcv")));
	dialogPlan.push({type: "confirm", accept: true});
	await rack("saveTemplate");
	check("Save template, confirm -> OK: written", dialogs.length === nd + 2 && (await fsExists("/user/template.vcv")));
	// File > New with unsaved changes: confirm
	s = await rack("addModule Core Notes");
	const nBefore = s.modules.length;
	dialogPlan.push({type: "confirm", accept: false});
	nd = dialogs.length;
	s = await rack("new");
	check("File > New with unsaved changes, confirm -> Cancel: patch kept", dialogs.length === nd + 1 && dialogs[nd].type === "confirm" && s.modules.length === nBefore && s.saved === false && s.path === "/user/patches/wp4test.vcv", dialogs[nd] && dialogs[nd].message);
	dialogPlan.push({type: "confirm", accept: true});
	s = await rack("new");
	check("File > New, confirm -> OK: template loaded (the user template saved above)", dialogs.length === nd + 2 && s.modules.length === nBefore - 1 && s.path === "" && s.saved === true, `${s.modules.length} modules`);
	// An error alert: open a file that is not a patch
	await evaluate(`Module.FS.writeFile('/tmp/broken.vcv', 'not a patch')`);
	dialogPlan.push({type: "alert", accept: true});
	nd = dialogs.length;
	await rack("openPath /tmp/broken.vcv");
	check("alert for a broken patch file", dialogs.length === nd + 1 && dialogs[nd].type === "alert", dialogs[nd] && dialogs[nd].message.slice(0, 100));

	// --- Second reload with a saved patch: no leave-page prompt, no crash dialog
	dialogPlan.push({accept: true});
	await rack("new");
	dialogPlan.length = 0;
	// A settings change right before leaving, with a saved patch (no leave-page dialog): only the
	// beforeunload/pagehide flush can persist it
	s = await rack("setCableOpacity 0.321");
	log(`  before reload 2: ${s.modules.length} modules, saved=${s.saved}`);
	nd = dialogs.length;
	await send("Page.reload", {}, sessionId);
	await load("reload 2");
	check("reload 2: no dialogs (saved patch, no crash prompt)", dialogs.length === nd, JSON.stringify(dialogs.slice(nd)));
	s = await rack("state");
	check("reload 2: stored patches still there", ((await fsList("/user/patches")) || []).length >= 2, JSON.stringify(await fsList("/user/patches")));
	check("reload 2: settings change made just before unload survived", Math.abs(s.cableOpacity - 0.321) < 1e-4, String(s.cableOpacity));

	// --- Colour picker (<input type=color>): set the value and fire "change" as the browser would
	await rack("pickCableColor0");
	await evaluate(`(() => { const i = document.getElementById('rack-color-input'); i.value = '#123456'; i.dispatchEvent(new Event('change')); })()`);
	s = await rack("state");
	check("colour picker sets the cable colour", s.cableColor0.toLowerCase().startsWith("#123456"), s.cableColor0);

	// --- system::openBrowser -> window.open
	const targetsBefore = (await send("Target.getTargets")).targetInfos.length;
	// A local URL, so the test does not reach the network
	await rack(`openUrl ${baseUrl}openurl-test`);
	await sleep(1000);
	const targets = (await send("Target.getTargets")).targetInfos;
	check("openBrowser opens a new tab", targets.length > targetsBefore && targets.some((t) => t.type === "page" && t.url.endsWith("/openurl-test")), targets.map((t) => t.url).join(" "));
	// The new tab is in front now, which throttles requestAnimationFrame in Rack's tab to about 1 fps (WP6: this is why
	// the mouse-driven menu below looked broken). Close it and bring Rack's tab back.
	for (const t of targets) {
		if (t.type === "page" && t.url.endsWith("/openurl-test")) await send("Target.closeTarget", {targetId: t.targetId}).catch(() => {});
	}
	await send("Page.bringToFront", {}, sessionId);
	await sleep(1000);

	// --- Real menu path with the mouse: File > Save as (prompt and download from a mouse gesture).
	// Opt-in (--menu): depends on WP2's mouse input. MENU_SAVEAS_Y sets the y of the "Save as" item.
	if (args.menu) {
		const click = async (x, y) => {
			await send("Input.dispatchMouseEvent", {type: "mouseMoved", x, y}, sessionId);
			await sleep(500);
			await send("Input.dispatchMouseEvent", {type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1}, sessionId);
			await sleep(150);
			await send("Input.dispatchMouseEvent", {type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1}, sessionId);
			await sleep(1500);
		};
		const screenshot = async (name) => {
			const shot = await send("Page.captureScreenshot", {format: "png"}, sessionId);
			fs.writeFileSync(path.join(outDir, name), Buffer.from(shot.data, "base64"));
		};
		await click(22, 14);
		await screenshot("menu-file.png");
		dialogPlan.push({type: "prompt", accept: true, text: "wp4menu"});
		nd = dialogs.length;
		await click(40, MENU_SAVEAS_Y);
		await waitDownload("wp4menu.vcv").then(
			async () => check("File > Save as clicked with the mouse: prompt and download", dialogs.length === nd + 1 && (await rack("state")).path === "/user/patches/wp4menu.vcv"),
			(e) => check("File > Save as clicked with the mouse: prompt and download", false, e.message));
		dialogPlan.length = 0;
	}

	{
		const shot = await send("Page.captureScreenshot", {format: "png"}, sessionId);
		fs.writeFileSync(path.join(outDir, "wp4.png"), Buffer.from(shot.data, "base64"));
	}
	check("no uncaught exceptions", exceptions === 0, String(exceptions));
	const failed = results.filter((r) => !r.ok);
	log(`[wp4] ${results.length - failed.length}/${results.length} checks passed. Output in ${outDir}`);
	exitCode = failed.length ? 1 : 0;
}
catch (e) {
	log(`[wp4] ERROR ${e.stack}`);
}
finally {
	ws?.close();
	chrome.kill();
	server.kill();
	fs.writeFileSync(path.join(outDir, "wp4.log"), logLines.join("\n") + "\n");
	await sleep(500);
	if (!args.keep) fs.rmSync(profile, {recursive: true, force: true});
}
process.exit(exitCode);
