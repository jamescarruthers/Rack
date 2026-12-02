// WP2 acceptance sequence for wasm/test/wp2_input.mjs. Coordinates are CSS pixels for the default template patch in
// a 1100x700 viewport (any device scale factor), with the Fundamental plugin present.
// Run with --platform other (Ctrl) and --platform mac (Cmd).

export default async function (t) {
	const mac = t.args.platform === "mac";
	const p = mac ? "mac_" : "";
	const js = (e) => t.evaluate(e);
	const clipboard = () => js("navigator.clipboard.readText()");

	// Record whether the page suppressed the browser's default action of each keydown (bubble phase on window runs
	// after emscripten-glfw's listener on document).
	await js(`window.wp2Keys = []; window.addEventListener("keydown", (e) => wp2Keys.push({key: e.key, ctrl: e.ctrlKey, meta: e.metaKey, prevented: e.defaultPrevented}))`);

	// 1. Canvas fills the viewport at the device scale factor
	{
		const m = await js(`({w: Module.canvas.width, h: Module.canvas.height, cw: Module.canvas.getBoundingClientRect().width, ch: Module.canvas.getBoundingClientRect().height, iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio, title: document.title})`);
		t.log(`canvas ${JSON.stringify(m)}`);
		t.check("canvas CSS size = viewport", m.cw === m.iw && m.ch === m.ih);
		t.check("canvas backing store = viewport x devicePixelRatio", m.w === Math.floor(m.iw * m.dpr) && m.h === Math.floor(m.ih * m.dpr));
		t.check("document.title set by Rack", /^VCV Rack Free/.test(m.title), m.title);
		await t.shot(p + "01_boot");
	}

	// Close the welcome tips
	await t.click(765, 431);

	// 2. Module browser: right-click empty rack space, search, click a module to add it
	await t.click(40, 250, {button: "right"});
	await t.sleep(300);
	await t.type("noise");
	await t.shot(p + "02_browser");
	await t.click(61, 207);
	await t.sleep(300);
	await t.shot(p + "03_module_added");

	// 3. Knob drag (Audio LEVEL), with pointer lock while dragging
	{
		const kx = 966.5, ky = 295;
		await t.mouseDown(kx, ky);
		await t.frames(3);
		for (let i = 1; i <= 10; i++) {
			await t.send("Input.dispatchMouseEvent", {type: "mouseMoved", x: kx, y: ky - 6 * i, buttons: 1, button: "left"});
			await t.frames(1);
		}
		const locked = await js(`document.pointerLockElement === Module.canvas`);
		t.check("pointer locked while dragging a knob", locked);
		await t.shot(p + "04_knob_dragging");
		await t.mouseUp(kx, ky - 60);
		await t.frames(5);
		t.check("pointer unlocked after drag", !(await js(`!!document.pointerLockElement`)));
		await t.mouseMove(1050, 600);
		await t.shot(p + "05_knob_after");
	}

	// 4. Cable: MIDI-CV VEL output -> Audio RIGHT input
	await t.drag(425, 256, 982, 353);
	await t.mouseMove(1050, 600);
	await t.shot(p + "06_cable");

	// 5. Text in the Notes module
	await t.click(200, 395);
	await t.key("Enter");
	await t.type("Hello WP2!");
	await t.shot(p + "07_notes_typed");

	// 6. Clipboard in text fields: Ctrl/Cmd+A, Ctrl/Cmd+C, then paste text placed on the system clipboard
	{
		await t.key("a", {with: ["ctrl"]});
		await t.key("c", {with: ["ctrl"]});
		const copied = await clipboard();
		t.check("Ctrl/Cmd+C in Notes writes the system clipboard", copied.startsWith("Tutorial patch instructions") && copied.endsWith("new modules.\nHello WP2!"), JSON.stringify(copied.slice(-40)));
		await js(`navigator.clipboard.writeText(" Pasted from the browser")`);
		// Move the cursor to the end of the text without selecting
		await t.click(200, 395);
		await t.key("v", {with: ["ctrl"], commands: ["paste"]});
		await t.shot(p + "08_notes_pasted");
		await t.key("a", {with: ["ctrl"]});
		await t.key("c", {with: ["ctrl"]});
		const after = await clipboard();
		t.check("Ctrl/Cmd+V pastes the system clipboard into Notes", after.endsWith("Hello WP2! Pasted from the browser"), JSON.stringify(after.slice(-45)));
		t.check("shortcut letters were not typed into the text", !/[acv]$/.test(after) && after.length === copied.length + " Pasted from the browser".length);
		await t.click(200, 395);
	}

	// 7. Module copy/paste through the system clipboard: hover NOIS, Ctrl/Cmd+C, hover empty rack, Ctrl/Cmd+V
	{
		// Deselect the Notes text field (it would take Ctrl/Cmd+C) by clicking empty rack space
		await t.click(40, 600);
		await t.mouseMove(36, 100);
		await t.frames(3);
		await t.key("c", {with: ["ctrl"]});
		const json = await clipboard();
		t.check("Ctrl/Cmd+C on a module puts its JSON on the system clipboard", json.startsWith("{") && /"model": "Noise"/.test(json), JSON.stringify(json.slice(0, 60)));
		await t.mouseMove(60, 520);
		await t.frames(3);
		await t.key("v", {with: ["ctrl"], commands: ["paste"]});
		await t.mouseMove(1050, 600);
		await t.shot(p + "09_module_pasted");
	}

	// 8. Shortcuts: Ctrl/Cmd+Z undoes the paste; browser defaults suppressed except paste
	{
		await t.mouseMove(550, 450);
		await t.key("z", {with: ["ctrl"]});
		await t.key("p", {with: ["ctrl"]});
		await t.shot(p + "10_undo");
		const keys = await js(`wp2Keys`);
		const find = (k) => keys.filter((e) => e.key.toLowerCase() === k && (mac ? e.meta : e.ctrl));
		t.log(`keydowns: ${JSON.stringify(keys.filter((e) => e.ctrl || e.meta))}`);
		t.check("Ctrl/Cmd+Z default prevented", find("z").length > 0 && find("z").every((e) => e.prevented));
		t.check("Ctrl/Cmd+P default prevented", find("p").length > 0 && find("p").every((e) => e.prevented));
		t.check("Ctrl/Cmd+A default prevented", find("a").length > 0 && find("a").every((e) => e.prevented));
		t.check("Ctrl/Cmd+V left to the browser (paste event)", find("v").length > 0 && find("v").every((e) => !e.prevented));
		t.check("Ctrl/Cmd+C left to the browser when Rack copied", find("c").length > 0 && find("c").every((e) => !e.prevented));
	}

	// 9. Scroll and zoom
	{
		await t.wheel(550, 450, 0, 300);
		await t.shot(p + "11_scrolled");
		await t.wheel(550, 450, 200, 0);
		await t.shot(p + "12_scrolled_x");
		// Ctrl+wheel with the Control key held zooms the rack (Ctrl on every platform, like the browser's page zoom)
		await t.keyDown("Control", {modifiers: t.mods.ctrl});
		await t.wheel(550, 450, 0, -100, {modifiers: t.mods.ctrl, count: 3});
		await t.keyUp("Control");
		await t.shot(p + "13_zoomed_ctrl_wheel");
		// Trackpad pinch: wheel events with ctrlKey and no key held
		await t.wheel(550, 450, 0, 40, {modifiers: t.mods.ctrl, count: 5});
		await t.shot(p + "14_zoomed_pinch_out");
		const v = await js(`({scale: visualViewport.scale, dpr: devicePixelRatio, w: Module.canvas.width})`);
		t.check("page zoom unchanged by Ctrl+wheel", v.scale === 1 && v.dpr === +t.args.scale, JSON.stringify(v));
	}

	// 10. Fullscreen with F11
	{
		await t.mouseMove(550, 450);
		await t.key("F11");
		await t.sleep(500);
		const fs = await js(`!!document.fullscreenElement`);
		t.check("F11 enters fullscreen", fs);
		await t.shot(p + "15_fullscreen");
		await t.key("F11");
		await t.sleep(500);
		t.check("F11 leaves fullscreen", !(await js(`!!document.fullscreenElement`)));
	}

	// 11. Edit menu shows the platform's shortcut names
	await t.click(60, 15);
	await t.shot(p + "16_edit_menu");
	await t.key("Escape");
	await t.click(1050, 680);

	// 12. Window resize and devicePixelRatio change
	{
		await t.send("Emulation.setDeviceMetricsOverride", {width: 900, height: 560, deviceScaleFactor: +t.args.scale, mobile: false});
		await t.sleep(500);
		let m = await js(`({w: Module.canvas.width, h: Module.canvas.height, cw: Module.canvas.getBoundingClientRect().width})`);
		t.check("canvas follows window resize", m.cw === 900 && m.w === 900 * +t.args.scale, JSON.stringify(m));
		await t.shot(p + "17_resized");
		const otherScale = +t.args.scale === 2 ? 1 : 2;
		await t.send("Emulation.setDeviceMetricsOverride", {width: 900, height: 560, deviceScaleFactor: otherScale, mobile: false});
		await t.sleep(800);
		m = await js(`({w: Module.canvas.width, h: Module.canvas.height, cw: Module.canvas.getBoundingClientRect().width, dpr: devicePixelRatio})`);
		t.check("canvas follows devicePixelRatio change", m.cw === 900 && m.w === 900 * otherScale, JSON.stringify(m));
		await t.shot(p + "18_dpr_changed");
	}
}
