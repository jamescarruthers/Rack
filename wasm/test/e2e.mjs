#!/usr/bin/env node
// WP6 end-to-end test, driven only by real input events (CDP Input.dispatchMouseEvent/KeyEvent, file chooser,
// JavaScript dialogs, drag and drop), like a user. Test hooks are not used for actions; RackWebAudio.stats() /
// analyse(), Module.FS reads, document.title and screenshots are used to observe. Runs against the default build
// (no WASM_TEST needed).
//
//   node wasm/test/e2e.mjs [--dist wasm/dist] [--out DIR] [--headed] [--chrome PATH]
//
// Sequence (1280x800 viewport, default tutorial patch, Chrome's default autoplay policy):
//   boot -> first click starts the AudioContext -> hold Q, measure pitch/level, release -> File menu by mouse ->
//   File > Save as (prompt, download) -> File > Open (confirm, chooser) -> File > Open with a slow confirm answer
//   (user activation expired: in-page "Choose file" prompt) -> module browser: add Noise -> cable Noise -> Scope ->
//   reload: autosave restored -> WT VCO: Load wavetable (chooser), Save wavetable (download), drop a .wav.
// Screenshots of each step go to --out. Exit code 0 if every check passed.

import {execFileSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {launch, startServer, sleep, parseArgs, tmpRoot, DEFAULT_CHROME, decodePng, regionDiff, Checks} from "./lib/harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

const args = parseArgs(process.argv.slice(2), {
	dist: path.join(here, "..", "dist"),
	out: "",
	chrome: DEFAULT_CHROME,
	headed: false,
	timeout: "120",
});
const outDir = args.out || fs.mkdtempSync(path.join(tmpRoot, "rack-e2e-"));
const downloadDir = path.join(outDir, "downloads");
fs.rmSync(downloadDir, {recursive: true, force: true});
fs.mkdirSync(downloadDir, {recursive: true});

const logLines = [];
const log = (line, kind) => {
	logLines.push(line);
	if (kind === "console" && / info |GL Driver|favicon/.test(line)) return;
	if (kind === "console" && !/Web Audio|\[files\]|Loading patch|Opened|error|warn/i.test(line)) return;
	process.stdout.write(line + "\n");
};
const step = (m) => log(`[e2e] ${m}`, "step");
const T = new Checks("e2e", log);
const check = T.check.bind(T);

const server = await startServer(args.dist);
const page = await launch({chrome: args.chrome, headed: args.headed, autoplay: "gesture", width: 1280, height: 800, downloadDir, log});
const shots = [];
const shot = async (name) => {
	await page.frames(4);
	const file = path.join(outDir, `${name}.png`);
	const buf = await page.screenshot(file);
	shots.push(file);
	step(`screenshot ${file}`);
	return decodePng(buf);
};
// Panels render into framebuffers, at most one per frame when frames are slow (SwiftShader on a loaded machine can
// take tens of seconds after a patch load), so visual checks poll.
const waitRegionChange = async (ref, region, threshold, timeoutMs = 60000) => {
	const t0 = Date.now();
	let d = 0;
	while (Date.now() - t0 < timeoutMs) {
		d = regionDiff(ref, decodePng(await page.screenshot()), ...region);
		if (d > threshold) break;
		await sleep(1000);
	}
	return {d, seconds: (Date.now() - t0) / 1000};
};
const js = (e) => page.evaluate(e);
const stats = () => js("RackWebAudio.stats()");
const readJson = (p) => js(`(() => { try { return JSON.parse(Module.FS.readFile(${JSON.stringify(p)}, {encoding: "utf8"})); } catch (e) { return null; } })()`);
const instrumented = () => js("globalThis.__rackTest ? __rackTest.clicks : []");

// Pitch (autocorrelation over 8192 samples, 50 to 1000 Hz) and level of the output, from the AnalyserNode tap
const MEASURE = `(async () => {
	const an = await RackWebAudio.analyse(16384);
	const a = RackWebAudio.analyser, sr = RackWebAudio.ctx.sampleRate;
	const x = new Float32Array(a.fftSize);
	a.getFloatTimeDomainData(x);
	const N = 8192, minLag = Math.floor(sr / 1000), maxLag = Math.ceil(sr / 50);
	let r0 = 0;
	for (let i = 0; i < N; i++) r0 += x[i] * x[i];
	const r = new Float64Array(maxLag + 2);
	let best = 0;
	for (let lag = minLag; lag <= maxLag + 1; lag++) {
		let s = 0;
		for (let i = 0; i < N; i++) s += x[i] * x[i + lag];
		r[lag] = r0 > 0 ? s / r0 : 0;
		if (lag <= maxLag && r[lag] > best) best = r[lag];
	}
	let f0 = 0;
	for (let lag = minLag + 1; lag <= maxLag; lag++) {
		if (r[lag] >= 0.9 * best && r[lag] >= r[lag - 1] && r[lag] >= r[lag + 1]) {
			const d = (r[lag - 1] - 2 * r[lag] + r[lag + 1]) ? 0.5 * (r[lag - 1] - r[lag + 1]) / (r[lag - 1] - 2 * r[lag] + r[lag + 1]) : 0;
			f0 = sr / (lag + d);
			break;
		}
	}
	return {f0, corr: best, rms: an.rms, peak: an.peak, peakHz: an.peakHz};
})()`;

// Viewport coordinates (CSS px) for the tutorial patch at 1280x800
const P = {
	welcomeClose: [863, 481],
	emptyRack: [1200, 700],
	fileMenu: [22, 14],
	fileOpen: [40, 57],
	fileSaveAs: [40, 120],
	vcfCutoff: [681, 155],
	audioDeviceText: [937, 111, 66, 16],
	browserAt: [1100, 330],
	browserFirstModule: [60, 205],
	newNoisePanel: [1082, 70, 40, 340],
	newNoiseWhite: [1101, 129],
	scopeIn2: [831, 400],
	wtvcoDisplay: [500, 515],
	wtLoad: [553, 747],
	wtSave: [553, 768],
};

let exitCode = 1;
try {
	await page.send("Page.addScriptToEvaluateOnNewDocument", {source: fs.readFileSync(path.join(here, "lib", "instrument.js"), "utf8")});
	await page.send("Browser.grantPermissions", {origin: new URL(server.url).origin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"]}, null).catch(() => {});

	// --- Boot
	step(`loading ${server.url}`);
	let mark = await page.navigate(server.url);
	const t0 = Date.now();
	await page.waitConsole(/Running window/, mark, +args.timeout * 1000);
	step(`Running window after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
	await sleep(3000);
	const imgBoot = await shot("01_boot");
	let s = await stats();
	check("before any gesture the AudioContext waits (Chrome autoplay policy)", s.state === "suspended" && s.thread === "clock", `state ${s.state}, device thread ${s.thread}`);

	// --- First click (closes the welcome tips): user gesture starts audio
	await page.click(...P.welcomeClose);
	await page.waitUntil("AudioContext running", async () => (await stats()).thread === "streaming", 10000).catch(() => {});
	s = await stats();
	check("first click starts the AudioContext and the device streams", s.state === "running" && s.thread === "streaming", `state ${s.state}, thread ${s.thread}, ${s.sampleRate} Hz, block ${s.blockSize}`);
	check("Audio module opened the Web Audio default output", page.console.some((l) => /Opened Web Audio device/.test(l.text)));
	await page.mouseMove(...P.emptyRack);
	const imgAudio = await shot("02_audio_running");
	{
		// The Audio module's display shows "Default out..." in yellow
		const [x, y, w, h] = P.audioDeviceText;
		let yellow = 0;
		for (let j = y; j < y + h; j++)
			for (let i = x; i < x + w; i++) {
				const k = (j * imgAudio.width + i) * 4;
				if (imgAudio.data[k] > 150 && imgAudio.data[k + 1] > 120 && imgAudio.data[k + 2] < 110) yellow++;
			}
		check("Audio module display shows the device name (yellow text pixels)", yellow > 40, `${yellow} yellow pixels in the device field (crop of 02_audio_running.png)`);
	}

	// --- Computer keyboard MIDI: hold Q (C5 on MIDI-CV; the patch's lowest oscillator is two octaves down, C3)
	{
		const before = await js(MEASURE);
		await page.keyDown("q");
		await sleep(1200);
		const held = await js(MEASURE);
		await shot("03_note_held");
		await page.keyUp("q");
		await sleep(2500);
		const after = await js(MEASURE);
		step(`before ${JSON.stringify(before)}\n       held ${JSON.stringify(held)}\n       released ${JSON.stringify(after)}`);
		const c3 = 130.81;
		const ratio = held.f0 / c3;
		check("holding Q plays a tone at C3 (130.8 Hz, the patch's lowest oscillator)", Math.abs(ratio - 1) < 0.03, `f0 ${held.f0.toFixed(2)} Hz (autocorrelation ${held.corr.toFixed(2)}), spectral peak ${held.peakHz.toFixed(1)} Hz`);
		check("tone has a non-trivial level", held.rms > 0.02, `rms ${held.rms.toFixed(4)}, peak ${held.peak.toFixed(3)}; before key ${before.rms.toExponential(2)}`);
		check("silence after release (envelope decayed)", after.rms < held.rms * 0.05, `rms ${after.rms.toExponential(2)}`);
	}

	// --- File menu opens with a real click
	const imgBeforeMenu = await shot("04a_before_menu");
	await page.click(...P.fileMenu);
	const imgMenu = await shot("04_file_menu");
	const menuDiff = regionDiff(imgBeforeMenu, imgMenu, 5, 28, 140, 190);
	check("File menu opens on a mouse click", menuDiff > 20, `mean pixel change ${menuDiff.toFixed(1)} under the File button`);

	// --- File > Save as: prompt, stored, downloaded (activation path: mouseup -> prompt -> download)
	let savedVcv = null;
	{
		page.dialogPlan.push({type: "prompt", accept: true, text: "e2e-patch"});
		const nClicks = (await instrumented()).length;
		await page.click(...P.fileSaveAs);
		savedVcv = await page.waitDownload("e2e-patch.vcv", downloadDir).catch((e) => (check("File > Save as downloads the patch", false, e.message), null));
		if (savedVcv) {
			const bytes = fs.readFileSync(savedVcv);
			let modules = -1;
			try {
				const j = JSON.parse(execFileSync("sh", ["-c", `zstd -dc "$1" | tar -xOf - patch.json`, "sh", savedVcv]).toString());
				modules = j.modules.length;
			}
			catch (e) {
				step(`could not extract ${savedVcv}: ${e.message}`);
			}
			check("File > Save as downloads the patch (zstd tar with patch.json)", bytes.subarray(0, 4).toString("hex") === "28b52ffd" && modules > 10, `${bytes.length} bytes, ${modules} modules`);
		}
		const c = (await instrumented()).slice(nClicks).find((x) => x.tag === "a");
		check("download started inside the mouseup handler with user activation", c && c.event === "mouseup" && c.active === true, JSON.stringify(c));
		await sleep(500);
		const title = await js("document.title");
		check("window title shows the saved patch", /e2e-patch/.test(title) && !/\*/.test(title), title);
		await shot("05_saved");
	}

	// --- File > Open (unsaved change -> confirm -> chooser)
	const openPatch = async (label, confirmDelayMs) => {
		await page.drag(P.vcfCutoff[0], P.vcfCutoff[1], P.vcfCutoff[0], P.vcfCutoff[1] - 30);
		const unsavedTitle = await js("document.title");
		page.dialogPlan.push({type: "confirm", accept: true, delayMs: confirmDelayMs});
		page.chooserFiles.push(savedVcv);
		const nChoosers = page.choosers.length;
		const nClicks = (await instrumented()).length;
		mark = page.console.length;
		await page.click(...P.fileMenu);
		await page.click(...P.fileOpen);
		await sleep(confirmDelayMs + 1500);
		let prompt = null;
		if (confirmDelayMs) {
			prompt = await js("(() => { const b = document.querySelector('#rack-activation button'); if (!b) return null; const r = b.getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + r.height / 2, text: document.getElementById('rack-activation').textContent}; })()");
			await shot("06_activation_prompt");
			check(`${label}: in-page prompt asks for a click when activation has expired`, prompt !== null, JSON.stringify(prompt));
			if (prompt) await page.click(prompt.x, prompt.y);
			await sleep(1500);
		}
		const loaded = await page.waitConsole(/Loading patch .*e2e-patch/, mark, 10000).then(() => true, () => false);
		const clicks = (await instrumented()).slice(nClicks).filter((x) => x.tag === "input");
		const title = await js("document.title");
		check(`${label}: file chooser opened and the patch loaded`, page.choosers.length === nChoosers + 1 && loaded, `title before "${unsavedTitle}", after "${title}"; input.click() calls ${JSON.stringify(clicks)}`);
		return clicks;
	};
	{
		const clicks = await openPatch("File > Open", 0);
		check("File > Open: chooser opened from the mouseup handler with user activation", clicks.length === 1 && clicks[0].event === "mouseup" && clicks[0].active, "");
		const clicks2 = await openPatch("File > Open, confirm answered after 6 s", 6000);
		check("slow confirm: chooser opened from the prompt's click handler", clicks2.length === 1 && clicks2[0].event === "click" && clicks2[0].active, "");
		await shot("07_opened");
	}

	// --- Module browser: right-click empty rack, search, click the module
	{
		const imgBefore = await shot("08a_before_browser");
		await page.click(...P.browserAt, {button: "right"});
		await sleep(500);
		await page.type("noise");
		await sleep(1500);
		await shot("08_browser");
		await page.click(...P.browserFirstModule);
		await page.mouseMove(...P.emptyRack);
		const w = await waitRegionChange(imgBefore, P.newNoisePanel, 40);
		await shot("09_module_added");
		check("module browser: Noise added where the rack was right-clicked", w.d > 40, `mean pixel change ${w.d.toFixed(1)} in the new module's area after ${w.seconds.toFixed(0)} s`);
	}

	// --- Cable: Noise WHITE output -> Scope IN 2
	{
		await page.drag(...P.newNoiseWhite, ...P.scopeIn2);
		await page.mouseMove(...P.emptyRack);
		await shot("10_cable");
	}

	// --- Reload: autosave restores the patch
	let noiseId = null;
	{
		page.dialogPlan.push({type: "beforeunload", accept: true});
		const nd = page.dialogs.length;
		mark = page.console.length;
		await page.send("Page.reload", {});
		await page.waitConsole(/Running window/, mark, +args.timeout * 1000);
		await sleep(3000);
		check("leave-page prompt for the unsaved patch", page.dialogs.slice(nd).some((d) => d.type === "beforeunload"));
		await page.click(...P.welcomeClose);
		await page.mouseMove(...P.emptyRack);
		const w = await waitRegionChange(imgAudio, P.newNoisePanel, 40);
		await shot("11_after_reload");
		const j = await readJson("/user/autosave/patch.json");
		const noises = j ? j.modules.filter((m) => m.plugin === "Fundamental" && m.model === "Noise") : [];
		const scope = j && j.modules.find((m) => m.model === "Scope");
		const added = noises.find((m) => m.id !== 19);
		noiseId = added && added.id;
		const cable = j && added && scope && j.cables.find((c) => c.outputModuleId === added.id && c.outputId === 0 && c.inputModuleId === scope.id && c.inputId === 1);
		check("reload: autosave has the added module and the new cable", added && cable, `${j ? j.modules.length : 0} modules, cable ${JSON.stringify(cable)}`);
		check("reload: the added module is drawn again", w.d > 40, `mean pixel change ${w.d.toFixed(1)} vs. the tutorial patch after ${w.seconds.toFixed(0)} s`);
		check("reload: patch path kept", /e2e-patch/.test(await js("document.title")), await js("document.title"));
	}

	// --- WT VCO (Fundamental): Load wavetable (async chooser via build-time patch), Save wavetable (download), drop .wav
	{
		// A 4-wave table, 256 points each (sample rate 256 makes the module take 256 as the wave length)
		const wav = path.join(outDir, "e2e-table.wav");
		const n = 1024;
		const b = Buffer.alloc(44 + n * 2);
		b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12);
		b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(256, 24); b.writeUInt32LE(512, 28);
		b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
		for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(20000 * Math.sin(2 * Math.PI * i / 256 * (1 + Math.floor(i / 256)))), 44 + i * 2);
		fs.writeFileSync(wav, b);

		// The WT VCO's wavetable file name, from the periodic autosave (every 15 s)
		const waitWtFilename = async (name) => {
			let f = null;
			await page.waitUntil(`WT VCO filename ${name}`, async () => {
				const j = await readJson("/user/autosave/patch.json");
				const m = j && j.modules.find((x) => x.model === "VCO2");
				f = m && m.data ? m.data.filename : null;
				return f === name;
			}, 25000, 1000).catch(() => {});
			return f;
		};
		// Context menu of the WT VCO (right-click on its display); items at the bottom of the menu
		const menu = async (name) => {
			await page.click(...P.wtvcoDisplay, {button: "right"});
			await sleep(800);
			return shot(name);
		};

		// Load wavetable: osdialog_file(OPEN) replaced by the asynchronous chooser (wasm/patches/Fundamental)
		await menu("12_wtvco_menu");
		page.chooserFiles.push(wav);
		let nChoosers = page.choosers.length;
		mark = page.console.length;
		await page.click(...P.wtLoad);
		await page.waitConsole(/Opened e2e-table\.wav/, mark, 10000).catch(() => {});
		await page.mouseMove(...P.emptyRack);
		await sleep(1000);
		await shot("13_wtvco_loaded");
		let f = await waitWtFilename("e2e-table.wav");
		check("WT VCO > Load wavetable: chooser opens and the module loads the file", page.choosers.length === nChoosers + 1 && f === "e2e-table.wav", `filename in autosave: ${f}`);

		// Save wavetable: prompt, file written by the plugin, downloaded by the osdialog shim's save watcher
		await menu("14_wtvco_menu2");
		page.dialogPlan.push({type: "prompt", accept: true, text: "e2e-saved-table"});
		await page.click(...P.wtSave);
		const saved = await page.waitDownload("e2e-saved-table.wav", downloadDir).catch(() => null);
		let detail = "no download";
		let ok = false;
		if (saved) {
			const d = fs.readFileSync(saved);
			ok = d.subarray(0, 4).toString() === "RIFF" && d.readUInt32LE(24) === 256 && d.readUInt32LE(40) === n * 2;
			detail = `${d.length} bytes, ${d.readUInt32LE(24)} Hz (= wave length), ${d.readUInt32LE(40) / 2} samples`;
		}
		check("WT VCO > Save wavetable downloads the WAV the plugin wrote", ok, detail);
		await page.mouseMove(...P.emptyRack);

		// Drop a .wav onto the WT VCO display
		const drop = path.join(outDir, "e2e-dropped.wav");
		fs.copyFileSync(wav, drop);
		mark = page.console.length;
		const dragData = {items: [], files: [drop], dragOperationsMask: 1};
		for (const type of ["dragEnter", "dragOver", "drop"]) await page.send("Input.dispatchDragEvent", {type, x: P.wtvcoDisplay[0], y: P.wtvcoDisplay[1], data: dragData});
		await sleep(1500);
		await shot("15_wtvco_dropped");
		f = await waitWtFilename("e2e-dropped.wav");
		check("drop a .wav on the WT VCO display loads it", page.console.slice(mark).some((l) => /Dropped .*e2e-dropped\.wav/.test(l.text)) && f === "e2e-dropped.wav", `filename in autosave: ${f}`);
	}

	check("no uncaught exceptions", page.exceptions.length === 0, page.exceptions.join(" | "));
	exitCode = T.failed.length ? 1 : 0;
}
catch (e) {
	check("no error", false, e.stack);
	const err = page.chromeStderr();
	if (err) log(err.slice(-2000), "error");
}
finally {
	await page.close();
	server.kill();
	fs.writeFileSync(path.join(outDir, "e2e.log"), logLines.join("\n") + "\n");
	log(`${T.summary()}. Screenshots and log in ${outDir}`, "result");
	if (!args.keep && !args.out) {
		// keep the output directory: it is small and the screenshots are the point of this test
	}
}
process.exit(exitCode);
