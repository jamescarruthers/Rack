// Browser-side helpers for src/window/Window.cpp (WP2). Called from the main browser thread only.
// See wasm/src/window_wasm.cpp for the C++ side.

addToLibrary({
	$RackWindow: {
		installed: false,
		isMac: false,
		// ctrlKey of the most recent wheel event. Trackpad pinch arrives as a wheel event with ctrlKey set.
		wheelCtrl: false,
		// Layout-dependent name of the key in the keyboard event being dispatched, or null.
		keyName: null,
		// Text Rack put on its clipboard during the keydown being dispatched. Written to the system clipboard by the
		// copy/cut event that follows, which works in every browser (Safari refuses navigator.clipboard.writeText()
		// outside the event handler).
		clipboardPending: null,

		detectMac() {
			// ?rackPlatform=mac or ?rackPlatform=other overrides detection (for testing).
			const override = new URLSearchParams(location.search).get("rackPlatform");
			if (override) return override === "mac";
			const p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
			return /^(mac|iphone|ipad|ipod)/i.test(p);
		},

		// Equivalent of glfwGetKeyName(): the unmodified character of a printable key in the current layout.
		computeKeyName(e) {
			const k = e.key;
			if (typeof k !== "string" || k === " ")
				return null;
			// One code point only ("a", "é"); multi-character values are key names such as "Enter" or "Dead".
			if ([...k].length !== 1)
				return null;
			// Alt/Option (and AltGr, which browsers report as Ctrl+Alt) compose other characters.
			if (e.altKey)
				return null;
			// With Shift only letters keep their identity ("A" -> "a"); "!" is not the name of the "1" key.
			if (e.shiftKey && k.toLowerCase() === k.toUpperCase())
				return null;
			return k.toLowerCase();
		},

		install() {
			if (RackWindow.installed)
				return;
			RackWindow.installed = true;
			RackWindow.isMac = RackWindow.detectMac();

			// Capture phase on window runs before emscripten-glfw's listeners on document and the canvas.
			const onKey = (e) => {
				RackWindow.keyName = RackWindow.computeKeyName(e);
				if (e.type === "keydown")
					RackWindow.clipboardPending = null;
			};
			window.addEventListener("keydown", onKey, true);
			window.addEventListener("keyup", onKey, true);

			window.addEventListener("wheel", (e) => {
				RackWindow.wheelCtrl = e.ctrlKey;
			}, {capture: true, passive: true});

			const onCopy = (e) => {
				if (RackWindow.clipboardPending === null)
					return;
				e.clipboardData.setData("text/plain", RackWindow.clipboardPending);
				RackWindow.clipboardPending = null;
				e.preventDefault();
				// Keep emscripten-glfw's own copy handler from overwriting the data.
				e.stopImmediatePropagation();
			};
			window.addEventListener("copy", onCopy, true);
			window.addEventListener("cut", onCopy, true);

			// Safari's proprietary pinch gestures would zoom the page.
			for (const type of ["gesturestart", "gesturechange", "gestureend"])
				document.addEventListener(type, (e) => e.preventDefault());
			if (Module.canvas)
				Module.canvas.addEventListener("contextmenu", (e) => e.preventDefault());
		},
	},

	rack_window_install__deps: ["$RackWindow"],
	rack_window_install: () => {
		RackWindow.install();
	},

	rack_window_is_mac__deps: ["$RackWindow"],
	rack_window_is_mac: () => {
		RackWindow.install();
		return RackWindow.isMac;
	},

	rack_window_wheel_ctrl__deps: ["$RackWindow"],
	rack_window_wheel_ctrl: () => {
		return RackWindow.wheelCtrl;
	},

	// Returns a malloc'd UTF-8 string or 0.
	rack_window_key_name__deps: ["$RackWindow", "$stringToNewUTF8"],
	rack_window_key_name: () => {
		return RackWindow.keyName ? stringToNewUTF8(RackWindow.keyName) : 0;
	},

	rack_window_set_clipboard_pending__deps: ["$RackWindow"],
	rack_window_set_clipboard_pending: (text) => {
		RackWindow.clipboardPending = text ? UTF8ToString(text) : null;
	},

	// emscripten-glfw learns about devicePixelRatio changes from a matchMedia() change event, which some situations do
	// not deliver (DevTools device emulation, for one). Called every frame; cheap when nothing changed.
	rack_window_poll_dpr__deps: ["$RackWindow", "$GLFW3"],
	rack_window_poll_dpr: () => {
		const dpr = window.devicePixelRatio;
		if (RackWindow.dpr === undefined) {
			RackWindow.dpr = dpr;
			return;
		}
		if (dpr !== RackWindow.dpr) {
			RackWindow.dpr = dpr;
			if (GLFW3.fScaleChangeCallback)
				GLFW3.onScaleChange();
		}
	},

	rack_window_set_fullscreen: (fullscreen) => {
		// Fullscreen the whole page: the canvas follows the window size, so it resizes by itself.
		const el = document.documentElement;
		if (fullscreen) {
			if (!document.fullscreenElement) {
				const request = el.requestFullscreen || el.webkitRequestFullscreen;
				if (request) {
					const p = request.call(el, {navigationUI: "hide"});
					if (p && p.catch) p.catch((err) => console.warn("Fullscreen request failed: " + err));
				}
			}
		}
		else {
			if (document.fullscreenElement || document.webkitFullscreenElement) {
				const exit = document.exitFullscreen || document.webkitExitFullscreen;
				if (exit) {
					const p = exit.call(document);
					if (p && p.catch) p.catch(() => {});
				}
			}
		}
	},

	rack_window_is_fullscreen: () => {
		return !!(document.fullscreenElement || document.webkitFullscreenElement);
	},
});
