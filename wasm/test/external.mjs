#!/usr/bin/env node
// External-repository test: builds the example site configuration (wasm/example: site.mk, its own plugin, template
// patch and build-time patch) from a copy outside the Rack repository, the way a website repository uses this build,
// and checks the result in headless Chrome.
//
//   node wasm/test/external.mjs [--build DIR] [--site DIR] [--out DIR] [--jobs 4] [--no-build] [--quick]
//
// 1. Copies wasm/example to --site (default <tmp>/rack-external-site), outside the repository.
// 2. Builds it: make -C wasm CONFIG=<site>/site.mk BUILD=<build> DIST=<build>/dist WASM_TEST=1 (default build
//    directory wasm/build-external), then checks make's own change detection (skipped with --quick): an unchanged
//    second run does nothing; a run with ASSET_EXCLUDE and SHELL_HTML changed on the command line relinks, gives a
//    smaller Rack.data and a new index.html; the run after it, with the configuration back, relinks again.
// 3. Serves the result with COOP/COEP and checks in Chrome: the page runs; the example module is in the patch, with
//    the site's build-time patch applied; HIDDEN_PLUGINS reached the binary; the page title, the page and every
//    visible string in Rack's UI (menu bar, Help menu, module context menu and its Info submenu, module browser)
//    contain no "VCV" except in "for VCV Rack"; Help > Source code exists; the files the configuration leaves out
//    (VCV panel graphics, logo, unused fonts and component graphics) are absent from the virtual file system and the
//    site's template patch is in it. Then the same page embedded in an iframe of a cross-origin isolated parent.
//
// Strings drawn by files that this build cannot change (listed in KNOWN_UNOWNED with the file that draws them) are
// reported as KNOWN instead of failing; every other "VCV" fails.

import {spawn} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {launch, startServer, sleep, parseArgs, tmpRoot, wasmDir, DEFAULT_CHROME, Checks} from "./lib/harness.mjs";

const rackDir = path.resolve(wasmDir, "..");
const args = parseArgs(process.argv.slice(2), {
	build: path.join(wasmDir, "build-external"),
	site: path.join(tmpRoot, "rack-external-site"),
	out: "",
	jobs: "4",
	"no-build": false,
	quick: false,
	chrome: DEFAULT_CHROME,
	headed: false,
	timeout: "180",
});
const outDir = args.out || fs.mkdtempSync(path.join(tmpRoot, "rack-external-"));
fs.mkdirSync(outDir, {recursive: true});
const buildDir = path.resolve(args.build);
const distDir = path.join(buildDir, "dist");
const siteDir = path.resolve(args.site);
const log = (line, kind) => {
	if (kind === "console" && !/Running window|Web build|error|warn/i.test(line)) return;
	process.stdout.write(line + "\n");
};
const T = new Checks("external", log);
const check = T.check.bind(T);

// What the example configuration sets (wasm/example/site.mk)
const APP_NAME = "Example Synth Demo";
const SOURCE_URL = "https://example.org/source";
const haveFundamental = fs.existsSync(path.join(rackDir, "plugins", "Fundamental", "plugin.json"));
const HIDDEN = "Core,Fundamental";

// "VCV" drawn by code outside the files this work owns; each needs an `#if defined ARCH_WASM` change there
const KNOWN_UNOWNED = [
];
const vcvIn = (s) => /VCV/.test(s.replace(/for VCV Rack/g, ""));

/** Checks a list of {text} for "VCV". Returns the offending texts. */
function checkNoVcv(name, texts) {
	const bad = [];
	for (const t of texts) {
		if (!vcvIn(t.text)) continue;
		const known = KNOWN_UNOWNED.find((k) => k.re.test(t.text));
		if (known) log(`[external] KNOWN "${t.text}" (${t.type || "text"}) in ${name}: drawn by ${known.file}`, "result");
		else bad.push(t.text);
	}
	check(`${name}: no "VCV" except "for VCV Rack"`, bad.length === 0, bad.length ? JSON.stringify(bad) : `${texts.length} strings`);
	return bad;
}

function make(extra = [], label = "make") {
	const makeArgs = ["-C", wasmDir, `-j${args.jobs}`, `CONFIG=${path.join(siteDir, "site.mk")}`, `BUILD=${buildDir}`, `DIST=${distDir}`, "WASM_TEST=1", ...extra];
	const logFile = path.join(outDir, `${label}.log`);
	log(`[external] ${label}: make ${makeArgs.join(" ")}`, "step");
	return new Promise((resolve) => {
		// Not inheriting MAKEFLAGS: under `make test`, the outer command line's variables would leak into this build
		const env = {...process.env};
		for (const k of ["MAKEFLAGS", "MFLAGS", "MAKELEVEL", "MAKEOVERRIDES"]) delete env[k];
		const child = spawn("make", makeArgs, {stdio: ["ignore", "pipe", "pipe"], env});
		let text = "";
		child.stdout.on("data", (d) => (text += d));
		child.stderr.on("data", (d) => (text += d));
		child.on("exit", (code) => {
			fs.writeFileSync(logFile, text);
			if (code !== 0) log(text.split("\n").slice(-30).join("\n"), "result");
			resolve({code, text, linked: /em\+\+ -o \S*Rack\.js/.test(text)});
		});
	});
}

const mtime = (f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : 0);
const size = (f) => (fs.existsSync(f) ? fs.statSync(f).size : 0);

/** Calls the test hook (wasm/src/external_test.cpp) and returns its result. */
const ui = (page) => page.evaluate("(Module._rack_wasm_test_ui(), globalThis.rackTestResult)");
const findText = (r, re) => r.texts.find((t) => re.test(t.text));
const center = (b) => [b.x + b.w / 2, b.y + b.h / 2];

let exitCode = 1;
try {
	// 1. Site outside the repository
	const rel = path.relative(rackDir, siteDir);
	check("site directory is outside the Rack repository", rel.startsWith("..") || path.isAbsolute(rel), siteDir);
	if (!args["no-build"]) {
		fs.rmSync(siteDir, {recursive: true, force: true});
		fs.mkdirSync(path.dirname(siteDir), {recursive: true});
		fs.cpSync(path.join(wasmDir, "example"), siteDir, {recursive: true});

		// 2. Build and change detection
		const t0 = Date.now();
		const b1 = await make([], "make1_build");
		check("build from the external configuration succeeds", b1.code === 0, `${Math.round((Date.now() - t0) / 1000)} s, log ${path.join(outDir, "make1_build.log")}`);
		if (b1.code !== 0) throw new Error("build failed");
		check("the example plugin is compiled from the site directory", b1.text.includes(path.join(siteDir, "plugins", "WebExample", "src", "plugin.cpp")) || fs.existsSync(path.join(buildDir, "plugins", "WebExample", "src", "plugin.cpp.o")));
		if (!args.quick) {
			const js = path.join(buildDir, "Rack.js");
			const m1 = mtime(js), data1 = size(path.join(distDir, "Rack.data"));
			// A source edited meanwhile (e.g. by someone working in the checkout) is recompiled and relinked, which
			// is correct; then the next run must be the one that does nothing.
			let b2, m2 = m1;
			for (let i = 1; i <= 3; i++) {
				b2 = await make([], `make2_unchanged_${i}`);
				if (!/ -c -o /.test(b2.text)) break;
				log(`[external] run ${i} recompiled changed sources: ${(b2.text.match(/ -c -o \S+/g) || []).join(" ")}`, "step");
				m2 = mtime(js);
			}
			check("unchanged configuration: make links nothing", b2.code === 0 && !b2.linked && mtime(js) === m2, b2.text.split("\n").slice(-3).join(" | ").slice(0, 200));

			const miniShell = path.join(siteDir, "mini-shell.html");
			fs.writeFileSync(miniShell, "<!DOCTYPE html><title>@APP_NAME@</title><p>mini shell</p>\n");
			const b3 = await make(["ASSET_EXCLUDE=*/res/fonts/NotoEmoji-Medium.ttf", `SHELL_HTML=${miniShell}`], "make3_changed");
			const data3 = size(path.join(distDir, "Rack.data"));
			const html3 = fs.readFileSync(path.join(distDir, "index.html"), "utf8");
			// The command line replaces site.mk's ASSET_EXCLUDE (three small fonts come back, the 0.89 MB emoji font goes)
			check("changing ASSET_EXCLUDE on the command line relinks by itself and changes Rack.data", b3.code === 0 && b3.linked && data3 < data1 - 500000, `Rack.data ${data1} -> ${data3}`);
			check("changing SHELL_HTML rewrites index.html with the app name filled in", html3.includes(`<title>${APP_NAME}</title><p>mini shell</p>`), html3.slice(0, 120));

			const b4 = await make([], "make4_restored");
			const data4 = size(path.join(distDir, "Rack.data"));
			check("restoring the configuration relinks again", b4.code === 0 && b4.linked && data4 === data1, `Rack.data ${data4}`);
		}
	}
	for (const f of ["index.html", "Rack.js", "Rack.wasm", "Rack.data", "rack-worklet.js", "coi-serviceworker.js"])
		check(`DIST contains ${f}`, fs.existsSync(path.join(distDir, f)));
	const indexHtml = fs.readFileSync(path.join(distDir, "index.html"), "utf8");
	check("index.html: title is the app name", indexHtml.includes(`<title>${APP_NAME}</title>`));
	check("index.html: no \"VCV\" anywhere in the file", !vcvIn(indexHtml), (indexHtml.match(/.{0,40}VCV.{0,40}/) || [""])[0]);
	check("index.html: source code link", indexHtml.includes(`href="${SOURCE_URL}"`));

	// A web root with the build in rack/ and a parent page that embeds it (iframe test)
	const www = path.join(outDir, "www");
	fs.rmSync(www, {recursive: true, force: true});
	fs.mkdirSync(www, {recursive: true});
	fs.symlinkSync(distDir, path.join(www, "rack"));
	fs.writeFileSync(path.join(www, "index.html"), `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Parent page</title></head>
<body style="margin:0"><h1 style="font:16px sans-serif">Parent page</h1>
<iframe src="rack/" style="width:1000px;height:640px;border:0" allow="cross-origin-isolated; autoplay; midi; fullscreen"></iframe></body></html>\n`);
	const server = await startServer(www);

	// 3. Top-level page
	const page = await launch({chrome: args.chrome, headed: args.headed, autoplay: "allow", log});
	try {
		const mark = await page.navigate(server.url + "rack/");
		await page.waitConsole(/Running window/, mark, +args.timeout * 1000);
		check("page loads and runs (\"Running window\")", true);
		await page.waitUntil("the example module's widget", async () => {
			const r = await ui(page);
			return r.modules.some((m) => m.plugin === "WebExample" && m.widget);
		}, 30000).catch(() => {});
		await sleep(2000);
		await page.screenshot(path.join(outDir, "1_boot.png"));

		const title = await page.evaluate("document.title");
		check("page title is the app name", title === APP_NAME, JSON.stringify(title));
		const dom = await page.evaluate("document.body.innerText + ' ' + document.title");
		check("page text: no \"VCV\"", !vcvIn(dom), JSON.stringify(dom.slice(0, 200)));

		let r = await ui(page);
		check("build configuration compiled in: app name, unbranded, source URL", r.appName === APP_NAME && r.branded === false && r.sourceUrl === SOURCE_URL, JSON.stringify({appName: r.appName, branded: r.branded, sourceUrl: r.sourceUrl}));
		check("HIDDEN_PLUGINS reaches the compiler as a string literal", r.hidden === HIDDEN, JSON.stringify(r.hidden));
		const sine = r.modules.find((m) => m.plugin === "WebExample" && m.model === "Sine");
		check("the example module from the site template is in the patch", !!sine, JSON.stringify(r.modules.map((m) => `${m.plugin}:${m.model}`)));
		check("the site's build-time patch (WebExample_PATCHES_DIR) was applied", sine && sine.data && sine.data.buildNote === "patched for the web", JSON.stringify(sine && sine.data));
		check("the example module has a widget (drawn in code)", sine && sine.widget && sine.widget.w > 50, JSON.stringify(sine && sine.widget));
		checkNoVcv("UI after start", r.texts);
		const info = r.texts.find((t) => t.type === "Label" && t.text.includes(APP_NAME));
		check("menu bar shows the app name", !!info, JSON.stringify(r.texts.filter((t) => t.type === "Label").map((t) => t.text)));

		// Virtual file system
		const exists = async (p) => page.evaluate(`FS.analyzePath(${JSON.stringify(p)}).exists`);
		const absent = ["/rack/res/Core", "/rack/res/icon.png", "/rack/res/fonts/DSEG7ClassicMini-Regular.ttf", "/rack/res/fonts/NotoSansSC-Medium.otf", "/rack/res/fonts/NotoSansJP-Medium.otf", "/rack/res/ComponentLibrary/RoundBlackKnob.svg", "/rack/res/ComponentLibrary/VCVBezel.svg", "/rack/res/fonts/Nunito-Bold.ttf", "/rack/res/fonts/DSEG7ClassicMini-BoldItalic.ttf", "/rack/res/fonts/ShareTechMono-Regular.ttf"];
		const present = ["/rack/Core.json", "/rack/template.vcv", "/rack/plugins/WebExample/plugin.json", "/rack/res/ComponentLibrary/Rail.svg", "/rack/res/ComponentLibrary/Plug.svg", "/rack/res/ComponentLibrary/PlugPort.svg", "/rack/res/fonts/DejaVuSans.ttf", "/rack/res/fonts/NotoEmoji-Medium.ttf", "/rack/translations/en.json"];
		if (haveFundamental) {
			absent.push("/rack/plugins/Fundamental/res", "/rack/plugins/Fundamental/presets");
			present.push("/rack/plugins/Fundamental/plugin.json");
		}
		const wrongAbsent = [], wrongPresent = [];
		for (const p of absent) if (await exists(p)) wrongAbsent.push(p);
		for (const p of present) if (!(await exists(p))) wrongPresent.push(p);
		check("excluded files are absent from the virtual file system", wrongAbsent.length === 0, wrongAbsent.length ? `present: ${wrongAbsent.join(", ")}` : absent.join(", "));
		check("files that are still needed are present", wrongPresent.length === 0, wrongPresent.length ? `missing: ${wrongPresent.join(", ")}` : `${present.length} files`);
		const tmpl = await page.evaluate("FS.readFile('/rack/template.vcv', {encoding: 'utf8'})");
		check("/rack/template.vcv is the site's TEMPLATE_PATCH", tmpl === fs.readFileSync(path.join(siteDir, "template.vcv"), "utf8"));

		// Help menu
		const help = findText(r, /^Help$/);
		check("menu bar has Help", !!help);
		if (help) {
			await page.click(...center(help));
			await page.frames(6);
			r = await ui(page);
			await page.screenshot(path.join(outDir, "2_help_menu.png"));
			const items = r.texts.filter((t) => t.type === "MenuItem");
			check("Help > Source code", items.some((t) => t.text === "Source code"), JSON.stringify(items.map((t) => t.text)));
			const unexpected = items.filter((t) => !/Language$|^Source code$/.test(t.text));
			check("Help menu has no VCV links or tips (only Language and Source code)", unexpected.length === 0, JSON.stringify(unexpected.map((t) => t.text)));
			checkNoVcv("Help menu", r.texts);
			// Close the menu by clicking the empty right part of the menu bar
			await page.click(1200, 10);
		}

		// Module context menu and its Info submenu
		if (sine && sine.widget) {
			const [x, y] = [sine.widget.x + sine.widget.w / 2, sine.widget.y + 40];
			await page.click(x, y, {button: "right"});
			await page.frames(6);
			r = await ui(page);
			const infoItem = r.texts.find((t) => t.type === "MenuItem" && t.text === "Info");
			check("module context menu opens", r.texts.some((t) => t.type === "MenuLabel" || t.text === "Info"), JSON.stringify(r.texts.filter((t) => t.type.startsWith("Menu")).map((t) => t.text).slice(0, 12)));
			if (infoItem) {
				await page.mouseMove(...center(infoItem));
				await page.frames(8);
				r = await ui(page);
			}
			await page.screenshot(path.join(outDir, "3_module_menu.png"));
			checkNoVcv("module context menu with Info submenu", r.texts);
			await page.key("Escape");
			await page.click(1200, 10);
		}

		// Module browser
		await page.click(900, 500, {button: "right"});
		await page.frames(20);
		await sleep(1500);
		r = await ui(page);
		await page.screenshot(path.join(outDir, "4_browser.png"));
		check("module browser opens", r.texts.some((t) => t.type === "TextField.placeholder" || t.type === "TextField"), JSON.stringify(r.texts.slice(0, 8).map((t) => t.text)));
		checkNoVcv("module browser", r.texts);
		await page.key("Escape");

		check("no uncaught exceptions", page.exceptions.length === 0, page.exceptions.slice(0, 3).join(" | "));
	}
	finally {
		await page.close();
	}

	// 4. Embedded in an iframe of a cross-origin isolated page
	const page2 = await launch({chrome: args.chrome, headed: args.headed, autoplay: "allow", log});
	try {
		const mark = await page2.navigate(server.url);
		await page2.waitConsole(/Running window/, mark, +args.timeout * 1000);
		await sleep(1500);
		const r = await page2.evaluate("(() => { const f = document.querySelector('iframe').contentWindow; return {parent: crossOriginIsolated, frame: f.crossOriginIsolated, title: f.document.title}; })()");
		await page2.screenshot(path.join(outDir, "5_iframe.png"));
		check("embedded in an iframe of an isolated parent page: runs cross-origin isolated", r.parent && r.frame && r.title === APP_NAME, JSON.stringify(r));
		check("iframe: no uncaught exceptions", page2.exceptions.length === 0, page2.exceptions.slice(0, 3).join(" | "));
	}
	finally {
		await page2.close();
	}
	server.kill();
	exitCode = T.failed.length ? 1 : 0;
}
catch (e) {
	check("no error", false, e.stack);
}
log(`${T.summary()}. Logs and screenshots in ${outDir}`, "result");
process.exit(exitCode);
