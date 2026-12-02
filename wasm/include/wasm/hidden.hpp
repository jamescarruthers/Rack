#pragma once
// Hidden modules for the wasm build. Implemented in wasm/src/hidden.cpp.
//
// A build can hide models whose panel graphics must not be shipped (e.g. VCV's Core and Fundamental, whose visual
// design is CC BY-NC-ND) while their GPL code still runs. The compile-time string macro RACK_WASM_HIDDEN_PLUGINS is
// a comma-separated list of entries, each a plugin slug (all its models) or "Plugin:Model", e.g. "Core,Fundamental"
// or "Core,Fundamental:VCO". Undefined or empty: nothing is hidden and every function below is a no-op / false.
//
// Semantics
// - A hidden module is an engine::Module of a hidden model. It is created, processed, saved and loaded with the
//   patch like any module, but it never gets a ModuleWidget, so its panel SVGs are never loaded. Its "pos" in the
//   patch is kept as loaded (see setModulePos()).
// - A hidden cable is an engine::Cable with a hidden module at either end. It carries signal but has no
//   CableWidget. Its "color" is kept as loaded.
// - The module browser does not list hidden models; pasted or loaded selections skip them.
// - The visitor cannot see, select, move or remove hidden modules. Hidden cables are removed only when
//   - a visible cable is plugged into a visible input that has hidden cables: the visible cable replaces them
//     (undo of that plug restores them; unplugging the visible cable later does not),
//   - the visible module at their other end is deleted (undo restores them),
//   - the whole patch is cleared or replaced (File > New / Open / Revert).
//   "Disconnect cables" on a module or selection, and "Clear cables", leave hidden cables alone.
// - "Duplicate with cables" copies only visible cables.
#include <cstdint>
#include <string>

#include <jansson.h>


namespace rack {
namespace plugin {
struct Model;
struct Plugin;
} // namespace plugin
namespace engine {
struct Module;
struct Cable;
} // namespace engine
namespace history {
struct ComplexAction;
} // namespace history


namespace wasm {


/** True if this build hides any model. */
bool hasHidden();
bool isHidden(const std::string& pluginSlug, const std::string& modelSlug);
bool isHidden(const plugin::Model* model);
bool isHidden(const engine::Module* module);
/** True if either end of the cable is a hidden module. */
bool isHidden(const engine::Cable* cable);
/** True if every model of the plugin is hidden (and it has at least one). */
bool isHidden(const plugin::Plugin* plugin);
/** Whether `spec` (same syntax as RACK_WASM_HIDDEN_PLUGINS) hides pluginSlug/modelSlug. For tests. */
bool specHides(const std::string& spec, const std::string& pluginSlug, const std::string& modelSlug);

/** App-side state of hidden modules and cables, which a ModuleWidget/CableWidget would hold for visible ones.
Only used on the main thread. Keyed by module/cable ID; cleared by clearData() when the rack is cleared. */
void setModulePos(int64_t moduleId, json_t* posJ);
/** Borrowed reference, or NULL. */
json_t* getModulePos(int64_t moduleId);
/** `color` is a hex string as in the patch ("#ffb437"); "" to forget. */
void setCableColor(int64_t cableId, const std::string& color);
std::string getCableColor(int64_t cableId);
void clearData();

/** Removes the hidden cables attached to any port of `module` from the engine and deletes them.
If `complexAction` is given, a history::CableRemove for each is pushed so undo restores them. */
void removeHiddenCables(engine::Module* module, history::ComplexAction* complexAction = NULL);
/** Same, only for hidden cables plugged into input `inputId` of `module`. */
void removeHiddenInputCables(engine::Module* module, int inputId, history::ComplexAction* complexAction = NULL);


} // namespace wasm
} // namespace rack
