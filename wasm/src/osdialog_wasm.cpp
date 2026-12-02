// osdialog backend for the wasm build (dep/osdialog/osdialog.c provides the filter helpers).
//
// - osdialog_message: alert() for OK, confirm() for OK/Cancel and Yes/No. Synchronous.
// - osdialog_prompt: prompt(). Synchronous.
// - osdialog_file(OSDIALOG_SAVE): prompt() for a file name. Returns a path in the given directory if it is
//   inside the persistent user directory (asking before replacing an existing file), otherwise in
//   /tmp/export/. Rack's call sites then write the file and call wasm::offerDownload(path). For code that does
//   not (plugins written for the desktop), the JS side downloads whatever file is written into that directory
//   right after the answer (RackFiles.watchSave in wasm/js/library_files.js).
// - osdialog_file(OSDIALOG_OPEN/OPEN_DIR) and osdialog_color_picker cannot be synchronous in a browser;
//   they answer "cancelled". Rack's call sites use wasm::openFileAsync() and wasm::pickColorAsync() instead;
//   plugins need a small build-time patch to do the same (see wasm/patches/). Unpatched plugins get an alert
//   saying so instead of a dialog that silently does nothing.
#include <osdialog.h>

#include <common.hpp>
#include <system.hpp>
#include <string.hpp>
#include <wasm/files.hpp>


// Implemented in wasm/js/library_files.js (proxied to the main browser thread)
extern "C" {
int rack_dialog_message(int level, int buttons, const char* message);
char* rack_dialog_prompt(const char* message, const char* text);
void rack_files_watch_save(const char* dir);
}


using namespace rack;


extern "C" {


int osdialog_message(osdialog_message_level level, osdialog_message_buttons buttons, const char* message) {
	return rack_dialog_message(level, buttons, message ? message : "");
}


char* osdialog_prompt(osdialog_message_level level, const char* message, const char* text) {
	return rack_dialog_prompt(message ? message : "", text ? text : "");
}


static std::string sanitizeFilename(std::string name) {
	name = string::trim(name);
	for (char& c : name) {
		if (c == '/' || c == '\\' || c == '\0')
			c = '_';
	}
	if (name == "." || name == "..")
		return "";
	return name;
}


char* osdialog_file(osdialog_file_action action, const char* path, const char* filename, osdialog_filters* filters) {
	if (action != OSDIALOG_SAVE) {
		WARN("osdialog_file(OPEN) cannot be synchronous in the browser; use wasm::openFileAsync()");
		rack_dialog_message(OSDIALOG_INFO, OSDIALOG_OK,
			"This menu item opens a file dialog that the web version cannot show. "
			"If the module accepts files dropped onto it, drag the file from your computer onto the module instead.");
		return NULL;
	}

	std::string dir = (path && wasm::isUserPath(std::string(path) + "/")) ? std::string(path) : wasm::exportDir();
	bool stored = wasm::isUserPath(dir + "/");

	// Single-extension filters (all of Rack's) determine the extension
	std::string ext;
	if (filters && !filters->next && filters->patterns && !filters->patterns->next && filters->patterns->pattern)
		ext = std::string(".") + filters->patterns->pattern;

	std::string message = stored ? "Save as (kept in the browser's storage and downloaded):" : "Save as (downloaded):";
	char* nameC = rack_dialog_prompt(message.c_str(), filename ? filename : "Untitled");
	if (!nameC)
		return NULL;
	std::string name = sanitizeFilename(nameC);
	std::free(nameC);
	if (name.empty())
		return NULL;
	if (!ext.empty() && system::getExtension(name) != ext)
		name += ext;

	std::string result = system::join(dir, name);
	if (stored && system::exists(result)) {
		std::string question = string::f("\"%s\" already exists in the browser's storage. Replace it?", name.c_str());
		if (!osdialog_message(OSDIALOG_WARNING, OSDIALOG_OK_CANCEL, question.c_str()))
			return NULL;
	}
	system::createDirectories(dir);
	// Download what the caller writes there, unless it calls wasm::offerDownload() itself
	rack_files_watch_save(dir.c_str());
	return osdialog_strdup(result.c_str());
}


int osdialog_color_picker(osdialog_color* color, int opacity) {
	WARN("osdialog_color_picker cannot be synchronous in the browser; use wasm::pickColorAsync()");
	return 0;
}


} // extern "C"
