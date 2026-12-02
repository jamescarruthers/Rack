// Test-only hooks for wasm/test/hidden.mjs (hidden modules, wasm/include/wasm/hidden.hpp). Compiled in only with
// `make WASM_TEST=1` (see wasm/Makefile).
//
// The test writes a command line to /tmp/hidden_cmd with FS.writeFile(), calls _rack_hidden_test_call(), and reads
// the JSON result from /tmp/hidden_out. Actions call the same functions as the corresponding menu items or keys.
#if defined RACK_WASM_TEST

#include <cstring>
#include <sstream>
#include <typeinfo>

#include <emscripten.h>
#include <jansson.h>

#include <common.hpp>
#include <context.hpp>
#include <system.hpp>
#include <patch.hpp>
#include <history.hpp>
#include <plugin.hpp>
#include <engine/Engine.hpp>
#include <engine/Module.hpp>
#include <engine/Cable.hpp>
#include <app/Scene.hpp>
#include <app/RackWidget.hpp>
#include <app/ModuleWidget.hpp>
#include <app/CableWidget.hpp>
#include <app/PortWidget.hpp>
#include <wasm/hidden.hpp>


using namespace rack;


static json_t* stateJson() {
	json_t* rootJ = json_object();
	app::RackWidget* rack = APP->scene->rack;

	json_t* widgetsJ = json_array();
	for (app::ModuleWidget* mw : rack->getModules()) {
		json_t* wJ = json_object();
		json_object_set_new(wJ, "id", json_integer(mw->getModule()->id));
		json_object_set_new(wJ, "plugin", json_string(mw->model->plugin->slug.c_str()));
		json_object_set_new(wJ, "model", json_string(mw->model->slug.c_str()));
		json_array_append_new(widgetsJ, wJ);
	}
	json_object_set_new(rootJ, "widgets", widgetsJ);
	json_object_set_new(rootJ, "cableWidgets", json_integer(rack->getCables().size()));

	json_t* modulesJ = json_array();
	for (int64_t id : APP->engine->getModuleIds()) {
		engine::Module* m = APP->engine->getModule(id);
		json_t* mJ = json_object();
		json_object_set_new(mJ, "id", json_integer(id));
		json_object_set_new(mJ, "plugin", json_string(m->model->plugin->slug.c_str()));
		json_object_set_new(mJ, "model", json_string(m->model->slug.c_str()));
		json_object_set_new(mJ, "hidden", json_boolean(wasm::isHidden(m)));
		json_object_set_new(mJ, "widget", json_boolean(rack->getModule(id) != NULL));
		json_object_set_new(mJ, "left", json_integer(m->leftExpander.moduleId));
		json_object_set_new(mJ, "right", json_integer(m->rightExpander.moduleId));
		json_array_append_new(modulesJ, mJ);
	}
	json_object_set_new(rootJ, "modules", modulesJ);

	json_t* cablesJ = json_array();
	for (int64_t id : APP->engine->getCableIds()) {
		engine::Cable* c = APP->engine->getCable(id);
		json_t* cJ = json_object();
		json_object_set_new(cJ, "id", json_integer(id));
		json_object_set_new(cJ, "out", json_integer(c->outputModule->id));
		json_object_set_new(cJ, "outId", json_integer(c->outputId));
		json_object_set_new(cJ, "in", json_integer(c->inputModule->id));
		json_object_set_new(cJ, "inId", json_integer(c->inputId));
		json_object_set_new(cJ, "hidden", json_boolean(wasm::isHidden(c)));
		json_object_set_new(cJ, "widget", json_boolean(rack->getCable(id) != NULL));
		json_array_append_new(cablesJ, cJ);
	}
	json_object_set_new(rootJ, "cables", cablesJ);

	engine::Module* master = APP->engine->getMasterModule();
	json_object_set_new(rootJ, "master", master ? json_integer(master->id) : json_null());
	json_object_set_new(rootJ, "masterModel", json_string(master ? master->model->slug.c_str() : ""));
	json_object_set_new(rootJ, "undo", json_string(APP->history->getUndoName().c_str()));
	json_object_set_new(rootJ, "redo", json_string(APP->history->getRedoName().c_str()));
	json_object_set_new(rootJ, "frame", json_real((double) APP->engine->getFrame()));
	return rootJ;
}


static app::ModuleWidget* findModule(int64_t id) {
	app::ModuleWidget* mw = APP->scene->rack->getModule(id);
	if (!mw)
		throw Exception("No module widget %lld", (long long) id);
	return mw;
}


static json_t* vecJson(math::Vec v) {
	json_t* j = json_object();
	json_object_set_new(j, "x", json_real(v.x));
	json_object_set_new(j, "y", json_real(v.y));
	return j;
}


/** Counts the module browser's ModelBoxes (a type private to src/app/Browser.cpp, found by its RTTI name). */
static void countModelBoxes(widget::Widget* w, int& total, int& visible) {
	if (std::strstr(typeid(*w).name(), "ModelBox")) {
		total++;
		if (w->isVisible())
			visible++;
		return;
	}
	for (widget::Widget* child : w->children)
		countModelBoxes(child, total, visible);
}


static json_t* run(const std::string& line) {
	std::istringstream in(line);
	std::string cmd;
	in >> cmd;

	if (cmd == "state") {
	}
	else if (cmd == "patchJson") {
		// What the autosave would contain
		APP->engine->prepareSave();
		return APP->patch->toJson();
	}
	else if (cmd == "load") {
		// File > Open (after the file chooser), Open recent
		std::string path;
		std::getline(in >> std::ws, path);
		APP->patch->loadAction(path);
	}
	else if (cmd == "new") {
		// File > New
		APP->patch->loadTemplateDialog();
	}
	else if (cmd == "saveTo") {
		std::string path;
		std::getline(in >> std::ws, path);
		APP->patch->save(path);
	}
	else if (cmd == "autosave") {
		APP->engine->prepareSave();
		APP->patch->saveAutosave();
	}
	else if (cmd == "undo") {
		APP->history->undo();
	}
	else if (cmd == "redo") {
		APP->history->redo();
	}
	else if (cmd == "removeModule") {
		// Module context menu > Delete
		int64_t id;
		in >> id;
		findModule(id)->removeAction();
	}
	else if (cmd == "disconnectModule") {
		// Module context menu > Disconnect cables
		int64_t id;
		in >> id;
		findModule(id)->disconnectAction();
	}
	else if (cmd == "selectAll") {
		APP->scene->rack->selectAll();
	}
	else if (cmd == "deleteSelection") {
		APP->scene->rack->deleteSelectionAction();
	}
	else if (cmd == "cloneSelection") {
		// Ctrl+Shift+D: duplicate with cables
		APP->scene->rack->cloneSelectionAction(true);
	}
	else if (cmd == "selectionJson") {
		return APP->scene->rack->selectionToJson();
	}
	else if (cmd == "pasteFile") {
		// Same as pasting the clipboard (RackWidget::pasteClipboardAction()) with the file's JSON
		std::string path;
		std::getline(in >> std::ws, path);
		std::vector<uint8_t> data = system::readFile(path);
		std::string s(data.begin(), data.end());
		json_error_t error;
		json_t* rootJ = json_loads(s.c_str(), 0, &error);
		if (!rootJ)
			throw Exception("JSON error %s", error.text);
		DEFER({json_decref(rootJ);});
		if (json_object_get(rootJ, "modules"))
			APP->scene->rack->pasteJsonAction(rootJ);
		else
			APP->scene->rack->pasteModuleJsonAction(rootJ);
	}
	else if (cmd == "clearCables") {
		// Patch > Disconnect all cables (patch::Manager::disconnectDialog())
		APP->patch->disconnectDialog();
	}
	else if (cmd == "portPos") {
		// Window coordinates of a port's center: portPos <moduleId> in|out <portId>
		int64_t id;
		std::string type;
		int portId;
		in >> id >> type >> portId;
		app::ModuleWidget* mw = findModule(id);
		app::PortWidget* pw = (type == "in") ? mw->getInput(portId) : mw->getOutput(portId);
		if (!pw)
			throw Exception("No port");
		return vecJson(pw->getAbsoluteOffset(pw->box.size.div(2)));
	}
	else if (cmd == "moduleBox") {
		int64_t id;
		in >> id;
		app::ModuleWidget* mw = findModule(id);
		json_t* j = vecJson(mw->getAbsoluteOffset(math::Vec(0, 0)));
		math::Vec br = mw->getAbsoluteOffset(mw->box.size);
		json_object_set_new(j, "x2", json_real(br.x));
		json_object_set_new(j, "y2", json_real(br.y));
		return j;
	}
	else if (cmd == "browser") {
		int total = 0, visible = 0;
		countModelBoxes(APP->scene->browser, total, visible);
		json_t* j = json_object();
		json_object_set_new(j, "shown", json_boolean(APP->scene->browser->isVisible()));
		json_object_set_new(j, "modelBoxes", json_integer(total));
		json_object_set_new(j, "visibleModelBoxes", json_integer(visible));
		return j;
	}
	else if (cmd == "isHidden") {
		std::string pluginSlug, modelSlug;
		in >> pluginSlug >> modelSlug;
		json_t* j = json_object();
		json_object_set_new(j, "hidden", json_boolean(wasm::isHidden(pluginSlug, modelSlug)));
		plugin::Model* model = plugin::getModel(pluginSlug, modelSlug);
		json_object_set_new(j, "exists", json_boolean(model != NULL));
		json_object_set_new(j, "modelHidden", json_boolean(wasm::isHidden(model)));
		json_object_set_new(j, "pluginHidden", json_boolean(wasm::isHidden(plugin::getPlugin(pluginSlug))));
		return j;
	}
	else if (cmd == "specHides") {
		// specHides <spec without spaces> <plugin> <model>
		std::string spec, pluginSlug, modelSlug;
		in >> spec >> pluginSlug >> modelSlug;
		json_t* j = json_object();
		json_object_set_new(j, "hidden", json_boolean(wasm::specHides(spec, pluginSlug, modelSlug)));
		return j;
	}
	else {
		throw Exception("Unknown command %s", cmd.c_str());
	}
	return stateJson();
}


extern "C" EMSCRIPTEN_KEEPALIVE void rack_hidden_test_call() {
	json_t* outJ;
	try {
		std::vector<uint8_t> cmd = system::readFile("/tmp/hidden_cmd");
		std::string line(cmd.begin(), cmd.end());
		INFO("Hidden test command: %s", line.c_str());
		outJ = run(line);
	}
	catch (std::exception& e) {
		outJ = json_object();
		json_object_set_new(outJ, "error", json_string(e.what()));
	}
	char* s = json_dumps(outJ, JSON_INDENT(1));
	json_decref(outJ);
	std::vector<uint8_t> data(s, s + std::strlen(s));
	std::free(s);
	system::writeFile("/tmp/hidden_out", data);
}

#endif
