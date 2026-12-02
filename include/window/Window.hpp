#pragma once

#include <memory>
#include <map>

#include <common.hpp>
#include <math.hpp>
#include <window/Svg.hpp>

#if defined ARCH_WASM
// WebGL2 context through Emscripten; NanoVG uses its GLES2 backend.
#include <GLES3/gl3.h>
#define GLFW_INCLUDE_NONE
#include <GLFW/glfw3.h>
#include <nanovg.h>
#define NANOVG_GLES2
#include <nanovg_gl.h>
#include <nanovg_gl_utils.h>
#else
#define GLEW_STATIC
#define GLEW_NO_GLU
#include <GL/glew.h>
#include <GLFW/glfw3.h>
#include <nanovg.h>
#define NANOVG_GL2
#include <nanovg_gl.h>
#include <nanovg_gl_utils.h>
#endif


namespace rack {
/** Handles OS windowing, OpenGL, and NanoVG
*/
namespace window {


// Constructing these directly will load from the disk each time. Use the load() functions to load from disk and cache them as long as the shared_ptr is held.

/** Text font loaded in a particular Window context. */
struct Font {
	NVGcontext* vg;
	int handle = -1;

	~Font();
	/** Don't call this directly but instead use `APP->window->loadFont()` */
	void loadFile(const std::string& filename, NVGcontext* vg);
	/** Use `APP->window->loadFont()` instead. */
	DEPRECATED static std::shared_ptr<Font> load(const std::string& filename);
};


/** Bitmap/raster image loaded in a particular Window context. */
struct Image {
	NVGcontext* vg;
	int handle = -1;

	~Image();
	/** Don't call this directly but instead use `APP->window->loadImage()` */
	void loadFile(const std::string& filename, NVGcontext* vg);
	/** Use `APP->window->loadImage()` instead. */
	DEPRECATED static std::shared_ptr<Image> load(const std::string& filename);
};


/** OS window with OpenGL context. */
struct Window {
	struct Internal;
	Internal* internal;

	GLFWwindow* win = NULL;
	NVGcontext* vg = NULL;
	NVGcontext* fbVg = NULL;
	/** UI scaling ratio */
	float pixelRatio = 1.f;
	/** Ratio between the framebuffer size and the window size reported by the OS.
	This is not equal to pixelRatio in general.
	*/
	float windowRatio = 1.f;
	std::shared_ptr<Font> uiFont;

	PRIVATE Window();
	PRIVATE ~Window();
	math::Vec getSize();
	void setSize(math::Vec size);
	PRIVATE void run();
	PRIVATE void step();
	/** Takes a screenshot of the screen and saves it to a PNG file. */
	PRIVATE void screenshot(const std::string& screenshotPath);
	/** Saves a PNG image of all modules to `screenshotsDir/<plugin slug>/<module slug>.png`.
	Skips screenshot if the file already exists.
	*/
	PRIVATE void screenshotModules(const std::string& screenshotsDir, float zoom = 1.f);
	/** Request Window to be closed after rendering the current frame. */
	void close();
	void cursorLock();
	void cursorUnlock();
	bool isCursorLocked();
	/** Gets the current keyboard mod state
	Don't call this from a Key event. Simply use `e.mods` instead.
	*/
	int getMods();
	void setFullScreen(bool fullScreen);
	bool isFullScreen();
	/** Returns the primary monitor's refresh rate in Hz. */
	double getMonitorRefreshRate();
	/** Returns the timestamp of the beginning of the current frame render process.
	Returns NAN if no frames have begun rendering.
	*/
	double getFrameTime();
	/** Returns the total time in seconds spent rendering the last frame.
	Returns NAN if no frames have ended rendering.
	*/
	double getLastFrameDuration();
	/** Returns the current time remaining in seconds until the frame deadline, according to the frame rate limit. */
	double getFrameDurationRemaining();

	/** Loads and caches a Font from a file path.
	Do not store this reference across screen frames, as the Window may have changed, invalidating the Font.
	Automatically adds fallback fonts such as Japanese, Chinese, and emoji.
	*/
	std::shared_ptr<Font> loadFont(const std::string& filename);
	/** Loads and caches a Font without adding fallback fonts. */
	std::shared_ptr<Font> loadFontWithoutFallbacks(const std::string& filename);
	/** Loads and caches an Image from a file path.
	Do not store this reference across screen frames, as the Window may have changed, invalidating the Image.
	*/
	std::shared_ptr<Image> loadImage(const std::string& filename);
	/** Loads and caches an Svg from a file path.
	Alias for `Svg::load()`.
	*/
	std::shared_ptr<Svg> loadSvg(const std::string& filename) {
		return Svg::load(filename);
	}

	PRIVATE bool& fbDirtyOnSubpixelChange();
	PRIVATE int& fbCount();
};


PRIVATE void init();
PRIVATE void destroy();

#if defined ARCH_WASM
// Browser glue, defined in wasm/src/window_wasm.cpp. isMacPlatform() is declared in widget/event.hpp.
/** Swaps GLFW_MOD_CONTROL and GLFW_MOD_SUPER on Mac so that Cmd acts as RACK_MOD_CTRL. */
PRIVATE int wasmRemapMods(int mods);
/** Records the layout-dependent name of `key` from the keyboard event being dispatched. */
PRIVATE void wasmRecordKeyName(int key);
/** Replacement for glfwGetKeyName(key, 0): last recorded name of a printable key, or NULL. */
PRIVATE const char* wasmGetKeyName(int key);
/** Whether the latest wheel event had ctrlKey set (Ctrl+wheel, or a trackpad pinch). */
PRIVATE bool wasmWheelCtrl();
/** Tells the browser key filter whether Rack consumed (or deferred) the key event being dispatched. */
PRIVATE void wasmSetLastKeyResult(bool consumed, bool deferred);
/** Text to write to the system clipboard in the copy/cut event following the current keydown. */
PRIVATE void wasmSetClipboardPending(const char* text);
PRIVATE void wasmInitWindow(GLFWwindow* win);
/** Per-frame checks before glfwPollEvents() (devicePixelRatio changes) */
PRIVATE void wasmPollEvents();
PRIVATE void wasmSetFullScreen(bool fullScreen);
PRIVATE bool wasmIsFullScreen();
/** Delivers files dropped on the page (already written to the file system) to Rack as a drop at window position
(x, y) in CSS pixels, like the GLFW drop callback on desktop. Defined in src/window/Window.cpp. */
PRIVATE void wasmDrop(double x, double y, int count, const char** paths);
#endif


} // namespace window
} // namespace rack
