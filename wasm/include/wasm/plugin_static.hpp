#pragma once
#include <plugin/Plugin.hpp>
#include <jansson.h>


namespace rack {
namespace wasm {


/** A plugin linked statically into the wasm binary (there is no dlopen).
plugin::init() loads each entry from asset::system("plugins/<slug>"), i.e. /rack/plugins/<slug>/plugin.json,
and calls `init` in place of the dlsym'd init() symbol. The optional callbacks are NULL if the plugin does not
define them. src/plugin.cpp stores a pointer to the entry in Plugin::handle and its getSymbol() reads these
fields by name.
*/
struct StaticPlugin {
	const char* slug;
	void (*init)(plugin::Plugin* plugin);
	void (*destroy)();
	json_t* (*settingsToJson)();
	void (*settingsFromJson)(json_t* rootJ);
};


/** Table terminated by an entry with slug == NULL. Core is not listed here; it is always loaded first.
Defined in wasm/src/plugin_static.cpp from the plugin list in wasm/plugins.mk.
*/
extern const StaticPlugin staticPlugins[];

/** Returns the StaticPlugin field named `name` ("init", "destroy", "settingsToJson", "settingsFromJson") or NULL. */
void* getStaticPluginSymbol(const StaticPlugin* staticPlugin, const char* name);


} // namespace wasm
} // namespace rack
