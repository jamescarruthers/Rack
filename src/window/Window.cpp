#include <arch.hpp>

#include <map>
#include <queue>
#include <thread>

#if defined ARCH_MAC
	// For CGAssociateMouseAndMouseCursorPosition
	#include <ApplicationServices/ApplicationServices.h>
#endif

#include <stb_image_write.h>
#include <osdialog.h>

#include <window/Window.hpp>
#include <asset.hpp>
#include <widget/Widget.hpp>
#include <app/Scene.hpp>
#include <keyboard.hpp>
#include <gamepad.hpp>
#include <context.hpp>
#include <patch.hpp>
#include <settings.hpp>
#include <plugin.hpp> // used in Window::screenshot
#include <system.hpp> // used in Window::screenshot

#if defined ARCH_LIN
	// For XkbGetState for directly getting mod keys
	#include <X11/XKBlib.h>
	// For glfwGetX11Display()
	#define GLFW_EXPOSE_NATIVE_X11
	#include <GLFW/glfw3native.h>
#endif

#if defined ARCH_WASM
	#include <emscripten.h>
	#include <wasm/branding.hpp>
#endif


namespace rack {
namespace window {


static const math::Vec WINDOW_SIZE_MIN = math::Vec(640, 480);


Font::~Font() {
	// There is no NanoVG deleteFont() function yet, so do nothing
}


void Font::loadFile(const std::string& filename, NVGcontext* vg) {
	this->vg = vg;
	std::string name = system::getStem(filename);
	size_t size;
	// Transfer ownership of font data to font object
	uint8_t* data = system::readFile(filename, &size);
	// Don't use nvgCreateFont because it doesn't properly handle UTF-8 filenames on Windows.
	handle = nvgCreateFontMem(vg, name.c_str(), data, size, 0);
	if (handle < 0) {
		std::free(data);
		throw Exception("Failed to load font %s", filename.c_str());
	}
	INFO("Loaded font %s", filename.c_str());
}


std::shared_ptr<Font> Font::load(const std::string& filename) {
	return APP->window->loadFont(filename);
}


Image::~Image() {
	// TODO What if handle is invalid?
	if (handle >= 0)
		nvgDeleteImage(vg, handle);
}


void Image::loadFile(const std::string& filename, NVGcontext* vg) {
	this->vg = vg;
	std::vector<uint8_t> data = system::readFile(filename);
	// Don't use nvgCreateImage because it doesn't properly handle UTF-8 filenames on Windows.
	handle = nvgCreateImageMem(vg, NVG_IMAGE_REPEATX | NVG_IMAGE_REPEATY, data.data(), data.size());
	if (handle <= 0)
		throw Exception("Failed to load image %s", filename.c_str());
	INFO("Loaded image %s", filename.c_str());
}


std::shared_ptr<Image> Image::load(const std::string& filename) {
	return APP->window->loadImage(filename);
}


struct Window::Internal {
	std::string lastWindowTitle;

	int lastWindowX = 0;
	int lastWindowY = 0;
	int lastWindowWidth = 0;
	int lastWindowHeight = 0;

	int frame = 0;
	double monitorRefreshRate = 0.0;
	double frameTime = NAN;
	double lastFrameDuration = NAN;

	math::Vec lastMousePos;
	bool cursorLocked = false;
	double cursorLockedPosX = 0.0;
	double cursorLockedPosY = 0.0;

	std::map<std::string, std::shared_ptr<Font>> fontCache;
	std::map<std::string, std::shared_ptr<Image>> imageCache;

	bool fbDirtyOnSubpixelChange = true;
	int fbCount = 0;

#if defined ARCH_WASM
	/** Key and character events held back until the next frame, starting with Ctrl/Cmd+V: the browser delivers the
	clipboard text in a paste event after the keydown, and Rack must see the key only once the text has arrived. */
	struct QueuedKeyEvent {
		bool isChar;
		int key;
		int scancode;
		int action;
		int mods;
		unsigned int codepoint;
	};
	std::vector<QueuedKeyEvent> keyQueue;
	/** Cursor position (window coordinates) last used to compute the mouse delta while the cursor is locked */
	double cursorLockLastX = 0.0;
	double cursorLockLastY = 0.0;
	/** Whether the browser had the pointer locked in the previous frame */
	bool pointerLocked = false;
	/** Set during scrollCallback() for a pinch or Ctrl+wheel event, so getMods() reports Ctrl */
	bool scrollCtrl = false;
#endif
};


static void windowPosCallback(GLFWwindow* win, int x, int y) {
	if (glfwGetWindowAttrib(win, GLFW_MAXIMIZED))
		return;
	if (glfwGetWindowAttrib(win, GLFW_ICONIFIED))
		return;
	if (glfwGetWindowMonitor(win))
		return;
	settings::windowPos = math::Vec(x, y);
	// DEBUG("windowPosCallback %d %d", x, y);
}


static void windowSizeCallback(GLFWwindow* win, int width, int height) {
	if (glfwGetWindowAttrib(win, GLFW_MAXIMIZED))
		return;
	if (glfwGetWindowAttrib(win, GLFW_ICONIFIED))
		return;
	if (glfwGetWindowMonitor(win))
		return;
	settings::windowSize = math::Vec(width, height);
	// DEBUG("windowSizeCallback %d %d", width, height);
}


static void windowMaximizeCallback(GLFWwindow* win, int maximized) {
	settings::windowMaximized = maximized;
	// DEBUG("windowMaximizeCallback %d", maximized);
}


#if defined ARCH_WASM
/** On desktop, GLFW delivers input inside Window::step() right after nvgReset(), so handlers that measure text (e.g.
TextField::getTextPosition()) see a clean NanoVG state. Browser events arrive between frames, after the last frame left
its state behind, so reset it here. */
static void wasmPrepareEvent() {
	Window* window = APP->window;
	nvgReset(window->vg);
	if (window->uiFont)
		bndSetFont(window->uiFont->handle);
}

static void cursorPosCallback(GLFWwindow* win, double xpos, double ypos);
#endif


static void mouseButtonCallback(GLFWwindow* win, int button, int action, int mods) {
	contextSet((Context*) glfwGetWindowUserPointer(win));
#if defined ARCH_WASM
	wasmPrepareEvent();
	// Rack applies button events at the cursor position of the last frame. Browser events arrive between frames, and at
	// low frame rates a click right after a move would land at the old position, so update it first.
	{
		double xpos, ypos;
		glfwGetCursorPos(win, &xpos, &ypos);
		cursorPosCallback(win, xpos, ypos);
	}
#endif
#if defined ARCH_MAC
	// Remap Ctrl-left click to right click on Mac
	if (button == GLFW_MOUSE_BUTTON_LEFT && (mods & RACK_MOD_MASK) == GLFW_MOD_CONTROL) {
		button = GLFW_MOUSE_BUTTON_RIGHT;
		mods &= ~GLFW_MOD_CONTROL;
	}
	// Remap Ctrl-shift-left click to middle click on Mac
	if (button == GLFW_MOUSE_BUTTON_LEFT && (mods & RACK_MOD_MASK) == (GLFW_MOD_CONTROL | GLFW_MOD_SHIFT)) {
		button = GLFW_MOUSE_BUTTON_MIDDLE;
		mods &= ~(GLFW_MOD_CONTROL | GLFW_MOD_SHIFT);
	}
#endif
#if defined ARCH_WASM
	if (isMacPlatform()) {
		// Remap Ctrl-left click to right click and Ctrl-shift-left click to middle click on Mac
		if (button == GLFW_MOUSE_BUTTON_LEFT && (mods & RACK_MOD_MASK) == GLFW_MOD_CONTROL) {
			button = GLFW_MOUSE_BUTTON_RIGHT;
			mods &= ~GLFW_MOD_CONTROL;
		}
		if (button == GLFW_MOUSE_BUTTON_LEFT && (mods & RACK_MOD_MASK) == (GLFW_MOD_CONTROL | GLFW_MOD_SHIFT)) {
			button = GLFW_MOUSE_BUTTON_MIDDLE;
			mods &= ~(GLFW_MOD_CONTROL | GLFW_MOD_SHIFT);
		}
	}
	mods = wasmRemapMods(mods);
#endif

	APP->event->handleButton(APP->window->internal->lastMousePos, button, action, mods);
}


static void cursorPosCallback(GLFWwindow* win, double xpos, double ypos) {
	contextSet((Context*) glfwGetWindowUserPointer(win));
	Window* window = APP->window;

	int width, height;
	glfwGetWindowSize(win, &width, &height);
	float ratio = window->pixelRatio / window->windowRatio;

	math::Vec mousePos;
	math::Vec mouseDelta;

#if defined ARCH_WASM
	// Cursor lock uses the browser's pointer lock (GLFW_CURSOR_DISABLED), which emscripten-glfw turns into a cursor
	// position that keeps moving with the mouse. Locking and unlocking are asynchronous, and on unlock the position
	// jumps back to where the lock started, so the delta is taken from the previous position and ignored on changes.
	bool pointerLocked = (glfwGetInputMode(win, GLFW_CURSOR) == GLFW_CURSOR_DISABLED);
	bool pointerLockChanged = (pointerLocked != window->internal->pointerLocked);
	window->internal->pointerLocked = pointerLocked;
	if (window->internal->cursorLocked || pointerLocked) {
		mousePos = (math::Vec(window->internal->cursorLockedPosX, window->internal->cursorLockedPosY) / ratio).round();
		if (window->internal->cursorLocked && !pointerLockChanged)
			mouseDelta = math::Vec(xpos - window->internal->cursorLockLastX, ypos - window->internal->cursorLockLastY) / ratio;
		window->internal->cursorLockLastX = xpos;
		window->internal->cursorLockLastY = ypos;
		if (!window->internal->cursorLocked) {
			// Unlocked by Rack, still waiting for the browser to release the pointer.
			window->internal->lastMousePos = mousePos;
		}
	}
	else
#else
	if (window->internal->cursorLocked) {
		mousePos = (math::Vec(window->internal->cursorLockedPosX, window->internal->cursorLockedPosY) / ratio).round();
		mouseDelta = math::Vec(xpos - width / 2, ypos - height / 2) / ratio;

		// Reset cursor to center of screen
		glfwSetCursorPos(win, width / 2, height / 2);
	}
	else
#endif
	{
		mousePos = (math::Vec(xpos, ypos) / ratio).round();
		mouseDelta = mousePos - window->internal->lastMousePos;

		window->internal->lastMousePos = mousePos;
	}

	APP->event->handleHover(mousePos, mouseDelta);

	if (!window->internal->cursorLocked) {
		// Keyboard/mouse MIDI driver
		math::Vec scaledPos(xpos / width, ypos / height);
		keyboard::mouseMove(scaledPos);
	}
}


static void cursorEnterCallback(GLFWwindow* win, int entered) {
	contextSet((Context*) glfwGetWindowUserPointer(win));
#if defined ARCH_WASM
	wasmPrepareEvent();
#endif
	if (!entered) {
		APP->event->handleLeave();
	}
}


static void scrollCallback(GLFWwindow* win, double x, double y) {
	contextSet((Context*) glfwGetWindowUserPointer(win));
#if defined ARCH_WASM
	wasmPrepareEvent();
#endif
	math::Vec scrollDelta = math::Vec(x, y);
#if defined ARCH_MAC
	scrollDelta = scrollDelta.mult(10.0);
#elif defined ARCH_WASM
	// emscripten-glfw reports 1 step per 100 px of browser wheel delta. 50 Rack px per step matches desktop Rack
	// on Linux/Windows for a mouse wheel notch.
	bool wheelCtrl = wasmWheelCtrl();
	// getMods() has the physical Ctrl key as GLFW_MOD_SUPER on Mac (see wasmRemapMods())
	int physicalCtrl = isMacPlatform() ? GLFW_MOD_SUPER : GLFW_MOD_CONTROL;
	bool pinch = wheelCtrl && !(APP->window->getMods() & physicalCtrl);
	if (pinch) {
		// Trackpad pinch: browsers send wheel events with ctrlKey and deltaY = -100 ln(scale). Scale so that Rack's
		// zoom (2^(scrollDelta.y / 200) per event in RackScrollWidget) follows the fingers.
		scrollDelta = scrollDelta.mult(200.0 / std::log(2.0));
	}
	else {
		scrollDelta = scrollDelta.mult(50.0);
	}
#else
	scrollDelta = scrollDelta.mult(50.0);
#endif

#if defined ARCH_WASM
	// Ctrl+wheel and pinch zoom the rack. The physical Ctrl key is already in getMods() on Linux/Windows; a pinch
	// carries ctrlKey without any key being held.
	APP->window->internal->scrollCtrl = wheelCtrl;
	APP->event->handleScroll(APP->window->internal->lastMousePos, scrollDelta);
	APP->window->internal->scrollCtrl = false;
#else
	APP->event->handleScroll(APP->window->internal->lastMousePos, scrollDelta);
#endif
}


#if defined ARCH_WASM
static void wasmCharEvent(unsigned int codepoint) {
	APP->event->handleText(APP->window->internal->lastMousePos, codepoint);
}


/** Body of keyCallback() on desktop. Returns whether Rack consumed the event. */
static bool wasmKeyEvent(int key, int scancode, int action, int mods) {
	if (APP->event->handleKey(APP->window->internal->lastMousePos, key, scancode, action, mods))
		return true;

	// Keyboard/mouse MIDI driver
	if (action == GLFW_PRESS && (mods & RACK_MOD_MASK) == 0) {
		keyboard::press(key);
	}
	if (action == GLFW_RELEASE) {
		keyboard::release(key);
	}
	return false;
}


/** Dispatches key events held back since the previous frame. Called from Window::step(). */
static void wasmFlushKeyQueue(Window* window) {
	std::vector<Window::Internal::QueuedKeyEvent> queue;
	std::swap(queue, window->internal->keyQueue);
	for (const Window::Internal::QueuedKeyEvent& e : queue) {
		if (e.isChar) {
			wasmCharEvent(e.codepoint);
		}
		else {
			wasmKeyEvent(e.key, e.scancode, e.action, e.mods);
		}
	}
}
#endif


static void charCallback(GLFWwindow* win, unsigned int codepoint) {
	contextSet((Context*) glfwGetWindowUserPointer(win));
#if defined ARCH_WASM
	wasmPrepareEvent();
	// emscripten-glfw sends a character for every keydown with a printable key, including shortcuts such as Ctrl+A.
	// Desktop GLFW does not. Keep characters typed with AltGr (reported as Ctrl+Alt) and with Option on Mac.
	{
		int mods = APP->window->getMods();
		bool shortcut;
		if (isMacPlatform())
			// Cmd (GLFW_MOD_CONTROL after wasmRemapMods()) or Ctrl (GLFW_MOD_SUPER)
			shortcut = mods & (GLFW_MOD_CONTROL | GLFW_MOD_SUPER);
		else
			shortcut = ((mods & GLFW_MOD_CONTROL) && !(mods & GLFW_MOD_ALT)) || (mods & GLFW_MOD_SUPER);
		if (shortcut || codepoint < 32 || codepoint == 127)
			return;
	}
	if (!APP->window->internal->keyQueue.empty()) {
		APP->window->internal->keyQueue.push_back({true, 0, 0, 0, 0, codepoint});
		return;
	}
	wasmCharEvent(codepoint);
#else
	if (APP->event->handleText(APP->window->internal->lastMousePos, codepoint))
		return;
#endif
}


static void keyCallback(GLFWwindow* win, int key, int scancode, int action, int mods) {
	contextSet((Context*) glfwGetWindowUserPointer(win));
#if defined ARCH_WASM
	wasmPrepareEvent();
	mods = wasmRemapMods(mods);
	if (action != GLFW_RELEASE)
		wasmRecordKeyName(key);
	Window::Internal* internal = APP->window->internal;

	bool paste = (action == GLFW_PRESS && key == GLFW_KEY_V && (mods & RACK_MOD_MASK & RACK_MOD_CTRL));
	if (paste || !internal->keyQueue.empty()) {
		// Wait for the browser's paste event (see Internal::keyQueue). Later events keep their order.
		internal->keyQueue.push_back({false, key, scancode, action, mods, 0});
		wasmSetLastKeyResult(false, true);
		return;
	}

	bool copy = (action == GLFW_PRESS && (key == GLFW_KEY_C || key == GLFW_KEY_X) && (mods & RACK_MOD_MASK & RACK_MOD_CTRL));
	bool consumed = wasmKeyEvent(key, scancode, action, mods);
	if (copy && consumed) {
		// Rack has put text on its clipboard. The browser's copy event that follows writes it to the system clipboard.
		wasmSetClipboardPending(glfwGetClipboardString(win));
	}
	wasmSetLastKeyResult(consumed, false);
#else
	if (APP->event->handleKey(APP->window->internal->lastMousePos, key, scancode, action, mods))
		return;

	// Keyboard/mouse MIDI driver
	if (action == GLFW_PRESS && (mods & RACK_MOD_MASK) == 0) {
		keyboard::press(key);
	}
	if (action == GLFW_RELEASE) {
		keyboard::release(key);
	}
#endif
}


static void dropCallback(GLFWwindow* win, int count, const char** paths) {
	contextSet((Context*) glfwGetWindowUserPointer(win));
#if defined ARCH_WASM
	wasmPrepareEvent();
#endif
	std::vector<std::string> pathsVec;
	for (int i = 0; i < count; i++) {
		pathsVec.push_back(paths[i]);
	}
	APP->event->handleDrop(APP->window->internal->lastMousePos, pathsVec);
}


#if defined ARCH_WASM
void wasmDrop(double x, double y, int count, const char** paths) {
	Window* window = APP->window;
	float ratio = window->pixelRatio / window->windowRatio;
	window->internal->lastMousePos = (math::Vec(x, y) / ratio).round();
	dropCallback(window->win, count, paths);
}
#endif


static void errorCallback(int error, const char* description) {
	WARN("GLFW error %d: %s", error, description);
}


Window::Window() {
	internal = new Internal;
	int err;

	// Set window hints
#if defined NANOVG_GL2
	glfwWindowHint(GLFW_CONTEXT_VERSION_MAJOR, 2);
	glfwWindowHint(GLFW_CONTEXT_VERSION_MINOR, 0);
#elif defined NANOVG_GL3
	glfwWindowHint(GLFW_CONTEXT_VERSION_MAJOR, 3);
	glfwWindowHint(GLFW_CONTEXT_VERSION_MINOR, 2);
	glfwWindowHint(GLFW_OPENGL_FORWARD_COMPAT, GL_TRUE);
	glfwWindowHint(GLFW_OPENGL_PROFILE, GLFW_OPENGL_CORE_PROFILE);
#endif
#if !defined ARCH_WASM
	glfwWindowHint(GLFW_DOUBLEBUFFER, GLFW_TRUE);
#endif
	glfwWindowHint(GLFW_VISIBLE, GLFW_FALSE);

#if defined ARCH_MAC
	glfwWindowHint(GLFW_COCOA_RETINA_FRAMEBUFFER, GLFW_TRUE);
#endif
#if defined ARCH_WASM
	// emscripten-glfw passes the major version to emscripten_webgl_create_context(): 2 means WebGL2.
	glfwWindowHint(GLFW_CLIENT_API, GLFW_OPENGL_ES_API);
	glfwWindowHint(GLFW_CONTEXT_VERSION_MAJOR, 2);
	glfwWindowHint(GLFW_CONTEXT_VERSION_MINOR, 0);
	// Opaque canvas
	glfwWindowHint(GLFW_ALPHA_BITS, 0);
#endif

	// Create window
	win = glfwCreateWindow(1024, 720, "", NULL, NULL);
	if (!win) {
		osdialog_message(OSDIALOG_ERROR, OSDIALOG_OK, "Could not open GLFW window. Does your graphics card support OpenGL 2.0 or greater? If so, make sure you have the latest graphics drivers installed.");
		throw Exception("Could not create Window");
	}

	float contentScale;
	glfwGetWindowContentScale(win, &contentScale, NULL);
	INFO("Window content scale: %f", contentScale);

#if defined ARCH_WASM
	// The canvas fills the browser window, so the saved window size, position and maximized state do not apply, and
	// there is no minimum size.
	wasmInitWindow(win);
	glfwShowWindow(win);

	glfwSetWindowUserPointer(win, contextGet());
	// GLFW_LOCK_KEY_MODS is not implemented by emscripten-glfw.
	(void) windowPosCallback;
	(void) windowSizeCallback;
	(void) windowMaximizeCallback;
#else
	glfwSetWindowSizeLimits(win, WINDOW_SIZE_MIN.x, WINDOW_SIZE_MIN.y, GLFW_DONT_CARE, GLFW_DONT_CARE);
	if (settings::windowSize.x > 0 && settings::windowSize.y > 0) {
		glfwSetWindowSize(win, settings::windowSize.x, settings::windowSize.y);
	}
	if (settings::windowPos.x > -32000 && settings::windowPos.y > -32000) {
		glfwSetWindowPos(win, settings::windowPos.x, settings::windowPos.y);
	}
	if (settings::windowMaximized) {
		glfwMaximizeWindow(win);
	}
	glfwShowWindow(win);

	glfwSetWindowUserPointer(win, contextGet());
	glfwSetInputMode(win, GLFW_LOCK_KEY_MODS, 1);
#endif

	glfwMakeContextCurrent(win);
#if !defined ARCH_WASM
	glfwSwapInterval(0);
#else
	// emscripten-glfw maps the swap interval to the main loop timing (0 would mean setTimeout instead of
	// requestAnimationFrame), and no main loop exists yet at this point.
#endif
	const GLFWvidmode* monitorMode = glfwGetVideoMode(glfwGetPrimaryMonitor());
#if defined ARCH_WASM
	// emscripten-glfw returns NULL. Browsers do not expose the refresh rate; requestAnimationFrame follows it.
	if (monitorMode && monitorMode->refreshRate > 0) {
#else
	if (monitorMode->refreshRate > 0) {
#endif
		internal->monitorRefreshRate = monitorMode->refreshRate;
	}
	else {
		// Some monitors report 0Hz refresh rate for some reason, so as a workaround, assume 60Hz.
		internal->monitorRefreshRate = 60;
	}

	// Set window callbacks
#if !defined ARCH_WASM
	// In the browser these would only record the canvas geometry in settings. emscripten-glfw has no maximize callback.
	glfwSetWindowPosCallback(win, windowPosCallback);
	glfwSetWindowSizeCallback(win, windowSizeCallback);
	glfwSetWindowMaximizeCallback(win, windowMaximizeCallback);
#endif
	glfwSetMouseButtonCallback(win, mouseButtonCallback);
	// Call this ourselves, but on every frame instead of only when the mouse moves
	// glfwSetCursorPosCallback(win, cursorPosCallback);
	glfwSetCursorEnterCallback(win, cursorEnterCallback);
	glfwSetScrollCallback(win, scrollCallback);
	glfwSetCharCallback(win, charCallback);
	glfwSetKeyCallback(win, keyCallback);
#if !defined ARCH_WASM
	glfwSetDropCallback(win, dropCallback);
#else
	// emscripten-glfw has no drop callback; files dropped on the page arrive through window::wasmDrop().
#endif

#if !defined ARCH_WASM
	// Set up GLEW
	glewExperimental = GL_TRUE;
	err = glewInit();
	if (err != GLEW_OK) {
		osdialog_message(OSDIALOG_ERROR, OSDIALOG_OK, "Could not initialize GLEW. Does your graphics card support OpenGL 2.0 or greater? If so, make sure you have the latest graphics drivers installed.");
		throw Exception("Could not initialize GLEW");
	}
#else
	(void) err;
#endif

	const GLubyte* vendor = glGetString(GL_VENDOR);
	const GLubyte* renderer = glGetString(GL_RENDERER);
	const GLubyte* version = glGetString(GL_VERSION);
	INFO("Renderer: %s %s", vendor, renderer);
	INFO("OpenGL: %s", version);

	// GLEW generates GL error because it calls glGetString(GL_EXTENSIONS), we'll consume it here.
	glGetError();

	// Set up NanoVG
	int nvgFlags = NVG_ANTIALIAS;
#if defined NANOVG_GL2
	vg = nvgCreateGL2(nvgFlags);
	fbVg = nvgCreateSharedGL2(vg, nvgFlags);
#elif defined NANOVG_GL3
	vg = nvgCreateGL3(nvgFlags);
#elif defined NANOVG_GLES2
	vg = nvgCreateGLES2(nvgFlags);
#if defined ARCH_WASM
	fbVg = nvgCreateSharedGLES2(vg, nvgFlags);
#endif
#endif
	if (!vg) {
		osdialog_message(OSDIALOG_ERROR, OSDIALOG_OK, "Could not initialize NanoVG. Does your graphics card support OpenGL 2.0 or greater? If so, make sure you have the latest graphics drivers installed.");
		throw Exception("Could not initialize NanoVG");
	}

	// Load UI fonts
	uiFont = loadFont(asset::system("res/fonts/DejaVuSans.ttf"));
	if (uiFont)
		bndSetFont(uiFont->handle);

	if (APP->scene) {
		widget::Widget::ContextCreateEvent e;
		e.vg = vg;
		APP->scene->onContextCreate(e);
	}
}


Window::~Window() {
	if (APP->scene) {
		widget::Widget::ContextDestroyEvent e;
		e.vg = vg;
		APP->scene->onContextDestroy(e);
	}

	// Fonts and Images in the cache must be deleted before the NanoVG context is deleted
	internal->fontCache.clear();
	internal->imageCache.clear();

	// nvgDeleteClone(fbVg);

#if defined NANOVG_GL2
	nvgDeleteGL2(vg);
	nvgDeleteGL2(fbVg);
#elif defined NANOVG_GL3
	nvgDeleteGL3(vg);
#elif defined NANOVG_GLES2
	nvgDeleteGLES2(vg);
#if defined ARCH_WASM
	nvgDeleteGLES2(fbVg);
#endif
#endif

	glfwDestroyWindow(win);
	delete internal;
}


math::Vec Window::getSize() {
	int width, height;
	glfwGetWindowSize(win, &width, &height);
	return math::Vec(width, height);
}


void Window::setSize(math::Vec size) {
#if defined ARCH_WASM
	// The canvas follows the browser window.
#else
	size = size.max(WINDOW_SIZE_MIN);
	glfwSetWindowSize(win, size.x, size.y);
#endif
}


void Window::run() {
	internal->frame = 0;
#if defined ARCH_WASM
	// The browser drives frames with requestAnimationFrame. With simulate_infinite_loop, this call
	// unwinds the stack and never returns, so code after run() in main() is not reached.
	emscripten_set_main_loop_arg([](void* arg) {
		Window* window = (Window*) arg;
		if (glfwWindowShouldClose(window->win)) {
			emscripten_cancel_main_loop();
			return;
		}
		window->step();
	}, this, 0, true);
#else
	while (!glfwWindowShouldClose(win)) {
		step();
	}
#endif
}


void Window::step() {
	double frameTime = system::getTime();
	if (std::isfinite(internal->frameTime)) {
		internal->lastFrameDuration = frameTime - internal->frameTime;
	}
	internal->frameTime = frameTime;
	internal->fbCount = 0;
	// double t1 = 0.0, t2 = 0.0, t3 = 0.0, t4 = 0.0, t5 = 0.0;

	// Make event handlers and step() have a clean NanoVG context
	nvgReset(vg);

	bndSetFont(uiFont->handle);

	// Poll events
	// Save and restore context because event handler set their own context based on which window they originate from.
	Context* context = contextGet();
#if defined ARCH_WASM
	wasmPollEvents();
#endif
	glfwPollEvents();
	contextSet(context);
#if defined ARCH_WASM
	// Key events held back for the paste event (see Internal::keyQueue)
	if (!internal->keyQueue.empty())
		wasmFlushKeyQueue(this);
#endif

	// In case glfwPollEvents() sets another OpenGL context
	glfwMakeContextCurrent(win);

	// Call cursorPosCallback every frame, not just when the mouse moves
	{
		double xpos, ypos;
		glfwGetCursorPos(win, &xpos, &ypos);
		cursorPosCallback(win, xpos, ypos);
	}
	gamepad::step();

	// Set window title
#if defined ARCH_WASM
	// Web: the window title is the page title. A build with its own APP_NAME shows only that name.
	std::string windowTitle = wasm::isBranded() ? (APP_NAME + " " + APP_EDITION_NAME + " " + APP_VERSION) : wasm::appName();
#else
	std::string windowTitle = APP_NAME + " " + APP_EDITION_NAME + " " + APP_VERSION;
#endif
	if (APP->patch->path != "") {
		windowTitle += " - ";
		if (!APP->history->isSaved())
			windowTitle += "*";
		windowTitle += system::getFilename(APP->patch->path);
	}
	if (windowTitle != internal->lastWindowTitle) {
		glfwSetWindowTitle(win, windowTitle.c_str());
		internal->lastWindowTitle = windowTitle;
	}

	// Get desired pixel ratio
	float newPixelRatio;
	if (settings::pixelRatio > 0.0) {
		newPixelRatio = settings::pixelRatio;
	}
	else {
		glfwGetWindowContentScale(win, &newPixelRatio, NULL);
		newPixelRatio = std::floor(newPixelRatio + 0.5);
	}
	if (newPixelRatio != pixelRatio) {
		pixelRatio = newPixelRatio;
		APP->event->handleDirty();
	}

	// Get framebuffer/window ratio
	int fbWidth, fbHeight;
	glfwGetFramebufferSize(win, &fbWidth, &fbHeight);
	int winWidth, winHeight;
	glfwGetWindowSize(win, &winWidth, &winHeight);
	windowRatio = (float)fbWidth / winWidth;
	// t1 = system::getTime();

	if (APP->scene) {
		// DEBUG("%f %f %d %d", pixelRatio, windowRatio, fbWidth, winWidth);
		// Resize scene
		APP->scene->box.size = math::Vec(fbWidth, fbHeight).div(pixelRatio);

		// Step scene
		APP->scene->step();
		// t2 = system::getTime();

		// Render scene
#if defined ARCH_WASM
		// GLFW_ICONIFIED is not implemented; browsers stop requestAnimationFrame for hidden tabs.
		bool visible = glfwGetWindowAttrib(win, GLFW_VISIBLE);
#else
		bool visible = glfwGetWindowAttrib(win, GLFW_VISIBLE) && !glfwGetWindowAttrib(win, GLFW_ICONIFIED);
#endif
		if (visible) {
			// Update and render
			nvgBeginFrame(vg, fbWidth, fbHeight, pixelRatio);
			nvgScale(vg, pixelRatio, pixelRatio);

			// Draw scene
			widget::Widget::DrawArgs args;
			args.vg = vg;
			args.clipBox = APP->scene->box.zeroPos();
			APP->scene->draw(args);
			// t3 = system::getTime();

			glViewport(0, 0, fbWidth, fbHeight);
			glClearColor(0.0, 0.0, 0.0, 1.0);
			glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT | GL_STENCIL_BUFFER_BIT);
			nvgEndFrame(vg);
		}
		// t4 = system::getTime();
	}

#if !defined ARCH_WASM
	glfwSwapBuffers(win);
#else
	// The browser presents the WebGL canvas after the requestAnimationFrame callback returns.
#endif

	// Limit frame rate
#if !defined ARCH_WASM
	if (settings::frameRateLimit > 0) {
		double remaining = getFrameDurationRemaining();
		if (remaining > 0.0) {
			system::sleep(remaining);
		}
	}
#else
	// requestAnimationFrame paces frames; sleeping here would block the browser's main thread.
#endif

	// t5 = system::getTime();
	// DEBUG("pre-step %6.1f step %6.1f draw %6.1f nvgEndFrame %6.1f glfwSwapBuffers %6.1f total %6.1f",
	// 	(t1 - frameTime) * 1e3f,
	// 	(t2 - t1) * 1e3f,
	// 	(t3 - t2) * 1e3f,
	// 	(t4 - t3) * 1e3f,
	// 	(t5 - t4) * 1e3f,
	// 	(t5 - frameTime) * 1e3f
	// );
	internal->frame++;
}


static void flipBitmap(uint8_t* pixels, int width, int height, int depth) {
	for (int y = 0; y < height / 2; y++) {
		int flipY = height - y - 1;
		uint8_t tmp[width * depth];
		std::memcpy(tmp, &pixels[y * width * depth], width * depth);
		std::memcpy(&pixels[y * width * depth], &pixels[flipY * width * depth], width * depth);
		std::memcpy(&pixels[flipY * width * depth], tmp, width * depth);
	}
}


void Window::screenshot(const std::string& screenshotPath) {
	// Get window framebuffer size
	int width, height;
	glfwGetFramebufferSize(APP->window->win, &width, &height);

	// Allocate pixel color buffer
	uint8_t* pixels = new uint8_t[height * width * 4];

	// glReadPixels defaults to GL_BACK, but the back-buffer is unstable, so use the front buffer (what the user sees)
	glReadBuffer(GL_FRONT);
	glReadPixels(0, 0, width, height, GL_RGBA, GL_UNSIGNED_BYTE, pixels);

	// Write pixels to PNG
	flipBitmap(pixels, width, height, 4);
	stbi_write_png(screenshotPath.c_str(), width, height, 4, pixels, width * 4);

	delete[] pixels;
}


void Window::screenshotModules(const std::string& screenshotsDir, float zoom) {
	// Disable preferDarkPanels
	bool preferDarkPanels = settings::preferDarkPanels;
	settings::preferDarkPanels = false;
	DEFER({settings::preferDarkPanels = preferDarkPanels;});

	// Iterate plugins and create directories
	system::createDirectories(screenshotsDir);
	for (plugin::Plugin* p : plugin::plugins) {
		std::string dir = system::join(screenshotsDir, p->slug);
		system::createDirectory(dir);
		for (plugin::Model* model : p->models) {
			std::string filename = system::join(dir, model->slug + ".png");

			// Skip model if screenshot already exists
			if (system::isFile(filename))
				continue;

			INFO("Screenshotting %s %s to %s", p->slug.c_str(), model->slug.c_str(), filename.c_str());

			// Create widgets
			widget::FramebufferWidget* fbw = new widget::FramebufferWidget;
			fbw->oversample = 2;

			struct ModuleWidgetContainer : widget::Widget {
				void draw(const DrawArgs& args) override {
					Widget::draw(args);
					Widget::drawLayer(args, 1);
				}
			};
			ModuleWidgetContainer* mwc = new ModuleWidgetContainer;
			fbw->addChild(mwc);

			app::ModuleWidget* mw = model->createModuleWidget(NULL);
			mwc->box.size = mw->box.size;
			fbw->box.size = mw->box.size;
			mwc->addChild(mw);

			// Step to allow the ModuleWidget state to set its default appearance.
			fbw->step();

			// Draw to framebuffer
			fbw->render(math::Vec(zoom, zoom));

			// Read pixels
			nvgluBindFramebuffer(fbw->getFramebuffer());
			int width, height;
			nvgImageSize(vg, fbw->getImageHandle(), &width, &height);
			uint8_t* pixels = new uint8_t[height * width * 4];
			glReadPixels(0, 0, width, height, GL_RGBA, GL_UNSIGNED_BYTE, pixels);

			// Write pixels to PNG
			flipBitmap(pixels, width, height, 4);
			stbi_write_png(filename.c_str(), width, height, 4, pixels, width * 4);

			// Cleanup
			delete[] pixels;
			nvgluBindFramebuffer(NULL);
			delete fbw;
		}
	}
}


void Window::close() {
#if defined ARCH_WASM
	// Closing would stop the main loop and leave a frozen page; the user closes the browser tab instead.
	INFO("Window close requested; ignored in the browser");
#else
	glfwSetWindowShouldClose(win, GLFW_TRUE);
#endif
}


void Window::cursorLock() {
	if (!settings::allowCursorLock)
		return;
	if (internal->cursorLocked)
		return;

#if defined ARCH_WASM
	// Browser pointer lock. The request must come from a user gesture: Rack calls this from onDragStart, i.e. inside
	// the mousedown event handler. The cursor position keeps changing while locked; see cursorPosCallback().
	glfwGetCursorPos(win, &internal->cursorLockedPosX, &internal->cursorLockedPosY);
	internal->cursorLockLastX = internal->cursorLockedPosX;
	internal->cursorLockLastY = internal->cursorLockedPosY;
	internal->cursorLocked = true;
	glfwSetInputMode(win, GLFW_CURSOR, GLFW_CURSOR_DISABLED);
	return;
#endif

	// GLFW_CURSOR_DISABLED is buggy.
	// https://github.com/glfw/glfw/issues/2523
	// So instead, hide the cursor, move cursor to center of window, and reset mouse position every frame in cursorPosCallback().
	glfwGetCursorPos(win, &internal->cursorLockedPosX, &internal->cursorLockedPosY);
	internal->cursorLocked = true;
	glfwSetInputMode(win, GLFW_CURSOR, GLFW_CURSOR_HIDDEN);

	int width, height;
	glfwGetWindowSize(win, &width, &height);
	glfwSetCursorPos(win, width / 2, height / 2);
}


void Window::cursorUnlock() {
	if (!settings::allowCursorLock)
		return;
	if (!internal->cursorLocked)
		return;

#if defined ARCH_WASM
	// The browser restores the cursor position when it releases the pointer.
	internal->cursorLocked = false;
	glfwSetInputMode(win, GLFW_CURSOR, GLFW_CURSOR_NORMAL);
	return;
#endif

	// Restore cursor position when locked
	glfwSetCursorPos(win, internal->cursorLockedPosX, internal->cursorLockedPosY);
	internal->cursorLocked = false;
	glfwSetInputMode(win, GLFW_CURSOR, GLFW_CURSOR_NORMAL);
}


bool Window::isCursorLocked() {
	return internal->cursorLocked;
}


int Window::getMods() {
	int mods = 0;
#if defined ARCH_LIN
	// On Linux X11, get mods directly from X11 display, to support X11 key remapping
	Display* display = glfwGetX11Display();
	XkbStateRec state;
	XkbGetState(display, XkbUseCoreKbd, &state);

	// Derived from GLFW's translateState() from x11_window.c
	if (state.mods & ShiftMask)
		mods |= GLFW_MOD_SHIFT;
	if (state.mods & ControlMask)
		mods |= GLFW_MOD_CONTROL;
	if (state.mods & Mod1Mask)
		mods |= GLFW_MOD_ALT;
	if (state.mods & Mod4Mask)
		mods |= GLFW_MOD_SUPER;
	if (state.mods & LockMask)
		mods |= GLFW_MOD_CAPS_LOCK;
	if (state.mods & Mod2Mask)
		mods |= GLFW_MOD_NUM_LOCK;
#else
	// Use GLFW key codes on other OS's
	if (glfwGetKey(win, GLFW_KEY_LEFT_SHIFT) == GLFW_PRESS || glfwGetKey(win, GLFW_KEY_RIGHT_SHIFT) == GLFW_PRESS)
		mods |= GLFW_MOD_SHIFT;
	if (glfwGetKey(win, GLFW_KEY_LEFT_CONTROL) == GLFW_PRESS || glfwGetKey(win, GLFW_KEY_RIGHT_CONTROL) == GLFW_PRESS)
		mods |= GLFW_MOD_CONTROL;
	if (glfwGetKey(win, GLFW_KEY_LEFT_ALT) == GLFW_PRESS || glfwGetKey(win, GLFW_KEY_RIGHT_ALT) == GLFW_PRESS)
		mods |= GLFW_MOD_ALT;
	if (glfwGetKey(win, GLFW_KEY_LEFT_SUPER) == GLFW_PRESS || glfwGetKey(win, GLFW_KEY_RIGHT_SUPER) == GLFW_PRESS)
		mods |= GLFW_MOD_SUPER;
#endif
#if defined ARCH_WASM
	// Cmd acts as Ctrl on Mac
	mods = wasmRemapMods(mods);
	// Pinch or Ctrl+wheel being dispatched
	if (internal->scrollCtrl)
		mods |= GLFW_MOD_CONTROL;
#endif
	return mods;
}


void Window::setFullScreen(bool fullScreen) {
#if defined ARCH_WASM
	// Fullscreen API on the page; needs a recent user gesture (F11 or the View menu provide one).
	wasmSetFullScreen(fullScreen);
	return;
#endif
	if (!fullScreen) {
		glfwSetWindowMonitor(win, NULL, internal->lastWindowX, internal->lastWindowY, internal->lastWindowWidth, internal->lastWindowHeight, GLFW_DONT_CARE);
	}
	else {
		glfwGetWindowPos(win, &internal->lastWindowX, &internal->lastWindowY);
		glfwGetWindowSize(win, &internal->lastWindowWidth, &internal->lastWindowHeight);
		GLFWmonitor* monitor = glfwGetPrimaryMonitor();
		const GLFWvidmode* mode = glfwGetVideoMode(monitor);
		glfwSetWindowMonitor(win, monitor, 0, 0, mode->width, mode->height, mode->refreshRate);
	}
}


bool Window::isFullScreen() {
#if defined ARCH_WASM
	return wasmIsFullScreen();
#endif
	GLFWmonitor* monitor = glfwGetWindowMonitor(win);
	return monitor != NULL;
}


double Window::getMonitorRefreshRate() {
	return internal->monitorRefreshRate;
}


double Window::getFrameTime() {
	return internal->frameTime;
}


double Window::getLastFrameDuration() {
	return internal->lastFrameDuration;
}


double Window::getFrameDurationRemaining() {
	double frameDuration = 1.f / settings::frameRateLimit;
	return frameDuration - (system::getTime() - internal->frameTime);
}


std::shared_ptr<Font> Window::loadFont(const std::string& filename) {
	// If font is already cached, no need to add fallback fonts again.
	const auto& it = internal->fontCache.find(filename);
	if (it != internal->fontCache.end())
		return it->second;

	// This redundantly searches the font cache, but it's not a performance issue because it only happens when font is first loaded.
	std::shared_ptr<Font> font = loadFontWithoutFallbacks(filename);
	if (!font)
		return NULL;

	std::shared_ptr<Font> jpFont = loadFontWithoutFallbacks(asset::system("res/fonts/NotoSansJP-Medium.otf"));
	if (jpFont)
		nvgAddFallbackFontId(vg, font->handle, jpFont->handle);
	std::shared_ptr<Font> scFont = loadFontWithoutFallbacks(asset::system("res/fonts/NotoSansSC-Medium.otf"));
	if (scFont)
		nvgAddFallbackFontId(vg, font->handle, scFont->handle);
	std::shared_ptr<Font> emojiFont = loadFontWithoutFallbacks(asset::system("res/fonts/NotoEmoji-Medium.ttf"));
	if (emojiFont)
		nvgAddFallbackFontId(vg, font->handle, emojiFont->handle);

	return font;
}


std::shared_ptr<Font> Window::loadFontWithoutFallbacks(const std::string& filename) {
	// Return cached font, even if null
	const auto& it = internal->fontCache.find(filename);
	if (it != internal->fontCache.end())
		return it->second;

	// Load font
	std::shared_ptr<Font> font = std::make_shared<Font>();
	try {
		font->loadFile(filename, vg);
	}
	catch (Exception& e) {
		WARN("%s", e.what());
		font = NULL;
	}
	internal->fontCache[filename] = font;
	return font;
}


std::shared_ptr<Image> Window::loadImage(const std::string& filename) {
	const auto& it = internal->imageCache.find(filename);
	if (it != internal->imageCache.end())
		return it->second;

	// Load image
	std::shared_ptr<Image> image;
	try {
		image = std::make_shared<Image>();
		image->loadFile(filename, vg);
	}
	catch (Exception& e) {
		WARN("%s", e.what());
		image = NULL;
	}
	internal->imageCache[filename] = image;
	return image;
}


bool& Window::fbDirtyOnSubpixelChange() {
	return internal->fbDirtyOnSubpixelChange;
}


int& Window::fbCount() {
	return internal->fbCount;
}


void init() {
	int err;

	// Set up GLFW
#if defined ARCH_MAC
	glfwInitHint(GLFW_COCOA_CHDIR_RESOURCES, GLFW_TRUE);
	glfwInitHint(GLFW_COCOA_MENUBAR, GLFW_FALSE);
#endif

	glfwSetErrorCallback(errorCallback);
	err = glfwInit();
	if (err != GLFW_TRUE) {
		osdialog_message(OSDIALOG_ERROR, OSDIALOG_OK, "Could not initialize GLFW.");
		throw Exception("Could not initialize GLFW");
	}
}


void destroy() {
	glfwTerminate();
}


} // namespace window
} // namespace rack
