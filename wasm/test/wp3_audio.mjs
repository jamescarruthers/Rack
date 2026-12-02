#!/usr/bin/env node
// WP3 acceptance test: Web Audio output, block sizes, engine threads and Web MIDI in headless Chrome.
// Based on wasm/test/smoke.mjs. Needs a build with the test hooks (wasm/src/webaudio_test.cpp):
//
//   FLAGS=-DRACK_WASM_TEST make -C wasm -j8 BUILD=build-wp3
//   node wasm/test/wp3_audio.mjs [--dist wasm/build-wp3/dist] [--log out.log] [--gesture] [--quick]
//
// --gesture  launch Chrome without --autoplay-policy=no-user-gesture-required and start audio with a synthetic
//            click (CDP Input.dispatchMouseEvent), to check the first-gesture path.
// --quick    shorter measurements.
//
// Exit code 0 if every check passed.

import {spawn} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2), {
	dist: path.join(here, "..", "build-wp3", "dist"),
	log: "",
	chrome: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	gesture: false,
	quick: false,
	headed: false,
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
const lines = [];
const showRe = /Web Audio|Web MIDI|WP3|Engine thread|Worker|worklet|AudioContext|UNCAUGHT|\[wp3\]|pool|deadlock|Aborted|error/i;
function record(line, show) {
	lines.push(line);
	if (show || showRe.test(line)) process.stdout.write(line + "\n");
}
const results = [];
function check(name, ok, detail) {
	results.push({name, ok, detail});
	record(`[wp3] ${ok ? "PASS" : "FAIL"} ${name}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`, true);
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

const profile = fs.mkdtempSync(path.join(process.env.SMOKE_TMPDIR || os.tmpdir(), "rack-wp3-"));
const chromeArgs = [
	`--user-data-dir=${profile}`,
	"--remote-debugging-port=0",
	"--no-first-run",
	"--no-default-browser-check",
	"--use-angle=swiftshader",
	"--enable-unsafe-swiftshader",
	"--window-size=1280,800",
	"about:blank",
];
if (!args.gesture) chromeArgs.unshift("--autoplay-policy=no-user-gesture-required");
else chromeArgs.unshift("--autoplay-policy=document-user-activation-required");
if (!args.headed) chromeArgs.unshift("--headless=new");
const chrome = spawn(args.chrome, chromeArgs, {stdio: ["ignore", "ignore", "pipe"]});
let chromeStderr = "";
chrome.stderr.on("data", (d) => (chromeStderr += d));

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
	const sessionNames = new Map();
	let booted = false;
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
			if (/Running window/.test(text)) booted = true;
		}
		else if (msg.method === "Runtime.exceptionThrown") {
			exceptions++;
			const d = p.exceptionDetails;
			record(`[${src}] UNCAUGHT EXCEPTION: ${d.exception ? d.exception.description : d.text} (${d.url || ""}:${d.lineNumber})`, true);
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
	await send("Emulation.setDeviceMetricsOverride", {width: 1280, height: 800, deviceScaleFactor: 1, mobile: false}, sessionId);
	record(`[wp3] loading ${baseUrl}`, true);
	await send("Page.navigate", {url: baseUrl}, sessionId);

	// Evaluates JS in the page. Times out (reported as a deadlock) if the main thread does not answer.
	const evalJS = async (expr, timeoutMs = 10000) => {
		const r = await Promise.race([
			send("Runtime.evaluate", {expression: expr, returnByValue: true, awaitPromise: true}, sessionId),
			sleep(timeoutMs).then(() => ({timeout: true})),
		]);
		if (r.timeout) throw new Error(`page did not answer within ${timeoutMs} ms (main thread blocked?): ${expr}`);
		if (r.exceptionDetails) throw new Error(`eval failed: ${JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text)}`);
		return r.result.value;
	};
	const stats = () => evalJS("RackWebAudio.stats()");
	const frame = () => evalJS("Module._rack_wp3_test_engine_frame()");

	const t0 = Date.now();
	while (!booted && Date.now() - t0 < args.timeout * 1000) await sleep(200);
	check("boot", booted, `Running window after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
	await sleep(2000);

	let s = await stats();
	record(`[wp3] stats after boot: ${JSON.stringify(s)}`, true);

	if (args.gesture) {
		check("context waits for gesture", s.state === "suspended", `state ${s.state}, thread ${s.thread}`);
		const f0 = await frame();
		await sleep(1000);
		const f1 = await frame();
		check("engine runs before gesture (clock-paced)", f1 > f0, `engine advanced ${f1 - f0} frames in ~1 s at ${s.sampleRate} Hz`);
		await send("Input.dispatchMouseEvent", {type: "mousePressed", x: 640, y: 700, button: "left", clickCount: 1}, sessionId);
		await send("Input.dispatchMouseEvent", {type: "mouseReleased", x: 640, y: 700, button: "left", clickCount: 1}, sessionId);
		await sleep(1500);
		s = await stats();
		check("context runs after first gesture", s.state === "running" && s.thread === "streaming", `state ${s.state}, thread ${s.thread}`);
	}

	// (1) Known signal through the engine and the Audio-2 module
	check("Audio-2 is engine master (device thread steps the engine)", (await evalJS("Module._rack_wp3_test_audio_is_master()")) === 1, "");
	check("test sine added", (await evalJS("Module._rack_wp3_test_sine(440)")) === 1, "440 Hz, 5 V -> Audio-2 input 1");

	const measureSeconds = args.quick ? 4 : 10;
	async function runAt(blockSize, label) {
		const bs = await evalJS(`Module._rack_wp3_test_set_block_size(${blockSize})`);
		await sleep(2000); // startup / settle
		const a = await stats();
		const f0 = await frame();
		const tStart = Date.now();
		const fills = [];
		while (Date.now() - tStart < measureSeconds * 1000) {
			await sleep(250);
			const x = await stats();
			fills.push(x.fill);
		}
		const b = await stats();
		const f1 = await frame();
		const secs = (Date.now() - tStart) / 1000;
		const an = await evalJS("RackWebAudio.analyse(32768)");
		const avgFill = fills.reduce((p, c) => p + c, 0) / fills.length;
		const r = {
			blockSize: bs,
			underruns: b.underruns - a.underruns,
			seconds: +secs.toFixed(2),
			engineRate: Math.round((f1 - f0) / secs),
			safety: b.safety,
			adapts: b.adapts - a.adapts,
			sampledFillAvg: Math.round(avgFill),
			workletFill: b.workletFill,
			peakHz: +an.peakHz.toFixed(2),
			peakDb: +an.peakDb.toFixed(1),
			rms: +an.rms.toFixed(4),
			peak: +an.peak.toFixed(4),
			latencyMs: +(((b.workletFill ? b.workletFill.avg : avgFill) / b.sampleRate + b.baseLatency + b.outputLatency) * 1000).toFixed(1),
			baseLatency: b.baseLatency,
			outputLatency: b.outputLatency,
		};
		record(`[wp3] ${label}: ${JSON.stringify(r)}`, true);
		return r;
	}

	const r512 = await runAt(512, "block 512");
	check("440 Hz measured at output", Math.abs(r512.peakHz - 440) < 2, `peak ${r512.peakHz} Hz (bin ${(s.sampleRate / 32768).toFixed(2)} Hz), ${r512.peakDb} dB, rms ${r512.rms} (expected 0.354), peak ${r512.peak} (expected 0.5)`);
	check("level as expected", Math.abs(r512.rms - 0.3536) < 0.03 && Math.abs(r512.peak - 0.5) < 0.05, `rms ${r512.rms}, peak ${r512.peak}`);
	check(`zero underruns over ${r512.seconds} s at block 512`, r512.underruns === 0, `${r512.underruns} underruns, safety ${r512.safety}, engine ${r512.engineRate} frames/s`);
	check("engine runs at the device rate", Math.abs(r512.engineRate - s.sampleRate) < s.sampleRate * 0.02, `${r512.engineRate} vs ${s.sampleRate}`);

	const r128 = await runAt(128, "block 128");
	record(`[wp3] underruns at block 128: ${r128.underruns} over ${r128.seconds} s (safety margin ${r128.safety}, adapted ${r128.adapts} times)`, true);

	// (3) Block size changes and thread counts at runtime
	let ok = true;
	let detail = [];
	for (const bs of [256, 4096, 128, 1024, 2048, 512, 128, 4096, 512]) {
		const got = await evalJS(`Module._rack_wp3_test_set_block_size(${bs})`);
		const f0 = await frame();
		await sleep(700);
		const f1 = await frame();
		const st = await stats();
		detail.push(`${bs}:${got}/${f1 - f0}f/${st.thread}`);
		if (got !== bs || f1 <= f0 || st.thread !== "streaming") ok = false;
	}
	check("block size changes at runtime", ok, detail.join(" "));

	ok = true;
	detail = [];
	for (const n of [1, 2, 4, 2, 1, 4, 8, 16, 1]) {
		await evalJS(`Module._rack_wp3_test_set_threads(${n})`);
		// Contend for the Engine write lock on the main thread while the stepping thread relaunches its workers
		await evalJS("Module._rack_wp3_test_engine_write_lock(500)");
		const a = await stats();
		const f0 = await frame();
		await sleep(2000);
		const f1 = await frame();
		const b = await stats();
		const an = await evalJS("RackWebAudio.analyse(32768)");
		detail.push(`${n} threads: ${Math.round((f1 - f0) / 2)} frames/s, ${b.underruns - a.underruns} underruns, ${an.peakHz.toFixed(1)} Hz`);
		if (f1 <= f0 || b.thread !== "streaming") ok = false;
	}
	check("engine thread counts 1/2/4 (and 8/16, clamped) at runtime: no deadlock, engine and stream keep running", ok, detail.join("; "));

	const r512b = await runAt(512, "block 512 again after the thread tests");
	check(`zero underruns at block 512 after thread changes`, r512b.underruns === 0, `${r512b.underruns} underruns`);

	// Initialize the Audio-2 module while audio runs (device close/reopen under the Engine write lock)
	ok = true;
	detail = [];
	for (let i = 0; i < 10; i++) {
		await evalJS("Module._rack_wp3_test_reset_audio(1)");
		await sleep(200);
	}
	{
		await sleep(1000);
		const st = await stats();
		const f0 = await frame();
		await sleep(500);
		const f1 = await frame();
		detail.push(`${st.thread}, ${f1 - f0} frames/0.5 s`);
		if (st.thread !== "streaming" || f1 <= f0) ok = false;
	}
	check("Audio-2 Initialize x10 while streaming (Engine write lock + device close/reopen)", ok, detail.join("; "));

	// Reload the template patch while audio runs: the Audio-2 module is destroyed and recreated under the Engine
	// lock, which closes and reopens the device and joins its thread on the main thread.
	ok = true;
	detail = [];
	for (let i = 0; i < 3; i++) {
		await evalJS("Module._rack_wp3_test_reload_template()");
		// WP6: under heavy machine load the Audio module took longer than a fixed 1.5 s to become the master again, so
		// wait for it (up to 20 s) and report how long it took.
		const tr = Date.now();
		let master = 0;
		do {
			await sleep(500);
			master = await evalJS("Module._rack_wp3_test_audio_is_master()");
		} while (master !== 1 && Date.now() - tr < 20000);
		const waited = Date.now() - tr;
		const st = await stats();
		const f0 = await frame();
		await sleep(500);
		const f1 = await frame();
		detail.push(`reload ${i + 1}: ${st.thread}, master ${master} after ${(waited / 1000).toFixed(1)} s, ${f1 - f0} frames/0.5 s`);
		if (st.thread !== "streaming" || master !== 1 || f1 <= f0) ok = false;
	}
	check("template reload while streaming (device close/reopen)", ok, detail.join("; "));
	await evalJS("Module._rack_wp3_test_sine(440)");
	await sleep(1000);
	const an2 = await evalJS("RackWebAudio.analyse(32768)");
	check("sine after reload", Math.abs(an2.peakHz - 440) < 2, `${an2.peakHz.toFixed(2)} Hz, rms ${an2.rms.toFixed(4)}`);

	// (4) Web MIDI
	const nIn = await evalJS("Module._rack_wp3_test_midi_num_devices(0)");
	const nOut = await evalJS("Module._rack_wp3_test_midi_num_devices(1)");
	await sleep(1500);
	const midiStats = await evalJS("RackWebMIDI.stats()");
	record(`[wp3] Web MIDI stats: ${JSON.stringify(midiStats)}`, true);
	check("Web MIDI driver registered and enumerates without throwing", nIn >= 0 && nOut >= 0, `${nIn} inputs, ${nOut} outputs, access ${midiStats.status}`);
	const vid = await evalJS("RackWebMIDI.addVirtualInput('WP3 virtual input')");
	const sub = await evalJS(`Module._rack_wp3_test_midi_subscribe(${vid})`);
	check("test midi::Input subscribed to a virtual Web MIDI input", sub === 1, `device id ${vid}`);
	await evalJS(`RackWebMIDI.simulateInput(${vid}, [0x90, 60, 100])`);
	await evalJS(`RackWebMIDI.simulateInput(${vid}, [0x80, 60, 0])`);
	const cnt = await evalJS("Module._rack_wp3_test_midi_count()");
	const last = await evalJS("Module._rack_wp3_test_midi_last_bytes()");
	const delta = await evalJS("Module._rack_wp3_test_midi_last_frame_delta()");
	check("simulated input messages reach the midi::Input", cnt === 2 && last === 0x803c00, `count ${cnt}, last bytes 0x${last.toString(16)}, frame - engine frame = ${delta}`);

	// MIDI output from the engine thread through the main-thread flush to MIDIOutput.send() (virtual output)
	const oid = await evalJS("RackWebMIDI.addVirtualOutput('WP3 virtual output')");
	const osub = await evalJS(`Module._rack_wp3_test_midi_output(${oid}, 5)`);
	await sleep(300);
	await evalJS(`Module._rack_wp3_test_midi_output(${oid}, 5)`);
	await sleep(300);
	await evalJS(`Module._rack_wp3_test_midi_output(${oid}, 5)`);
	await sleep(500);
	const sent = await evalJS("RackWebMIDI.virtualSent");
	const bs = (await stats()).blockSize;
	const delays = sent.map((m) => +m.delayMs.toFixed(2));
	record(`[wp3] MIDI output delays computed in C (s): ${JSON.stringify(await evalJS("RackWebMIDI.virtualDelays"))}`, true);
	const frameMs = await evalJS("new Promise((res) => { let n = 0; const t0 = performance.now(); const f = () => { if (++n < 30) requestAnimationFrame(f); else res((performance.now() - t0) / 30); }; requestAnimationFrame(f); })");
	check("MIDI output sent from the engine thread reaches MIDIOutput.send()", osub === 1 && sent.length === 15 && sent[0].bytes[0] === 0x90,
		`${sent.length} messages, first ${JSON.stringify(sent[0] && sent[0].bytes)}, timestamps ${delays.join("/")} ms ahead of send() (0 = sent immediately because it reached the main thread after the audio-aligned time); main thread frame time ${frameMs.toFixed(1)} ms`);

	const end = await stats();
	record(`[wp3] final stats: ${JSON.stringify(end)}`, true);
	ws.close();
}
catch (e) {
	check("no error", false, e.stack);
	if (chromeStderr) record(chromeStderr.slice(-2000), true);
}
finally {
	check("no uncaught exceptions", exceptions === 0, `${exceptions}`);
	chrome.kill();
	server.kill();
	if (args.log) fs.writeFileSync(args.log, lines.join("\n") + "\n");
	await sleep(300);
	fs.rmSync(profile, {recursive: true, force: true});
}
const failed = results.filter((r) => !r.ok);
record(`[wp3] ${results.length - failed.length}/${results.length} checks passed`, true);
process.exit(failed.length ? 1 : 0);
