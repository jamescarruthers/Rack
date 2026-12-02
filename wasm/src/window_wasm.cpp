// Browser glue for src/window/Window.cpp (WP2): platform detection, layout-aware key names, the browser key filter
// (which keyboard shortcuts the browser may still act on), pinch detection, clipboard and fullscreen.
// JavaScript side: wasm/js/library_window.js.

#include <map>
#include <string>
#include <functional>
#include <cstdlib>

#include <window/Window.hpp>
#include <widget/event.hpp>


extern "C" {
void rack_window_install();
bool rack_window_is_mac();
bool rack_window_wheel_ctrl();
char* rack_window_key_name();
void rack_window_set_clipboard_pending(const char* text);
void rack_window_poll_dpr();
void rack_window_set_fullscreen(int fullscreen);
bool rack_window_is_fullscreen();

// emscripten-glfw C API (GLFW/emscripten_glfw3.h needs C++17, Rack is built as C++11)
int emscripten_glfw_make_canvas_resizable(GLFWwindow* window, const char* canvasResizeSelector, const char* handleSelector);
}

// emscripten-glfw C++ API, declared here for the same reason. Same signature as in GLFW/emscripten_glfw3.h.
namespace emscripten {
namespace glfw3 {
typedef std::function<bool(GLFWwindow* window, int key, int scancode, int action, int mods)> browser_key_fun_t;
browser_key_fun_t SetBrowserKeyCallback(browser_key_fun_t callback);
} // namespace glfw3
} // namespace emscripten


namespace rack {
namespace window {


static int isMacCache = -1;

bool isMacPlatform() {
	if (isMacCache < 0)
		isMacCache = rack_window_is_mac() ? 1 : 0;
	return isMacCache;
}


int wasmRemapMods(int mods) {
	if (!isMacPlatform())
		return mods;
	// On Mac, Cmd plays the role of Ctrl. Rack checks RACK_MOD_CTRL (GLFW_MOD_CONTROL in this build), so swap the bits
	// and the physical Ctrl key appears as Super.
	int out = mods & ~(GLFW_MOD_CONTROL | GLFW_MOD_SUPER);
	if (mods & GLFW_MOD_CONTROL)
		out |= GLFW_MOD_SUPER;
	if (mods & GLFW_MOD_SUPER)
		out |= GLFW_MOD_CONTROL;
	return out;
}


// Last layout-dependent name seen for each GLFW key, like glfwGetKeyName() on desktop.
static std::map<int, std::string> keyNames;

void wasmRecordKeyName(int key) {
	char* name = rack_window_key_name();
	if (name) {
		keyNames[key] = name;
		std::free(name);
	}
}


const char* wasmGetKeyName(int key) {
	auto it = keyNames.find(key);
	if (it == keyNames.end())
		return NULL;
	return it->second.c_str();
}


bool wasmWheelCtrl() {
	return rack_window_wheel_ctrl();
}


static bool lastKeyConsumed = false;
static bool lastKeyDeferred = false;

void wasmSetLastKeyResult(bool consumed, bool deferred) {
	lastKeyConsumed = consumed;
	lastKeyDeferred = deferred;
}


void wasmSetClipboardPending(const char* text) {
	rack_window_set_clipboard_pending(text);
}


/** Decides whether the browser may act on a key event after Rack has seen it (true), or whether its default action
is suppressed (false). Called by emscripten-glfw right after the GLFW key callback with the browser's modifiers.
*/
static bool browserKeyCallback(GLFWwindow* win, int key, int scancode, int action, int mods) {
	if (action == GLFW_RELEASE)
		return false;
	int platformCtrl = isMacPlatform() ? GLFW_MOD_SUPER : GLFW_MOD_CONTROL;
	int m = mods & (GLFW_MOD_SHIFT | GLFW_MOD_CONTROL | GLFW_MOD_ALT | GLFW_MOD_SUPER);

	if (m == platformCtrl || m == (platformCtrl | GLFW_MOD_SHIFT)) {
		// Paste: the browser's paste event delivers the clipboard text; Rack handles the key in the next frame.
		if (key == GLFW_KEY_V)
			return true;
		// Copy/cut that Rack handled: the copy event writes Rack's clipboard text to the system clipboard.
		if ((key == GLFW_KEY_C || key == GLFW_KEY_X) && lastKeyConsumed)
			return true;
	}
	if (lastKeyConsumed || lastKeyDeferred)
		return false;

	// Shortcuts Rack did not use that should keep working: reload and developer tools.
	if (key == GLFW_KEY_F5 || key == GLFW_KEY_F12)
		return true;
	if (key == GLFW_KEY_R && (m == platformCtrl || m == (platformCtrl | GLFW_MOD_SHIFT)))
		return true;
	if ((key == GLFW_KEY_I || key == GLFW_KEY_J || key == GLFW_KEY_C)
		&& (isMacPlatform() ? m == (GLFW_MOD_SUPER | GLFW_MOD_ALT) : m == (GLFW_MOD_CONTROL | GLFW_MOD_SHIFT)))
		return true;
	// Everything else (Ctrl/Cmd+S, O, N, P, F, Z, D, Tab, Backspace, Space, ...) stays in Rack.
	return false;
}


void wasmInitWindow(GLFWwindow* win) {
	rack_window_install();
	// The canvas follows the size of the browser window (and devicePixelRatio, through GLFW_SCALE_FRAMEBUFFER).
	emscripten_glfw_make_canvas_resizable(win, "window", NULL);
	emscripten::glfw3::SetBrowserKeyCallback(browserKeyCallback);
}


void wasmPollEvents() {
	rack_window_poll_dpr();
}


void wasmSetFullScreen(bool fullScreen) {
	rack_window_set_fullscreen(fullScreen);
}


bool wasmIsFullScreen() {
	return rack_window_is_fullscreen();
}


} // namespace window
} // namespace rack
