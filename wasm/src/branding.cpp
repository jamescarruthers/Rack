// Values set by wasm/Makefile (APP_NAME, SOURCE_URL, HIDDEN_PLUGINS) for this file only, see wasm/include/wasm/branding.hpp.
#include <common.hpp>
#include <wasm/branding.hpp>

#ifndef RACK_WASM_APP_NAME
	#define RACK_WASM_APP_NAME "VCV Rack"
#endif
#ifndef RACK_WASM_BRANDED
	#define RACK_WASM_BRANDED 1
#endif
#ifndef RACK_WASM_SOURCE_URL
	#define RACK_WASM_SOURCE_URL ""
#endif
#ifndef RACK_WASM_HIDDEN_PLUGINS
	#define RACK_WASM_HIDDEN_PLUGINS ""
#endif


namespace rack {
namespace wasm {


std::string appName() {
	return RACK_WASM_APP_NAME;
}


bool isBranded() {
	return RACK_WASM_BRANDED;
}


std::string sourceUrl() {
	return RACK_WASM_SOURCE_URL;
}


std::string hiddenPluginsSpec() {
	return RACK_WASM_HIDDEN_PLUGINS;
}


} // namespace wasm
} // namespace rack
