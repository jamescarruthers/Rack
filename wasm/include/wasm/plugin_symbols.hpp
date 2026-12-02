/* Force-included (-include wasm/plugin_symbols.hpp) before every C++ source file of a statically linked plugin.
See wasm/plugins.mk.

Every Rack plugin defines the same global symbols: init(), pluginInstance and optionally destroy(),
settingsToJson() and settingsFromJson(). Linked into one binary they would clash, so this header gives each one
a per-plugin symbol name with an asm label on its *first* declaration. The plugin's own declarations and
definitions that follow (from <plugin/callbacks.hpp> and the plugin's plugin.hpp/plugin.cpp) inherit the label.

Unlike -Dinit=init_<id>, this renames only these global symbols. Identifiers called `init` elsewhere (member
functions, rack::random::init(), rack::string::init(), locals) keep their names, so calls from the plugin into
libRack still link.

RACK_WASM_PLUGIN_ID is the plugin slug with characters not allowed in C identifiers replaced by `_`.
wasm/src/plugin_static.cpp refers to the same names: init_<id>, destroy_<id>, settingsToJson_<id>,
settingsFromJson_<id>, pluginInstance_<id>.
*/
#pragma once

#if !defined RACK_WASM_PLUGIN_ID
	#error "RACK_WASM_PLUGIN_ID must be defined"
#endif

#define RACK_WASM_PLUGIN_STR2(x) #x
#define RACK_WASM_PLUGIN_STR(x) RACK_WASM_PLUGIN_STR2(x)
#define RACK_WASM_PLUGIN_SYMBOL(name) RACK_WASM_PLUGIN_STR(name) "_" RACK_WASM_PLUGIN_STR(RACK_WASM_PLUGIN_ID)

namespace rack {
namespace plugin {
struct Plugin;
} // namespace plugin
} // namespace rack

struct json_t;
typedef struct json_t json_t;

extern "C" void init(rack::plugin::Plugin* plugin) __asm__(RACK_WASM_PLUGIN_SYMBOL(init));
extern "C" void destroy() __asm__(RACK_WASM_PLUGIN_SYMBOL(destroy));
extern "C" json_t* settingsToJson() __asm__(RACK_WASM_PLUGIN_SYMBOL(settingsToJson));
extern "C" void settingsFromJson(json_t* rootJ) __asm__(RACK_WASM_PLUGIN_SYMBOL(settingsFromJson));
extern rack::plugin::Plugin* pluginInstance __asm__(RACK_WASM_PLUGIN_SYMBOL(pluginInstance));
