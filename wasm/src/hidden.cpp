// Hidden modules for the wasm build. See wasm/include/wasm/hidden.hpp.
#include <map>
#include <set>
#include <utility>
#include <vector>

#include <wasm/hidden.hpp>
#include <common.hpp>
#include <string.hpp>
#include <logger.hpp>
#include <color.hpp>
#include <context.hpp>
#include <history.hpp>
#include <plugin/Model.hpp>
#include <plugin/Plugin.hpp>
#include <engine/Engine.hpp>
#include <engine/Module.hpp>
#include <engine/Cable.hpp>


namespace rack {
namespace wasm {


#if defined RACK_WASM_HIDDEN_PLUGINS
static const char* const HIDDEN_SPEC = RACK_WASM_HIDDEN_PLUGINS;
#else
static const char* const HIDDEN_SPEC = "";
#endif


struct Spec {
	/** Plugins whose models are all hidden */
	std::set<std::string> plugins;
	/** (plugin, model) pairs */
	std::set<std::pair<std::string, std::string>> models;

	bool empty() const {
		return plugins.empty() && models.empty();
	}
	bool hides(const std::string& pluginSlug, const std::string& modelSlug) const {
		if (plugins.count(pluginSlug))
			return true;
		return models.count(std::make_pair(pluginSlug, modelSlug)) > 0;
	}
};


static Spec parseSpec(const std::string& spec) {
	Spec s;
	for (std::string entry : string::split(spec, ",")) {
		entry = string::trim(entry);
		if (entry.empty())
			continue;
		size_t colon = entry.find(':');
		if (colon == std::string::npos) {
			s.plugins.insert(entry);
		}
		else {
			std::string pluginSlug = string::trim(entry.substr(0, colon));
			std::string modelSlug = string::trim(entry.substr(colon + 1));
			if (pluginSlug.empty() || modelSlug.empty())
				continue;
			s.models.insert(std::make_pair(pluginSlug, modelSlug));
		}
	}
	return s;
}


static const Spec& getSpec() {
	// Parsed on first use (after the logger is initialized), on the main thread
	static const Spec spec = []() {
		Spec s = parseSpec(HIDDEN_SPEC);
		if (!s.empty())
			INFO("Hidden modules: %s", HIDDEN_SPEC);
		return s;
	}();
	return spec;
}


bool hasHidden() {
	return !getSpec().empty();
}


bool isHidden(const std::string& pluginSlug, const std::string& modelSlug) {
	return getSpec().hides(pluginSlug, modelSlug);
}


bool isHidden(const plugin::Model* model) {
	if (!model || !model->plugin)
		return false;
	const Spec& spec = getSpec();
	if (spec.empty())
		return false;
	return spec.hides(model->plugin->slug, model->slug);
}


bool isHidden(const engine::Module* module) {
	return module && isHidden(module->model);
}


bool isHidden(const engine::Cable* cable) {
	return cable && (isHidden(cable->inputModule) || isHidden(cable->outputModule));
}


bool isHidden(const plugin::Plugin* plugin) {
	if (!plugin || plugin->models.empty() || !hasHidden())
		return false;
	for (plugin::Model* model : plugin->models) {
		if (!isHidden(model))
			return false;
	}
	return true;
}


bool specHides(const std::string& spec, const std::string& pluginSlug, const std::string& modelSlug) {
	return parseSpec(spec).hides(pluginSlug, modelSlug);
}


// App-side state of hidden modules and cables

static std::map<int64_t, json_t*> modulePositions;
static std::map<int64_t, std::string> cableColors;


void setModulePos(int64_t moduleId, json_t* posJ) {
	auto it = modulePositions.find(moduleId);
	if (it != modulePositions.end()) {
		json_decref(it->second);
		modulePositions.erase(it);
	}
	if (posJ)
		modulePositions[moduleId] = json_deep_copy(posJ);
}


json_t* getModulePos(int64_t moduleId) {
	auto it = modulePositions.find(moduleId);
	if (it == modulePositions.end())
		return NULL;
	return it->second;
}


void setCableColor(int64_t cableId, const std::string& color) {
	if (color.empty())
		cableColors.erase(cableId);
	else
		cableColors[cableId] = color;
}


std::string getCableColor(int64_t cableId) {
	auto it = cableColors.find(cableId);
	if (it == cableColors.end())
		return "";
	return it->second;
}


void clearData() {
	for (auto& pair : modulePositions)
		json_decref(pair.second);
	modulePositions.clear();
	cableColors.clear();
}


static void removeCables(engine::Module* module, int inputId, history::ComplexAction* complexAction) {
	if (!module || !hasHidden() || !APP || !APP->engine)
		return;
	for (int64_t cableId : APP->engine->getCableIds()) {
		engine::Cable* cable = APP->engine->getCable(cableId);
		if (!cable || !isHidden(cable))
			continue;
		if (inputId >= 0) {
			if (!(cable->inputModule == module && cable->inputId == inputId))
				continue;
		}
		else {
			if (!(cable->inputModule == module || cable->outputModule == module))
				continue;
		}

		std::string color = getCableColor(cable->id);
		if (complexAction) {
			// history::CableRemove of a cable without a CableWidget (src/history.cpp handles those, ARCH_WASM)
			history::CableRemove* h = new history::CableRemove;
			h->cableId = cable->id;
			h->inputModuleId = cable->inputModule->id;
			h->inputId = cable->inputId;
			h->outputModuleId = cable->outputModule->id;
			h->outputId = cable->outputId;
			if (!color.empty())
				h->color = color::fromHexString(color);
			complexAction->push(h);
		}
		INFO("Removing hidden cable %lld (module %lld output %d -> module %lld input %d)", (long long) cable->id, (long long) cable->outputModule->id, cable->outputId, (long long) cable->inputModule->id, cable->inputId);
		setCableColor(cable->id, "");
		APP->engine->removeCable(cable);
		delete cable;
	}
}


void removeHiddenCables(engine::Module* module, history::ComplexAction* complexAction) {
	removeCables(module, -1, complexAction);
}


void removeHiddenInputCables(engine::Module* module, int inputId, history::ComplexAction* complexAction) {
	if (inputId < 0)
		return;
	removeCables(module, inputId, complexAction);
}


} // namespace wasm
} // namespace rack
