#!/usr/bin/env node
// Hidden modules (wasm/include/wasm/hidden.hpp): modules that run in the engine and are saved with the patch, but have
// no widget and whose panel graphics are not shipped. Needs a WASM_TEST=1 build that hides Core and every Fundamental
// model except VCA-1, with the hidden panels left out of Rack.data:
//
//   R=$PWD   # repository root
//   make -C wasm -j4 BUILD=build-hidden-test WASM_TEST=1 \
//     HIDDEN_PLUGINS="Core $(node -e 'console.log(require("./plugins/Fundamental/plugin.json").modules.map(m=>m.slug).filter(s=>s!=="VCA-1").map(s=>"Fundamental:"+s).join(" "))')" \
//     ASSET_EXCLUDE="$R/plugins/Fundamental/res/* !$R/plugins/Fundamental/res/VCA-1*"
//   node wasm/test/hidden.mjs --dist wasm/build-hidden-test/dist [--out DIR] [--headed]
//
// (HIDDEN_PLUGINS leaves out res/Core by itself. The suite checks the build's configuration first and stops if it
// does not match.) The factory template then is a mixed patch: VCA-1 visible, 15 hidden modules (Core Audio-2 and
// MIDI-CV, Fundamental VCOs, ...), 5 hidden cables to VCA-1 and 17 between hidden modules.
//
// Checks: the build configuration and the absent panel files; boot with the template (one widget, Audio-2 is master,
// Web Audio streams, a held key plays through the hidden MIDI-CV); a patch of a hidden VCO into a hidden Audio-2
// plays a 261.6 Hz tone with no widget at all; save/load and autosave/reload keep hidden modules, cables, positions,
// colors and module data unchanged; a visible cable dragged onto an input with a hidden cable replaces it (undo/redo);
// deleting the visible module by key removes its hidden cables and undo restores them; select all, duplicate with
// cables, delete selection, paste of JSON with hidden models, disconnect, clear cables; the module browser lists
// only VCA-1; File > New; no exceptions, no missing-file warnings, no widget created for a hidden model.
// Exit code 0 if every check passed.

import fs from "node:fs";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {launch, startServer, sleep, parseArgs, tmpRoot, DEFAULT_CHROME, Checks} from "./lib/harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");
const args = parseArgs(process.argv.slice(2), {
	dist: path.join(here, "..", "build-hidden-test", "dist"),
	out: "",
	chrome: DEFAULT_CHROME,
	headed: false,
	timeout: "120",
});
const outDir = args.out || fs.mkdtempSync(path.join(tmpRoot, "rack-hidden-"));
fs.mkdirSync(outDir, {recursive: true});

const logLines = [];
const log = (line, kind) => {
	logLines.push(line);
	if (kind === "console" && !/Hidden|hidden|Removing|error|warn|Assert|Abort|Web Audio|Loading patch/i.test(line)) return;
	if (kind === "console" && / info .*Hidden module /.test(line)) return;
	process.stdout.write(line + "\n");
};
const step = (m) => log(`[hidden] ${m}`, "step");
const T = new Checks("hidden", log);
const check = T.check.bind(T);

const server = await startServer(args.dist);
const page = await launch({chrome: args.chrome, headed: args.headed, autoplay: "allow", width: 1280, height: 800, log});
const js = (e, o) => page.evaluate(e, o);
const shot = async (name) => {
	await page.frames(4);
	const file = path.join(outDir, `${name}.png`);
	await page.screenshot(file);
	step(`screenshot ${file}`);
};
/** Runs a command of wasm/src/hidden_test.cpp. Returns its JSON result (the state for actions). */
const call = async (cmd) => {
	const out = await js(`(() => { Module.FS.writeFile('/tmp/hidden_cmd', ${JSON.stringify(cmd)}); Module._rack_hidden_test_call(); return Module.FS.readFile('/tmp/hidden_out', {encoding: 'utf8'}); })()`);
	const r = JSON.parse(out);
	if (r && r.error) step(`command "${cmd}" failed: ${r.error}`);
	return r;
};
const writeFile = (p, text) => js(`Module.FS.writeFile(${JSON.stringify(p)}, ${JSON.stringify(text)})`);
const exists = (p) => js(`Module.FS.analyzePath(${JSON.stringify(p)}).exists`);
const stats = () => js("RackWebAudio.stats()");

// Pitch (autocorrelation) and level of the output, as in e2e.mjs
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

/** Patch JSON reduced to what must round-trip: modules (without the plugin version) and cables, sorted by ID. */
function normalize(p) {
	const modules = (p.modules || []).map((m) => {
		const o = {...m};
		delete o.version;
		return o;
	}).sort((a, b) => a.id - b.id);
	const cables = (p.cables || []).map((c) => ({...c})).sort((a, b) => a.id - b.id);
	return {modules, cables, masterModuleId: p.masterModuleId};
}
const stable = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x)) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x);
function diff(a, b) {
	const out = [];
	const am = new Map(a.modules.map((m) => [m.id, m])), bm = new Map(b.modules.map((m) => [m.id, m]));
	for (const [id, m] of am) if (!bm.has(id)) out.push(`module ${id} ${m.model} missing`); else if (stable(m) !== stable(bm.get(id))) out.push(`module ${id} ${m.model}: ${stable(m)} != ${stable(bm.get(id))}`);
	for (const [id, m] of bm) if (!am.has(id)) out.push(`module ${id} ${m.model} added`);
	const ac = new Map(a.cables.map((c) => [c.id, c])), bc = new Map(b.cables.map((c) => [c.id, c]));
	for (const [id, c] of ac) if (!bc.has(id)) out.push(`cable ${id} missing`); else if (stable(c) !== stable(bc.get(id))) out.push(`cable ${id}: ${stable(c)} != ${stable(bc.get(id))}`);
	for (const [id] of bc) if (!ac.has(id)) out.push(`cable ${id} added`);
	if (a.masterModuleId !== b.masterModuleId) out.push(`masterModuleId ${a.masterModuleId} != ${b.masterModuleId}`);
	return out;
}

const VCA = 23; // VCA-1 in the factory template
const cablesOn = (s, id) => s.cables.filter((c) => c.in === id || c.out === id);
const key = (c) => `${c.out}:${c.outId}>${c.in}:${c.inId}`;

let exitCode = 1;
try {
	// --- Boot with the factory template
	step(`loading ${server.url}`);
	let mark = await page.navigate(server.url);
	const t0 = Date.now();
	await page.waitConsole(/Running window/, mark, +args.timeout * 1000);
	step(`Running window after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
	await sleep(3000);
	await shot("01_boot");

	// --- Build configuration
	{
		const a = await call("isHidden Core AudioInterface2");
		const v = await call("isHidden Fundamental VCO");
		const w = await call("isHidden Fundamental VCA-1");
		const configOk = a.hidden && a.pluginHidden && v.hidden && v.modelHidden && !w.hidden && !w.modelHidden && w.exists && !w.pluginHidden;
		check("build hides Core and Fundamental:VCO, not Fundamental:VCA-1", configOk, `Core/Audio2 ${JSON.stringify(a)}, VCO ${JSON.stringify(v)}, VCA-1 ${JSON.stringify(w)}`);
		if (!configOk)
			throw new Error("this build is not configured as the suite needs, see the comment at the top of hidden.mjs");
		const specs = [
			["Core,Fundamental", "Fundamental", "VCO", true],
			["Core,Fundamental", "Core", "Notes", true],
			["Core,Fundamental", "Other", "VCO", false],
			["Core,Fundamental:VCO", "Fundamental", "VCO", true],
			["Core,Fundamental:VCO", "Fundamental", "VCF", false],
			[",,Fundamental:VCO,", "Fundamental", "VCO", true],
			[",,Fundamental:VCO,", "Core", "Notes", false],
			["Fundamental:", "Fundamental", "VCO", false],
		];
		const bad = [];
		for (const [spec, p, m, want] of specs) {
			const r = await call(`specHides ${spec} ${p} ${m}`);
			if (r.hidden !== want) bad.push(`${spec} ${p}/${m} -> ${r.hidden}`);
		}
		check("RACK_WASM_HIDDEN_PLUGINS parsing (plugin and Plugin:Model entries)", bad.length === 0, bad.join("; ") || `${specs.length} cases`);
		const files = {
			"/rack/res/Core": false,
			"/rack/res/Core/AudioInterface2.svg": false,
			"/rack/res/Core/Audio2.svg": false,
			"/rack/plugins/Fundamental/res/VCO.svg": false,
			"/rack/plugins/Fundamental/res/VCO-dark.svg": false,
			"/rack/plugins/Fundamental/res/Scope.svg": false,
			"/rack/plugins/Fundamental/res/VCA-1.svg": true,
			"/rack/plugins/Fundamental/plugin.json": true,
			"/rack/Core.json": true,
		};
		const wrong = [];
		for (const [p, want] of Object.entries(files)) if ((await exists(p)) !== want) wrong.push(`${p} ${want ? "missing" : "present"}`);
		check("hidden panels are not in the virtual file system (VCA-1's are)", wrong.length === 0, wrong.join(", ") || Object.keys(files).join(" "));
	}

	// --- Factory template: mixed patch
	let s = await call("state");
	const audio = s.modules.find((m) => m.model === "AudioInterface2");
	{
		const visible = s.widgets.map((w) => `${w.plugin}/${w.model}`);
		check("template: only VCA-1 has a widget", visible.length === 1 && s.widgets[0].id === VCA, visible.join(", "));
		const hiddenModules = s.modules.filter((m) => m.hidden && !m.widget).length;
		check("template: all other modules run hidden in the engine", s.modules.length === 16 && hiddenModules === 15, `${s.modules.length} modules, ${hiddenModules} hidden without widget`);
		const hiddenCables = s.cables.filter((c) => c.hidden && !c.widget).length;
		check("template: every cable is hidden (no CableWidget)", s.cables.length === 22 && hiddenCables === 22 && s.cableWidgets === 0, `${s.cables.length} cables, ${hiddenCables} hidden, ${s.cableWidgets} cable widgets, ${cablesOn(s, VCA).length} on VCA-1`);
		check("template: hidden Audio-2 is the engine's master module", audio && s.master === audio.id, `master ${s.master} (${s.masterModel})`);
		await page.waitUntil("audio streaming", async () => (await stats()).thread === "streaming", 10000).catch(() => {});
		const st = await stats();
		check("template: Web Audio device opened by the hidden Audio-2 and streaming", st.thread === "streaming" && page.console.some((l) => /Opened Web Audio device/.test(l.text)), `state ${st.state}, thread ${st.thread}`);
	}

	// --- Hidden MIDI-CV: the computer keyboard plays through hidden modules
	{
		await page.click(1200, 700); // focus the canvas (empty rack, no module there)
		await page.mouseMove(1200, 700);
		const before = await js(MEASURE);
		await page.keyDown("q");
		await sleep(1200);
		const held = await js(MEASURE);
		await page.keyUp("q");
		await sleep(2500);
		const after = await js(MEASURE);
		step(`key q: before rms ${before.rms.toExponential(2)}, held f0 ${held.f0.toFixed(2)} rms ${held.rms.toFixed(4)}, after rms ${after.rms.toExponential(2)}`);
		check("held key plays C3 through hidden MIDI-CV, VCOs, VCF and Audio-2", Math.abs(held.f0 / 130.81 - 1) < 0.03 && held.rms > 0.02, `f0 ${held.f0.toFixed(2)} Hz, rms ${held.rms.toFixed(4)}`);
		check("silence after release", after.rms < held.rms * 0.05, `rms ${after.rms.toExponential(2)}`);
	}

	// Reference: the template as loaded, and its module JSON for the patches below
	const P0 = await call("patchJson");
	const N0 = normalize(P0);
	const audioJ = P0.modules.find((m) => m.id === audio.id);
	const vcaJ = P0.modules.find((m) => m.id === VCA);
	{
		// Compare with the template file: hidden positions, colors and module data are what it contains
		const tplDir = path.join(outDir, "template");
		fs.mkdirSync(tplDir, {recursive: true});
		execFileSync("sh", ["-c", `zstd -dc "$1" | tar -xf - -C "$2"`, "sh", path.join(repo, "template.vcv"), tplDir]);
		const tpl = JSON.parse(fs.readFileSync(path.join(tplDir, "patch.json"), "utf8"));
		const tm = new Map(tpl.modules.map((m) => [m.id, m]));
		const bad = [];
		for (const m of N0.modules) {
			const t = tm.get(m.id);
			if (!t) { bad.push(`module ${m.id} not in template`); continue; }
			if (stable(m.pos) !== stable(t.pos)) bad.push(`pos of ${m.id} ${m.model}: ${stable(m.pos)} vs ${stable(t.pos)}`);
			if ((m.leftModuleId ?? -1) !== (t.leftModuleId ?? -1) || (m.rightModuleId ?? -1) !== (t.rightModuleId ?? -1)) bad.push(`expanders of ${m.id} ${m.model}: ${m.leftModuleId}/${m.rightModuleId} vs ${t.leftModuleId}/${t.rightModuleId}`);
			// Module data that does not change at run time (Audio-2 picks the Web Audio driver, MIDI-CV and VCA Mix
			// update theirs while running)
			if (["Notes", "VCO2"].includes(m.model) && stable(m.data) !== stable(t.data)) bad.push(`data of ${m.id} ${m.model}`);
		}
		const tc = new Map(tpl.cables.map((c) => [c.id, c]));
		for (const c of N0.cables) {
			const t = tc.get(c.id);
			if (!t || stable(c) !== stable(t)) bad.push(`cable ${c.id}: ${stable(c)} vs ${stable(t)}`);
		}
		if (N0.cables.length !== tpl.cables.length) bad.push(`${N0.cables.length} cables vs ${tpl.cables.length}`);
		check("saved patch keeps the template's hidden positions, expanders, cable colors and module data", bad.length === 0, bad.slice(0, 6).join("; ") || `${N0.modules.length} modules, ${N0.cables.length} cables; Audio-2 data ${JSON.stringify(audioJ.data)}`);
	}

	// --- Save as a file, open it again: unchanged
	{
		await call("saveTo /tmp/hidden-mixed.vcv");
		const r = await call("load /tmp/hidden-mixed.vcv");
		await sleep(1500);
		const d = diff(N0, normalize(await call("patchJson")));
		check("save -> open: hidden modules, cables and data unchanged", !r.error && d.length === 0, d.slice(0, 6).join("; ") || `${N0.modules.length} modules, ${N0.cables.length} cables`);
		const vco2 = N0.modules.find((m) => m.model === "VCO2");
		check("save -> open: patch storage of a hidden module (WT VCO wavetable.wav) kept", vco2 && (await exists(`/user/autosave/modules/${vco2.id}/wavetable.wav`)), vco2 ? `module ${vco2.id}` : "no VCO2");
		s = await call("state");
		check("save -> open: still only VCA-1 drawn, Audio-2 master", s.widgets.length === 1 && s.cableWidgets === 0 && s.master === audio.id, `${s.widgets.length} widgets, master ${s.master}`);
	}

	// --- Hidden VCO -> hidden Audio-2: a tone with no widget at all
	{
		const vco = {id: 101, plugin: "Fundamental", model: "VCO", params: [], pos: [3, 0]};
		const patch = {
			version: P0.version,
			modules: [audioJ, vco],
			cables: [
				{id: 201, outputModuleId: 101, outputId: 0, inputModuleId: audio.id, inputId: 0, color: "#ff0000"},
				{id: 202, outputModuleId: 101, outputId: 0, inputModuleId: audio.id, inputId: 1, color: "#00ff00"},
			],
		};
		await writeFile("/tmp/hidden-tone.vcv", JSON.stringify(patch));
		const r = await call("load /tmp/hidden-tone.vcv");
		await sleep(2500);
		s = await call("state");
		await shot("02_tone_patch");
		check("tone patch: zero module and cable widgets, 2 hidden modules, 2 hidden cables", !r.error && s.widgets.length === 0 && s.cableWidgets === 0 && s.modules.length === 2 && s.cables.length === 2 && s.cables.every((c) => c.hidden), `${s.widgets.length} widgets, ${s.modules.length} modules, ${s.cables.length} cables`);
		check("tone patch: Audio-2 master, device streaming", s.master === audio.id && (await stats()).thread === "streaming", `master ${s.master}`);
		const m = await js(MEASURE);
		check("tone patch: hidden VCO (C4 sine) heard through hidden Audio-2", Math.abs(m.peakHz - 261.63) < 3 && m.rms > 0.1, `peak ${m.peakHz.toFixed(1)} Hz, f0 ${m.f0.toFixed(1)} Hz, rms ${m.rms.toFixed(3)}, peak level ${m.peak.toFixed(3)}`);
		const pj = normalize(await call("patchJson"));
		check("tone patch: saved with positions and colors", stable(pj.modules.find((x) => x.id === 101).pos) === stable([3, 0]) && pj.cables.find((c) => c.id === 202)?.color === "#00ff00", stable(pj.cables));
	}

	// --- Back to the template with File > New (no unsaved changes: the patch was just opened, so no confirmation)
	{
		const r = await call("new");
		await sleep(2000);
		s = await call("state");
		const d = diff(N0, normalize(await call("patchJson")));
		check("File > New loads the template with its hidden modules", !r.error && s.widgets.length === 1 && s.modules.length === N0.modules.length && s.master === audio.id && d.length === 0, d.slice(0, 4).join("; ") || `${s.widgets.length} widget, ${s.modules.length} modules`);
		await page.mouseMove(1200, 700);
		await shot("03_template");
	}

	// --- A visible cable onto an input with a hidden cable replaces it; undo/redo
	{
		s = await call("state");
		const hiddenIn = s.cables.find((c) => c.in === VCA && c.inId === 1);
		const outPos = await call(`portPos ${VCA} out 0`);
		const inPos = await call(`portPos ${VCA} in 1`);
		step(`VCA-1 out ${JSON.stringify(outPos)} in ${JSON.stringify(inPos)}, hidden cable on IN ${JSON.stringify(hiddenIn)}`);
		const f0 = s.frame;
		await page.drag(outPos.x, outPos.y, inPos.x, inPos.y, {steps: 16});
		await page.mouseMove(1200, 700);
		await sleep(500);
		let s2 = await call("state");
		await shot("04_visible_over_hidden");
		let onIn = s2.cables.filter((c) => c.in === VCA && c.inId === 1);
		check("visible cable dragged onto an input with a hidden cable replaces it", hiddenIn && onIn.length === 1 && onIn[0].widget && onIn[0].out === VCA && !s2.cables.some((c) => c.id === hiddenIn.id) && s2.cableWidgets === 1, JSON.stringify(onIn));
		check("no crash: engine keeps running", s2.frame > f0 && page.exceptions.length === 0, `frame ${f0} -> ${s2.frame}, undo "${s2.undo}"`);
		const others = (st) => st.cables.filter((c) => !(c.in === VCA && c.inId === 1)).map(key).sort().join(",");
		check("other hidden cables untouched", others(s2) === others(s), "");
		s2 = await call("undo");
		onIn = s2.cables.filter((c) => c.in === VCA && c.inId === 1);
		const restored = s2.cables.find((c) => c.id === hiddenIn.id);
		const colorBack = normalize(await call("patchJson")).cables.find((c) => c.id === hiddenIn.id)?.color;
		const colorWas = N0.cables.find((c) => c.id === hiddenIn.id)?.color;
		check("undo restores the hidden cable (same ID and color) and removes the visible one", restored && !restored.widget && key(restored) === key(hiddenIn) && onIn.length === 1 && s2.cableWidgets === 0 && colorBack === colorWas, `${JSON.stringify(onIn)}, color ${colorBack} (was ${colorWas})`);
		s2 = await call("redo");
		onIn = s2.cables.filter((c) => c.in === VCA && c.inId === 1);
		check("redo replaces it again", onIn.length === 1 && onIn[0].widget && !s2.cables.some((c) => c.id === hiddenIn.id), JSON.stringify(onIn));
		// Unplugging the visible cable later does not bring the hidden one back (by design)
		s2 = await call(`disconnectModule ${VCA}`);
		onIn = s2.cables.filter((c) => c.in === VCA && c.inId === 1);
		check("unplugging the visible cable leaves the input empty; Disconnect leaves the other hidden cables", onIn.length === 0 && s2.cableWidgets === 0 && cablesOn(s2, VCA).length === 4, `${cablesOn(s2, VCA).length} cables on VCA-1`);
		await call("undo");
		await call("undo");
		const d = diff(N0, normalize(await call("patchJson")));
		check("undo back to the template", d.length === 0, d.slice(0, 4).join("; "));
	}

	// --- Delete the visible module (Delete key over it): its hidden cables go too; undo restores them
	{
		s = await call("state");
		const box = await call(`moduleBox ${VCA}`);
		const before = cablesOn(s, VCA).map((c) => c.id).sort();
		await page.mouseMove((box.x + box.x2) / 2, box.y + 60);
		await page.frames(4);
		await page.key("Delete");
		await sleep(500);
		let s2 = await call("state");
		check("Delete key on VCA-1 removes it and its 5 hidden cables", !s2.modules.some((m) => m.id === VCA) && cablesOn(s2, VCA).length === 0 && before.length === 5 && s2.cables.length === s.cables.length - 5 && s2.modules.length === s.modules.length - 1, `${s2.modules.length} modules, ${s2.cables.length} cables, undo "${s2.undo}"`);
		s2 = await call("undo");
		const after = cablesOn(s2, VCA).map((c) => c.id).sort();
		const d = diff(N0, normalize(await call("patchJson")));
		check("undo restores VCA-1 with its hidden cables (same IDs, colors)", s2.widgets.length === 1 && stable(after) === stable(before) && d.length === 0, d.slice(0, 4).join("; ") || `${after.length} cables`);
		s2 = await call("redo");
		check("redo deletes them again", !s2.modules.some((m) => m.id === VCA) && cablesOn(s2, VCA).length === 0, "");
		await call("undo");
	}

	// --- Selection: select all, copy, duplicate with cables, delete selection
	{
		s = await call("selectAll");
		const sel = await call("selectionJson");
		check("select all + copy: only the visible module, no hidden cables", sel.modules.length === 1 && sel.modules[0].model === "VCA-1" && sel.cables.length === 0, `${sel.modules.map((m) => m.model)} / ${sel.cables.length} cables`);
		let s2 = await call("cloneSelection");
		check("duplicate with cables: a visible VCA-1 copy, no hidden cables copied", s2.widgets.length === 2 && s2.cables.length === s.cables.length, `${s2.widgets.length} widgets, ${s2.cables.length} cables`);
		await call("undo");
		// (The copy was placed next to VCA-1, which replaced VCA-1's expander link to the hidden VCF, as adjacency
		// does for visible modules. Compare with the state from here on.)
		const Nsel = normalize(await call("patchJson"));
		await call("selectAll");
		s2 = await call("deleteSelection");
		check("delete selection: VCA-1 and its hidden cables removed, hidden modules stay", s2.widgets.length === 0 && s2.modules.length === s.modules.length - 1 && cablesOn(s2, VCA).length === 0, `${s2.modules.length} modules, ${s2.cables.length} cables`);
		await call("undo");
		const d = diff(Nsel, normalize(await call("patchJson")));
		check("undo delete selection: unchanged", d.length === 0, d.slice(0, 4).join("; "));
	}

	// --- Paste JSON that contains hidden models: they are skipped, the visible one is added
	{
		const mark2 = page.console.length;
		const sel = {
			modules: [
				{...audioJ, id: 1, pos: [0, 0]},
				{...vcaJ, id: 2, pos: [10, 0]},
				{id: 3, plugin: "Fundamental", model: "VCO", params: [], pos: [20, 0]},
			],
			cables: [
				{id: 1, outputModuleId: 3, outputId: 0, inputModuleId: 2, inputId: 1, color: "#ff0000"},
				{id: 2, outputModuleId: 2, outputId: 0, inputModuleId: 1, inputId: 0, color: "#ff0000"},
			],
		};
		await writeFile("/tmp/hidden-sel.json", JSON.stringify(sel));
		s = await call("state");
		let s2 = await call("pasteFile /tmp/hidden-sel.json");
		check("paste of a selection with hidden models adds only VCA-1, no cables", !s2.error && s2.widgets.length === 2 && s2.modules.length === s.modules.length + 1 && s2.cables.length === s.cables.length, `${s2.widgets.length} widgets, ${s2.modules.length} modules, ${s2.cables.length} cables`);
		await call("undo");
		await writeFile("/tmp/hidden-one.json", JSON.stringify({...audioJ, id: 1}));
		s2 = await call("pasteFile /tmp/hidden-one.json");
		check("paste of a single hidden module adds nothing", !s2.error && s2.widgets.length === 1 && s2.modules.length === s.modules.length, `${s2.widgets.length} widgets, ${s2.modules.length} modules`);
		const skipped = page.console.slice(mark2).filter((l) => /is hidden in this build/.test(l.text)).length;
		check("pasted hidden modules are reported in the log", skipped === 3, `${skipped} lines`);
	}

	// --- Disconnect all cables (Patch menu): hidden cables stay
	{
		s = await call("state");
		const s2 = await call("clearCables");
		check("clear cables keeps hidden cables (they cannot be re-plugged)", s2.cables.length === s.cables.length, `${s2.cables.length} cables`);
	}

	// --- Module browser: right click on the empty rack
	{
		const mark2 = page.console.length;
		await page.click(1200, 700, {button: "right"});
		await sleep(3000);
		const b = await call("browser");
		await shot("05_browser");
		const created = page.console.slice(mark2).filter((l) => /Creating module widget/.test(l.text)).map((l) => l.text.replace(/.*Creating module widget /, ""));
		check("module browser lists only the visible model", b.shown && b.modelBoxes === 1 && b.visibleModelBoxes === 1, `${JSON.stringify(b)}; previews created: ${created.join(", ")}`);
		await page.key("Escape");
		await sleep(500);
	}

	// --- Autosave, reload: the patch comes back unchanged
	{
		const Nb = normalize(await call("patchJson"));
		page.dialogPlan.push({type: "beforeunload", accept: true});
		mark = page.console.length;
		await page.send("Page.reload", {});
		await page.waitConsole(/Running window/, mark, +args.timeout * 1000);
		await sleep(3000);
		const loaded = page.console.slice(mark).some((l) => /Loading autosave/.test(l.text));
		const d = diff(Nb, normalize(await call("patchJson")));
		s = await call("state");
		check("reload restores the autosave with hidden modules and cables unchanged", loaded && d.length === 0 && s.widgets.length === 1, d.slice(0, 6).join("; ") || `${s.modules.length} modules, ${s.cables.length} cables`);
		await page.waitUntil("audio streaming", async () => (await stats()).thread === "streaming", 10000).catch(() => {});
		check("after reload: Audio-2 master and streaming", s.master === audio.id && (await stats()).thread === "streaming", `master ${s.master}`);
		await page.mouseMove(1200, 700);
		await shot("06_after_reload");
	}

	// --- Whole run: nothing tried to load a hidden panel or create a hidden widget
	{
		const all = page.console.map((l) => l.text);
		const svgWarn = all.filter((t) => /Failed to load SVG|res\/Core\/|Fundamental\/res\/(?!VCA-1)/.test(t));
		check("no missing-file warnings or reads of hidden panels", svgWarn.length === 0, svgWarn.slice(0, 3).join(" | "));
		const created = [...new Set(all.filter((t) => /Creating module widget/.test(t)).map((t) => t.replace(/.*Creating module widget /, "")))];
		check("widgets were created only for VCA-1", created.length === 1 && /VCA/.test(created[0]), created.join(", "));
		const lost = all.filter((t) => /Cannot find (Module|Cable)Widget|Cannot find (Module|Cable) |Cable cannot find/.test(t));
		check("no lookups of widgets for hidden modules or cables", lost.length === 0, lost.slice(0, 3).join(" | "));
		const fatal = all.filter((t) => /Assertion|Aborted|RuntimeError/.test(t));
		check("no uncaught exceptions, assertions or aborts", page.exceptions.length === 0 && fatal.length === 0, [...page.exceptions, ...fatal].slice(0, 3).join(" | "));
	}

	exitCode = T.failed.length ? 1 : 0;
}
catch (e) {
	log(`[hidden] FAIL: ${e.stack || e}`, "result");
}
finally {
	fs.writeFileSync(path.join(outDir, "hidden.log"), logLines.join("\n") + "\n");
	log(T.summary(), "result");
	log(`[hidden] log and screenshots in ${outDir}`, "result");
	await page.close();
	server.kill();
	process.exit(exitCode);
}
