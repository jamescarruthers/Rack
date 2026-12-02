#pragma once
// Build configuration that the visitor sees: the app name, whether VCV's branding is shown, and the source code
// link. Set by wasm/Makefile (APP_NAME, SOURCE_URL, HIDDEN_PLUGINS; see wasm/README.md, "Branding") and compiled
// into wasm/src/branding.cpp only, so changing them rebuilds one file.
#include <string>


namespace rack {
namespace wasm {


/** Name shown in the window (page) title and the menu bar. "VCV Rack" unless the build sets APP_NAME. */
std::string appName();

/** True for the default build (APP_NAME "VCV Rack"). False when the build has its own name: then nothing shows
VCV's name, logo or links (Help menu links, tips). */
bool isBranded();

/** Where the source code of this build is published (GPLv3), or "" if the build does not say. Shown as
Help > Source code. */
std::string sourceUrl();

/** HIDDEN_PLUGINS as compiled in: comma-separated slugs or Plugin:Model entries (the value of
RACK_WASM_HIDDEN_PLUGINS, see wasm/src/hidden.cpp). */
std::string hiddenPluginsSpec();


} // namespace wasm
} // namespace rack
