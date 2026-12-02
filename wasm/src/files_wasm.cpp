// Browser file handling for the wasm build (WP4). See wasm/include/wasm/files.hpp and wasm/js/library_files.js.
#include <map>

#include <emscripten.h>

#include <osdialog.h>

#include <wasm/files.hpp>
#include <common.hpp>
#include <asset.hpp>
#include <system.hpp>
#include <string.hpp>
#include <settings.hpp>
#include <context.hpp>
#include <patch.hpp>
#include <history.hpp>
#include <window/Window.hpp>
#include <widget/event.hpp>


// Implemented in wasm/js/library_files.js
extern "C" {
void rack_files_open(int id, const char* accept);
void rack_files_pick_color(int id, int r, int g, int b);
void rack_files_download(const char* path);
void rack_files_request_sync();
void rack_files_persist_now();
void rack_files_reload();
}


namespace rack {
namespace wasm {


// Pending callbacks, only touched on the main thread
static int nextId = 1;
static std::map<int, std::function<void(const std::string&)>> openCallbacks;
static std::map<int, std::pair<NVGcolor, std::function<void(NVGcolor)>>> colorCallbacks;


void openFileAsync(const std::string& accept, std::function<void(const std::string& path)> callback) {
	int id = nextId++;
	openCallbacks[id] = callback;
	INFO("Opening file chooser (%s)", accept.c_str());
	rack_files_open(id, accept.c_str());
}


void pickColorAsync(NVGcolor color, std::function<void(NVGcolor color)> callback) {
	// Only one colour input exists at a time, so a previous pending request can never complete
	colorCallbacks.clear();
	int id = nextId++;
	colorCallbacks[id] = std::make_pair(color, callback);
	rack_files_pick_color(id, int(color.r * 255.f + 0.5f), int(color.g * 255.f + 0.5f), int(color.b * 255.f + 0.5f));
}


void offerDownload(const std::string& path) {
	if (!system::isFile(path)) {
		WARN("Cannot download %s: not a file", path.c_str());
		return;
	}
	rack_files_download(path.c_str());
}


std::string acceptFromFilters(const osdialog_filters* filters) {
	std::string accept;
	for (const osdialog_filters* f = filters; f; f = f->next) {
		for (const osdialog_filter_patterns* p = f->patterns; p; p = p->next) {
			if (!p->pattern || std::string(p->pattern) == "*")
				continue;
			if (!accept.empty())
				accept += ",";
			accept += std::string(".") + p->pattern;
		}
	}
	return accept;
}


std::string exportDir() {
	return "/tmp/export";
}


bool isUserPath(const std::string& path) {
	std::string prefix = asset::userDir + "/";
	return path.size() > prefix.size() && path.compare(0, prefix.size(), prefix) == 0;
}


std::string importFile(const std::string& path, const std::string& dir) {
	if (isUserPath(path))
		return path;
	try {
		std::vector<uint8_t> data = system::readFile(path);
		system::createDirectories(dir);
		std::string stem = system::getStem(path);
		std::string ext = system::getExtension(path);
		for (int i = 1; i < 1000; i++) {
			std::string name = (i == 1) ? (stem + ext) : string::f("%s (%d)%s", stem.c_str(), i, ext.c_str());
			std::string dest = system::join(dir, name);
			if (!system::exists(dest)) {
				system::writeFile(dest, data);
				INFO("Imported %s as %s", path.c_str(), dest.c_str());
				return dest;
			}
			if (system::isFile(dest) && system::readFile(dest) == data) {
				INFO("Imported %s: identical to %s", path.c_str(), dest.c_str());
				return dest;
			}
		}
	}
	catch (Exception& e) {
		WARN("Could not import %s into %s: %s", path.c_str(), dir.c_str(), e.what());
	}
	return "";
}


void requestSync() {
	rack_files_request_sync();
}


static void saveState() {
	if (!APP || !APP->patch)
		return;
	try {
		// Same as the periodic autosave in Scene::step()
		APP->patch->saveAutosave();
		settings::save();
	}
	catch (std::exception& e) {
		WARN("Could not save state: %s", e.what());
	}
}


void flush() {
	saveState();
	rack_files_persist_now();
}


void reloadPage() {
	// The JS side calls rack_wasm_flush_files() before reloading
	rack_files_reload();
}


} // namespace wasm
} // namespace rack


using namespace rack;


extern "C" {


EMSCRIPTEN_KEEPALIVE void rack_wasm_file_opened(int id, const char* path) {
	auto it = wasm::openCallbacks.find(id);
	if (it == wasm::openCallbacks.end())
		return;
	std::function<void(const std::string&)> callback = it->second;
	wasm::openCallbacks.erase(it);
	if (!path)
		return;
	try {
		callback(path);
	}
	catch (std::exception& e) {
		WARN("File open callback failed: %s", e.what());
	}
}


EMSCRIPTEN_KEEPALIVE void rack_wasm_color_picked(int id, int r, int g, int b) {
	auto it = wasm::colorCallbacks.find(id);
	if (it == wasm::colorCallbacks.end())
		return;
	NVGcolor color = it->second.first;
	std::function<void(NVGcolor)> callback = it->second.second;
	wasm::colorCallbacks.erase(it);
	color = nvgRGBAf(r / 255.f, g / 255.f, b / 255.f, color.a);
	try {
		callback(color);
	}
	catch (std::exception& e) {
		WARN("Colour callback failed: %s", e.what());
	}
}


/** Files dropped on the page. `x`, `y` are CSS pixels relative to the canvas, `paths` is newline-separated. */
EMSCRIPTEN_KEEPALIVE void rack_wasm_drop(double x, double y, const char* paths) {
	if (!APP || !APP->event || !APP->window || !paths)
		return;
	std::vector<std::string> pathsVec = string::split(paths, "\n");
	if (pathsVec.empty())
		return;
	// Same conversion as cursorPosCallback() in src/window/Window.cpp (GLFW window coordinates are CSS pixels)
	float ratio = APP->window->pixelRatio / APP->window->windowRatio;
	math::Vec pos = (math::Vec(x, y) / ratio).round();
	try {
		APP->event->handleDrop(pos, pathsVec);
	}
	catch (std::exception& e) {
		WARN("Drop failed: %s", e.what());
	}
}


EMSCRIPTEN_KEEPALIVE void rack_wasm_flush_files() {
	wasm::saveState();
}


EMSCRIPTEN_KEEPALIVE int rack_wasm_is_unsaved() {
	if (!APP || !APP->history)
		return 0;
	return !APP->history->isSaved();
}


} // extern "C"
