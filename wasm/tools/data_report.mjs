#!/usr/bin/env node
// Lists what Rack.data contains, by size, from the file packager's metadata in Rack.js.
//
//   node wasm/tools/data_report.mjs <build>/Rack.js [--depth 3] [--files 20] [--json]
//   make -C wasm data-report [BUILD=...] [CONFIG=...]
//
// Prints the total (raw and gzip -9 of the Rack.data next to Rack.js), the size per directory down to --depth
// levels below /rack, and the --files largest files. --json prints {total, gzip, files: [{path, size}]} instead.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const argv = process.argv.slice(2);
const opts = {depth: 3, files: 20, json: false};
let jsFile = null;
for (let i = 0; i < argv.length; i++) {
	if (argv[i] === "--depth") opts.depth = +argv[++i];
	else if (argv[i] === "--files") opts.files = +argv[++i];
	else if (argv[i] === "--json") opts.json = true;
	else jsFile = argv[i];
}
if (!jsFile) {
	console.error("usage: data_report.mjs <build>/Rack.js [--depth N] [--files N] [--json]");
	process.exit(2);
}

const js = fs.readFileSync(jsFile, "utf8");
const re = /\{"?filename"?:\s*"([^"]*)",\s*"?start"?:\s*(\d+),\s*"?end"?:\s*(\d+)/g;
const files = [];
for (const m of js.matchAll(re)) files.push({path: m[1], size: +m[3] - +m[2]});
if (!files.length) {
	console.error(`no file packager metadata found in ${jsFile}`);
	process.exit(1);
}
const total = files.reduce((a, f) => a + f.size, 0);
const dataFile = path.join(path.dirname(jsFile), "Rack.data");
const gzip = fs.existsSync(dataFile) ? zlib.gzipSync(fs.readFileSync(dataFile), {level: 9}).length : null;

if (opts.json) {
	console.log(JSON.stringify({total, gzip, files}));
	process.exit(0);
}

const fmt = (n) => n.toLocaleString("en-US").padStart(12);
console.log(`Rack.data: ${files.length} files, ${total.toLocaleString("en-US")} bytes${gzip !== null ? `, gzip -9 ${gzip.toLocaleString("en-US")} bytes` : ""}`);
console.log("\nBy directory:");
const dirs = new Map();
for (const f of files) {
	const parts = f.path.split("/").filter(Boolean);
	for (let d = 1; d <= Math.min(opts.depth, parts.length - 2); d++) {
		const key = "/" + parts.slice(0, d + 1).join("/") + "/";
		dirs.set(key, (dirs.get(key) || 0) + f.size);
	}
}
for (const [dir, size] of [...dirs].sort((a, b) => a[0].localeCompare(b[0]))) console.log(`${fmt(size)}  ${dir}`);
console.log(`\nLargest ${opts.files} files:`);
for (const f of [...files].sort((a, b) => b.size - a.size).slice(0, opts.files)) console.log(`${fmt(f.size)}  ${f.path}`);
