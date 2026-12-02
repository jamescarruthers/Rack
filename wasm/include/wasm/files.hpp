#pragma once
// Browser file handling for the wasm build (WP4): asynchronous file open, downloads, persistence of the
// IndexedDB-backed user directory. Implemented in wasm/src/files_wasm.cpp and wasm/js/library_files.js.
//
// Semantics on the web (see also the comments at the ARCH_WASM call sites):
// - asset::userDir ("/user") is an IDBFS mount, loaded before main() and persisted automatically
//   (debounced) after any file in it is closed, renamed or removed, and synchronously on page hide.
// - "Save as" stores the patch under <user>/patches/ and downloads a copy. "Save" writes to the stored
//   path again (no download). "Save a copy" only downloads.
// - Files opened with the file chooser or dropped on the canvas are written to /tmp/upload/ and
//   /tmp/drop/; opened patches are then imported into <user>/patches/ so Save, Revert and Open Recent work.
#include <functional>
#include <string>

#include <color.hpp>


struct osdialog_filters;


namespace rack {
namespace wasm {


/** Shows the browser's file chooser. `accept` is a comma-separated list of extensions such as ".vcv".
When the user picks a file, it is copied into /tmp/upload/ and `callback` is called with its path on the
main thread, from a later browser event (never from inside this call). Nothing is called on cancel.
*/
void openFileAsync(const std::string& accept, std::function<void(const std::string& path)> callback);

/** Converts osdialog filters ("WAV:wav,aif") to an `accept` list for openFileAsync() (".wav,.aif"). */
std::string acceptFromFilters(const osdialog_filters* filters);

/** Shows the browser's colour picker. `callback` is called on the main thread if a colour is chosen.
The alpha channel of `color` is kept.
*/
void pickColorAsync(NVGcolor color, std::function<void(NVGcolor color)> callback);

/** Offers the file at `path` to the user as a browser download named after its filename.
Files under /tmp/export/ are deleted after they were read.
*/
void offerDownload(const std::string& path);

/** Directory for files that are only downloaded, never stored: "/tmp/export". */
std::string exportDir();

/** Whether `path` is inside the persistent user directory. */
bool isUserPath(const std::string& path);

/** If `path` is outside the user directory, copies it into `dir` (created if needed) and returns the
new path. An identical file already in `dir` is reused; otherwise a free name "stem (n).ext" is chosen.
Paths already in the user directory are returned unchanged. Returns "" on failure.
*/
std::string importFile(const std::string& path, const std::string& dir);

/** Requests a debounced write of the user directory to IndexedDB. Writes to /user already request this
automatically, so callers rarely need it.
*/
void requestSync();

/** Saves the autosave patch and settings, then writes the user directory to IndexedDB immediately. */
void flush();

/** Flushes, then reloads the page (the web meaning of "restart Rack"). */
void reloadPage();


} // namespace wasm
} // namespace rack
