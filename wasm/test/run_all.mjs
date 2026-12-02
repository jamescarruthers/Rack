#!/usr/bin/env node
// Runs every browser test suite one after the other and prints a summary. Used by `make -C wasm test`.
//
//   node wasm/test/run_all.mjs [--test-dist wasm/build-test/dist] [--dist wasm/dist] [--out DIR] [--only a,b]
//
// --test-dist is a build with WASM_TEST=1 (test hooks), --dist the default build (e2e and hosting run against what
// users get). Each suite's full output goes to <out>/<suite>.log. Exit code 0 only if every suite passed.

import {spawn} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs, tmpRoot} from "./lib/harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2), {
	"test-dist": path.join(here, "..", "build-test", "dist"),
	dist: path.join(here, "..", "dist"),
	out: "",
	only: "",
});
const out = args.out || fs.mkdtempSync(path.join(tmpRoot, "rack-tests-"));
fs.mkdirSync(out, {recursive: true});
const td = path.resolve(args["test-dist"]);
const dd = path.resolve(args.dist);

// name, script, arguments, regex for the line that summarises the result
const suites = [
	["smoke", "smoke.mjs", ["--dist", td, "--screenshot", path.join(out, "smoke.png")], /uncaught exceptions: \d+/],
	["wp2_input", "wp2_input.mjs", ["--dist", td, "--out", path.join(out, "wp2")], /failures: \d+, uncaught exceptions: \d+/],
	["wp2_input_mac", "wp2_input.mjs", ["--dist", td, "--out", path.join(out, "wp2_mac"), "--platform", "mac"], /failures: \d+, uncaught exceptions: \d+/],
	["wp3_audio", "wp3_audio.mjs", ["--dist", td], /\d+\/\d+ checks passed/],
	["wp4_files", "wp4_files.mjs", ["--dist", td, "--out", path.join(out, "wp4")], /\d+\/\d+ checks passed/],
	["wp5_models", "wp5_models.mjs", ["--dist", td, "--models"], /models tested: \d+, failed: \d+/],
	["e2e", "e2e.mjs", ["--dist", dd, "--out", path.join(out, "e2e")], /\d+\/\d+ checks passed/],
	["hosting", "hosting.mjs", ["--dist", dd, "--out", path.join(out, "hosting")], /\d+\/\d+ checks passed/],
	["firefox", "firefox.mjs", ["--dist", dd, "--out", path.join(out, "firefox")], /\d+\/\d+ checks passed|SKIP.*/],
];

const only = args.only ? args.only.split(",") : null;
const results = [];
for (const [name, script, scriptArgs, summaryRe] of suites) {
	if (only && !only.includes(name)) continue;
	if (!fs.existsSync(path.join(here, script))) continue;
	const logFile = path.join(out, `${name}.log`);
	process.stdout.write(`[tests] ${name} ... `);
	const t0 = Date.now();
	const {code, text} = await new Promise((resolve) => {
		// detached: the suite gets its own process group, so a timeout also kills the browser it started
		const child = spawn(process.execPath, [path.join(here, script), ...scriptArgs], {env: {...process.env, SMOKE_TMPDIR: process.env.SMOKE_TMPDIR || out}, stdio: ["ignore", "pipe", "pipe"], detached: true});
		let text = "";
		child.stdout.on("data", (d) => (text += d));
		child.stderr.on("data", (d) => (text += d));
		// A suite that hangs is a failure, not a hung `make test`
		const timer = setTimeout(() => {
			text += "\n[tests] FAIL: suite killed after 15 minutes\n";
			try {
				process.kill(-child.pid, "SIGKILL");
			}
			catch (e) {
				child.kill("SIGKILL");
			}
		}, 15 * 60 * 1000);
		child.on("exit", (code) => {
			clearTimeout(timer);
			resolve({code, text});
		});
	});
	fs.writeFileSync(logFile, text);
	const lines = text.split("\n");
	const summary = [...lines].reverse().find((l) => summaryRe.test(l)) || "(no summary line)";
	const failures = lines.filter((l) => /\bFAIL\b/.test(l)).map((l) => l.trim().slice(0, 200));
	const r = {name, ok: code === 0, seconds: Math.round((Date.now() - t0) / 1000), summary: summary.trim().slice(0, 160), failures, logFile};
	results.push(r);
	process.stdout.write(`${r.ok ? "PASS" : "FAIL"} (${r.seconds} s)\n`);
}

console.log("\n==== wasm test summary ====");
for (const r of results) {
	console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name.padEnd(14)} ${String(r.seconds).padStart(4)} s  ${r.summary}`);
	for (const f of r.failures.slice(0, 8)) console.log(`        ${f}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} suites passed. Logs and screenshots in ${out}`);
process.exit(failed.length ? 1 : 0);
