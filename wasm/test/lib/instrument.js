// Injected into the page by wasm/test/e2e.mjs before any page script runs (Page.addScriptToEvaluateOnNewDocument).
// Observation only: records when the page calls click() on <input> and <a> elements (file chooser, download),
// which DOM event was being dispatched at the time and whether the page had transient user activation, and the
// time of the latest mousedown/mouseup/keydown.
(() => {
	const rec = (globalThis.__rackTest = {clicks: [], lastInput: {}});
	for (const type of ["mousedown", "mouseup", "pointerdown", "pointerup", "keydown", "keyup"])
		window.addEventListener(type, () => (rec.lastInput[type] = performance.now()), true);
	const wrap = (proto, tag) => {
		const orig = proto.click;
		proto.click = function () {
			const ua = navigator.userActivation;
			rec.clicks.push({
				tag,
				type: this.type || "",
				download: this.download || "",
				event: window.event ? window.event.type : null,
				active: ua ? ua.isActive : null,
				t: performance.now(),
				sinceMouseDown: rec.lastInput.mousedown !== undefined ? performance.now() - rec.lastInput.mousedown : null,
			});
			return orig.apply(this, arguments);
		};
	};
	wrap(HTMLInputElement.prototype, "input");
	wrap(HTMLAnchorElement.prototype, "a");
})();
