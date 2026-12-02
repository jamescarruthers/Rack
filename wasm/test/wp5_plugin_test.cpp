// Test-only exports for the WP5 per-model check (wasm/test/wp5_models.mjs).
// Linked only with `make -C wasm WASM_TEST=1` (see wasm/plugins.mk).
//
// The page drives the check from JavaScript, one model at a time, so that real frames are drawn between steps:
//   Module._rack_wasm_test_plugins()      -> static plugin table with loaded state and which optional callbacks are set
//   Module._rack_wasm_test_model_count()  -> number of models of all loaded plugins (Core included)
//   Module._rack_wasm_test_add(i)         -> builds a browser-style preview widget (module NULL), steps and deletes it,
//                                           then creates the Module and ModuleWidget, adds both to the engine and rack,
//                                           scrolls the rack to it, serializes it and builds its context menu
//   (wait for animation frames: the rack draws the widget, its framebuffers render the SVGs. Rack renders only
//    as many framebuffers per frame as the frame time allows, so wait until rack_wasm_test_pending() is 0)
//   Module._rack_wasm_test_pending()      -> framebuffers of the current widget not rendered yet
//   Module._rack_wasm_test_remove()       -> counts rendered framebuffers, removes the module and deletes it
// Each call stores a JSON result in globalThis.rackTestResult. Log lines between "WP5TEST begin" and
// "WP5TEST end" belong to that model.
#include <rack.hpp>
#include <wasm/plugin_static.hpp>
#include <emscripten.h>


using namespace rack;


static std::vector<plugin::Model*> allModels() {
	std::vector<plugin::Model*> models;
	for (plugin::Plugin* p : plugin::plugins) {
		for (plugin::Model* m : p->models)
			models.push_back(m);
	}
	return models;
}


static void setResult(json_t* resultJ) {
	char* s = json_dumps(resultJ, JSON_COMPACT);
	EM_ASM({globalThis.rackTestResult = JSON.parse(UTF8ToString($0));}, s);
	free(s);
	json_decref(resultJ);
}


static void countFramebuffers(widget::Widget* w, int& total, int& rendered) {
	if (auto fb = dynamic_cast<widget::FramebufferWidget*>(w)) {
		total++;
		if (fb->getFramebuffer())
			rendered++;
	}
	for (widget::Widget* child : w->children)
		countFramebuffers(child, total, rendered);
}


static app::ModuleWidget* currentWidget = NULL;
static std::string currentName;


extern "C" {


/** Sets the result to the static plugin table: which optional callbacks resolved to non-NULL. */
EMSCRIPTEN_KEEPALIVE
void rack_wasm_test_plugins() {
	json_t* resultJ = json_array();
	for (const wasm::StaticPlugin* sp = wasm::staticPlugins; sp->slug; sp++) {
		json_array_append_new(resultJ, json_pack("{s:s, s:b, s:b, s:b, s:b, s:b}",
			"slug", sp->slug,
			"loaded", plugin::getPlugin(sp->slug) != NULL,
			"init", sp->init != NULL,
			"destroy", sp->destroy != NULL,
			"settingsToJson", sp->settingsToJson != NULL,
			"settingsFromJson", sp->settingsFromJson != NULL));
	}
	setResult(resultJ);
}


EMSCRIPTEN_KEEPALIVE
int rack_wasm_test_model_count() {
	return allModels().size();
}


EMSCRIPTEN_KEEPALIVE
void rack_wasm_test_add(int index) {
	json_t* resultJ = json_object();
	std::vector<plugin::Model*> models = allModels();
	if (index < 0 || index >= (int) models.size()) {
		json_object_set_new(resultJ, "error", json_string("index out of range"));
		setResult(resultJ);
		return;
	}
	plugin::Model* model = models[index];
	currentName = model->plugin->slug + "/" + model->slug;
	json_object_set_new(resultJ, "model", json_string(currentName.c_str()));
	INFO("WP5TEST begin %s", currentName.c_str());

	std::string stage;
	try {
		// Module browser preview: widget without a module
		stage = "preview";
		app::ModuleWidget* preview = model->createModuleWidget(NULL);
		preview->step();
		delete preview;

		// Module and widget, as the browser adds them
		stage = "createModule";
		engine::Module* module = model->createModule();
		APP->engine->addModule(module);
		stage = "createModuleWidget";
		app::ModuleWidget* mw = model->createModuleWidget(module);
		currentWidget = mw;

		// Place it at the top-left of the view and scroll the rack there so the next frames draw it
		stage = "addModule";
		app::RackScrollWidget* rackScroll = APP->scene->rackScroll;
		float zoom = rackScroll->getZoom();
		math::Vec viewPos = rackScroll->offset.div(zoom).plus(math::Vec(30, 30));
		APP->scene->rack->setModulePosNearest(mw, viewPos);
		APP->scene->rack->addModule(mw);
		rackScroll->offset = mw->box.pos.mult(zoom).minus(math::Vec(30, 30));

		stage = "toJson";
		json_t* moduleJ = mw->toJson();
		json_decref(moduleJ);

		stage = "contextMenu";
		ui::Menu* menu = new ui::Menu;
		mw->appendContextMenu(menu);
		json_object_set_new(resultJ, "menuItems", json_integer(menu->children.size()));
		delete menu;

		json_object_set_new(resultJ, "size", json_pack("[f, f]", mw->box.size.x, mw->box.size.y));
		json_object_set_new(resultJ, "ok", json_true());
	}
	catch (std::exception& e) {
		json_object_set_new(resultJ, "ok", json_false());
		json_object_set_new(resultJ, "error", json_sprintf("%s: %s", stage.c_str(), e.what()));
		WARN("WP5TEST exception in %s at %s: %s", currentName.c_str(), stage.c_str(), e.what());
	}
	setResult(resultJ);
}


/** Returns the number of framebuffers of the current module widget that have not been rendered yet (-1 if none). */
EMSCRIPTEN_KEEPALIVE
int rack_wasm_test_pending() {
	if (!currentWidget)
		return -1;
	int total = 0, rendered = 0;
	countFramebuffers(currentWidget, total, rendered);
	return total - rendered;
}


EMSCRIPTEN_KEEPALIVE
void rack_wasm_test_remove() {
	json_t* resultJ = json_object();
	json_object_set_new(resultJ, "model", json_string(currentName.c_str()));
	if (currentWidget) {
		int total = 0, rendered = 0;
		countFramebuffers(currentWidget, total, rendered);
		json_object_set_new(resultJ, "framebuffers", json_integer(total));
		json_object_set_new(resultJ, "framebuffersRendered", json_integer(rendered));
		try {
			APP->scene->rack->removeModule(currentWidget);
			// Deleting the ModuleWidget removes its Module from the engine and deletes it
			delete currentWidget;
			json_object_set_new(resultJ, "ok", json_true());
		}
		catch (std::exception& e) {
			json_object_set_new(resultJ, "ok", json_false());
			json_object_set_new(resultJ, "error", json_sprintf("remove: %s", e.what()));
		}
		currentWidget = NULL;
	}
	INFO("WP5TEST end %s", currentName.c_str());
	setResult(resultJ);
}


} // extern "C"
