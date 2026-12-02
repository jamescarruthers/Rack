#!/usr/bin/env node
// WP6 performance measurement: engine CPU (Rack's own meter, Engine::getMeterAverage(), the "% avg" in the menu bar),
// audio underruns and heap size, for the tutorial patch, a generated 35-module Fundamental patch, and a denormal
// check (filters, envelopes and a feedback delay decaying to silence after a note).
// Needs a build with WASM_TEST=1 (wasm/src/perf_test.cpp). Patches are loaded by dropping a .vcv file on the page.
//
//   node wasm/test/perf.mjs [--dist wasm/build-test/dist] [--patch tutorial|heavy|denormal|all] [--seconds 20]
//                           [--decay 60] [--out DIR] [--json results.json]
//
// Prints one JSON line per measurement. Exit code 0 unless the page failed.

import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {launch, startServer, sleep, parseArgs, tmpRoot, DEFAULT_CHROME} from "./lib/harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2), {
	dist: path.join(here, "..", "build-test", "dist"),
	patch: "all",
	seconds: "20",
	decay: "60",
	out: "",
	json: "",
	chrome: DEFAULT_CHROME,
	headed: false,
	timeout: "120",
});
const outDir = args.out || fs.mkdtempSync(path.join(tmpRoot, "rack-perf-"));
fs.mkdirSync(outDir, {recursive: true});
const log = (line, kind) => {
	if (kind === "console" || kind === "step") return;
	process.stdout.write(line + "\n");
};

// --- Generated patches (plain JSON .vcv, which Rack loads like a v1 patch)
function patchBuilder() {
	const modules = [], cables = [];
	let nextId = 1, nextCable = 1, x = 0, row = 0;
	const add = (model, params = {}, plugin = "Fundamental", width = 15) => {
		const id = nextId++;
		modules.push({id, plugin, model, version: "2.0.0", params: Object.entries(params).map(([pid, value]) => ({id: +pid, value})), pos: [x, row]});
		x += width;
		if (x > 120) {
			x = 0;
			row++;
		}
		return id;
	};
	const cable = (o, oi, i, ii) => cables.push({id: nextCable++, outputModuleId: o, outputId: oi, inputModuleId: i, inputId: ii, color: "#f3374b"});
	const json = () => JSON.stringify({version: "2.6.6", zoom: 0.5, modules, cables});
	return {add, cable, json, modules};
}

// 6 voices of LFO -> ADSR -> (VCO -> VCF -> VCA-1), two mixers, Delay, Scope, Audio: 35 modules, all running
function heavyPatch() {
	const p = patchBuilder();
	const audio = p.add("AudioInterface2", {0: 1}, "Core");
	const mixA = p.add("VCMixer"), mixB = p.add("VCMixer");
	const delay = p.add("Delay", {0: Math.log10(250) / 4, 1: 0.6, 3: 0.4});
	const scope = p.add("Scope");
	const notes = [-12, -5, 0, 3, 7, 12];
	notes.forEach((semi, v) => {
		const lfo = p.add("LFO", {2: 0.5 + v * 0.3});
		const adsr = p.add("ADSR", {0: 0.1, 1: 0.4, 2: 0.5, 3: 0.4});
		const vco = p.add("VCO", {2: semi});
		const vcf = p.add("VCF", {0: 0.5, 2: 0.5});
		const vca = p.add("VCA-1");
		p.cable(lfo, 3, adsr, 4);
		p.cable(lfo, 0, vcf, 0);
		p.cable(vco, 2, vcf, 3);
		p.cable(vcf, 0, vca, 1);
		p.cable(adsr, 0, vca, 0);
		if (v < 4) p.cable(vca, 0, mixA, 1 + v);
		else p.cable(vca, 0, mixB, 1 + v - 4);
	});
	p.cable(mixA, 0, delay, 4);
	p.cable(delay, 0, audio, 0);
	p.cable(mixB, 0, audio, 1);
	p.cable(delay, 0, scope, 0);
	return p;
}

// Computer keyboard -> 6 voices of ADSR -> (VCO -> VCF (resonant) -> VCA-1), mixers, Delay with high feedback:
// after the key is released every envelope, filter state and the delay line decay exponentially towards zero,
// through the subnormal range.
function denormalPatch() {
	const p = patchBuilder();
	const audio = p.add("AudioInterface2", {0: 1}, "Core");
	const midi = p.add("MIDIToCVInterface", {}, "Core");
	p.modules[p.modules.length - 1].data = {channels: 1, polyMode: 0, midi: {driver: -11, deviceName: "QWERTY keyboard (US)", channel: -1}};
	const mixA = p.add("VCMixer"), mixB = p.add("VCMixer");
	const delay = p.add("Delay", {0: Math.log10(20) / 4, 1: 0.9, 3: 0.5});
	[0, 3, 7, 12, 15, 19].forEach((semi, v) => {
		const adsr = p.add("ADSR", {0: 0.05, 1: 0.3, 2: 0.7, 3: 0.5});
		const vco = p.add("VCO", {2: semi});
		const vcf = p.add("VCF", {0: 0.6, 2: 0.8});
		const vca = p.add("VCA-1");
		p.cable(midi, 1, adsr, 4);
		p.cable(midi, 0, vco, 0);
		p.cable(vco, 2, vcf, 3);
		p.cable(adsr, 0, vcf, 0);
		p.cable(vcf, 0, vca, 1);
		p.cable(adsr, 0, vca, 0);
		if (v < 4) p.cable(vca, 0, mixA, 1 + v);
		else p.cable(vca, 0, mixB, 1 + v - 4);
	});
	p.cable(mixA, 0, mixB, 3);
	p.cable(mixB, 0, delay, 4);
	p.cable(delay, 0, audio, 0);
	p.cable(delay, 0, audio, 1);
	return p;
}

const results = [];
const server = await startServer(args.dist);
let failed = false;

async function session(name, fn) {
	const page = await launch({chrome: args.chrome, headed: args.headed, autoplay: "allow", log});
	try {
		const mark = await page.navigate(server.url);
		await page.waitConsole(/Running window/, mark, +args.timeout * 1000);
		await sleep(3000);
		// Close the welcome tips
		await page.click(863, 481);
		await sleep(1000);
		await fn(page);
	}
	catch (e) {
		failed = true;
		log(`[perf] ${name}: ERROR ${e.stack}`);
	}
	finally {
		if (page.exceptions.length) {
			failed = true;
			log(`[perf] ${name}: uncaught exceptions ${page.exceptions.join(" | ")}`);
		}
		await page.close();
	}
}

const meter = (page) => page.evaluate("Module._rack_wp6_meter_average()");
async function sampleMeter(page, seconds) {
	const v = [];
	const s0 = await page.evaluate("RackWebAudio.stats()");
	for (let i = 0; i < seconds; i++) {
		await sleep(1000);
		v.push(await meter(page));
	}
	const s1 = await page.evaluate("RackWebAudio.stats()");
	const sorted = [...v].sort((a, b) => a - b);
	return {
		meanPct: +(100 * v.reduce((a, b) => a + b, 0) / v.length).toFixed(2),
		medianPct: +(100 * sorted[Math.floor(v.length / 2)]).toFixed(2),
		minPct: +(100 * sorted[0]).toFixed(2),
		maxPct: +(100 * sorted[sorted.length - 1]).toFixed(2),
		underruns: s1.underruns - s0.underruns,
		blockSize: s1.blockSize,
		sampleRate: s1.sampleRate,
	};
}

async function loadPatch(page, name, p) {
	const file = path.join(outDir, `${name}.vcv`);
	fs.writeFileSync(file, p.json());
	const mark = page.console.length;
	const dragData = {items: [], files: [file], dragOperationsMask: 1};
	for (const type of ["dragEnter", "dragOver", "drop"]) await page.send("Input.dispatchDragEvent", {type, x: 640, y: 400, data: dragData});
	await page.waitConsole(/Loading patch/, mark, 10000);
	await sleep(2000);
	const n = await page.evaluate("Module._rack_wp6_num_modules()");
	if (n !== p.modules.length) throw new Error(`${name}: ${n} modules in the engine, expected ${p.modules.length}`);
	await page.mouseMove(1200, 700);
	return n;
}

const heap = async (page) => ({
	heapTopMB: +((await page.evaluate("Module._rack_wp6_heap_top()")) / 1048576).toFixed(1),
	heapInUseMB: +((await page.evaluate("Module._rack_wp6_heap_in_use()")) / 1048576).toFixed(1),
	memoryMB: +((await page.evaluate("wasmMemory.buffer.byteLength")) / 1048576).toFixed(1),
});

function report(r) {
	results.push(r);
	log(`[perf] ${JSON.stringify(r)}`);
}

const which = args.patch === "all" ? ["tutorial", "heavy", "denormal"] : args.patch.split(",");
const secs = +args.seconds;

if (which.includes("tutorial")) await session("tutorial", async (page) => {
	await sleep(3000);
	const m = await sampleMeter(page, secs);
	report({dist: args.dist, patch: "tutorial", modules: await page.evaluate("Module._rack_wp6_num_modules()"), ...m, ...(await heap(page))});
	await page.screenshot(path.join(outDir, "tutorial.png"));
});

if (which.includes("heavy")) await session("heavy", async (page) => {
	const n = await loadPatch(page, "heavy", heavyPatch());
	await sleep(5000);
	const an = await page.evaluate("RackWebAudio.analyse(8192)");
	const m = await sampleMeter(page, secs);
	report({dist: args.dist, patch: "heavy", modules: n, ...m, outputRms: +an.rms.toFixed(3), ...(await heap(page))});
	await page.screenshot(path.join(outDir, "heavy.png"));
});

if (which.includes("denormal")) await session("denormal", async (page) => {
	const n = await loadPatch(page, "denormal", denormalPatch());
	await sleep(3000);
	const idle = await sampleMeter(page, 10);
	// Hold a chord-less single key for a while, then release and watch the decay
	await page.keyDown("q");
	await sleep(1000);
	const playing = await sampleMeter(page, 5);
	const anPlaying = await page.evaluate("RackWebAudio.analyse(8192)");
	await page.keyUp("q");
	const windows = [];
	const decay = +args.decay;
	for (let t = 0; t < decay; t += 10) {
		const w = await sampleMeter(page, 10);
		const an = await page.evaluate("RackWebAudio.analyse(8192)");
		windows.push({fromS: t, toS: t + 10, meanPct: w.meanPct, medianPct: w.medianPct, maxPct: w.maxPct, outputRms: an.rms});
	}
	report({dist: args.dist, patch: "denormal", modules: n, idleBeforeNote: idle, playing: {...playing, outputRms: anPlaying.rms}, afterRelease: windows});
});

server.kill();
if (args.json) fs.writeFileSync(args.json, JSON.stringify(results, null, "\t"));
process.exit(failed ? 1 : 0);
