// Test-only hooks for wasm/test/wp4_files.mjs. Compiled in only with `make WASM_TEST=1` (see wasm/Makefile).
//
// The test writes a command line to /tmp/test_cmd with FS.writeFile(), calls _rack_test_call(), and reads
// the JSON result from /tmp/test_out. Each command calls the same function the corresponding menu item calls.
#if defined RACK_WASM_TEST

#include <sstream>

#include <emscripten.h>
#include <jansson.h>

#include <common.hpp>
#include <context.hpp>
#include <system.hpp>
#include <settings.hpp>
#include <patch.hpp>
#include <history.hpp>
#include <plugin.hpp>
#include <engine/Engine.hpp>
#include <app/Scene.hpp>
#include <app/RackWidget.hpp>
#include <app/ModuleWidget.hpp>
#include <app/RackScrollWidget.hpp>
#include <wasm/files.hpp>


using namespace rack;


static json_t* stateJson() {
	json_t* rootJ = json_object();
	json_object_set_new(rootJ, "path", json_string(APP->patch->path.c_str()));
	json_object_set_new(rootJ, "saved", json_boolean(APP->history->isSaved()));
	json_object_set_new(rootJ, "cableOpacity", json_real(settings::cableOpacity));
	json_object_set_new(rootJ, "zoom", json_real(APP->scene->rackScroll->getZoom()));
	json_object_set_new(rootJ, "cableColor0", json_string(color::toHexString(settings::cableColors[0]).c_str()));
	json_t* recentJ = json_array();
	for (const std::string& p : settings::recentPatchPaths)
		json_array_append_new(recentJ, json_string(p.c_str()));
	json_object_set_new(rootJ, "recent", recentJ);
	json_t* modulesJ = json_array();
	for (app::ModuleWidget* mw : APP->scene->rack->getModules()) {
		engine::Module* m = mw->getModule();
		json_t* mJ = json_object();
		json_object_set_new(mJ, "id", json_integer(m->id));
		json_object_set_new(mJ, "plugin", json_string(mw->model->plugin->slug.c_str()));
		json_object_set_new(mJ, "model", json_string(mw->model->slug.c_str()));
		json_t* paramsJ = json_array();
		for (engine::Param& p : m->params)
			json_array_append_new(paramsJ, json_real(p.getValue()));
		json_object_set_new(mJ, "params", paramsJ);
		json_array_append_new(modulesJ, mJ);
	}
	json_object_set_new(rootJ, "modules", modulesJ);
	return rootJ;
}


static app::ModuleWidget* findModule(int64_t id) {
	app::ModuleWidget* mw = APP->scene->rack->getModule(id);
	if (!mw)
		throw Exception("No module %lld", (long long) id);
	return mw;
}


static json_t* run(const std::string& line) {
	std::istringstream in(line);
	std::string cmd;
	in >> cmd;

	if (cmd == "state") {
	}
	else if (cmd == "new") {
		APP->patch->loadTemplateDialog();
	}
	else if (cmd == "open") {
		APP->patch->loadDialog();
	}
	else if (cmd == "save") {
		APP->patch->saveDialog();
	}
	else if (cmd == "saveAs") {
		APP->patch->saveAsDialog();
	}
	else if (cmd == "saveCopy") {
		APP->patch->saveAsDialog(false);
	}
	else if (cmd == "revert") {
		APP->patch->revertDialog();
	}
	else if (cmd == "saveTemplate") {
		APP->patch->saveTemplateDialog();
	}
	else if (cmd == "openPath") {
		// Same as File > Open recent > <path>
		std::string path;
		std::getline(in >> std::ws, path);
		APP->patch->loadPathDialog(path);
	}
	else if (cmd == "addModule") {
		// Same as choosing a module in the module browser (Browser.cpp chooseModel())
		std::string pluginSlug, modelSlug;
		in >> pluginSlug >> modelSlug;
		plugin::Model* model = plugin::getModel(pluginSlug, modelSlug);
		if (!model)
			throw Exception("No model %s/%s", pluginSlug.c_str(), modelSlug.c_str());
		history::ComplexAction* h = new history::ComplexAction;
		h->name = "add module";
		engine::Module* module = model->createModule();
		APP->engine->addModule(module);
		app::ModuleWidget* mw = model->createModuleWidget(module);
		APP->scene->rack->updateModuleOldPositions();
		APP->scene->rack->addModuleAtMouse(mw);
		h->push(APP->scene->rack->getModuleDragAction());
		mw->loadTemplate();
		history::ModuleAdd* ha = new history::ModuleAdd;
		ha->setModule(mw);
		h->push(ha);
		APP->history->push(h);
	}
	else if (cmd == "removeModule") {
		int64_t id;
		in >> id;
		findModule(id)->removeAction();
	}
	else if (cmd == "setParam") {
		int64_t id;
		int paramId;
		float value;
		in >> id >> paramId >> value;
		findModule(id)->getModule()->params.at(paramId).setValue(value);
	}
	else if (cmd == "presetSave") {
		// Module context menu > Preset > Save as
		int64_t id;
		in >> id;
		findModule(id)->saveDialog();
	}
	else if (cmd == "presetLoad") {
		// Module context menu > Preset > Load
		int64_t id;
		in >> id;
		findModule(id)->loadDialog();
	}
	else if (cmd == "presetLoadPath") {
		// Module context menu > Preset > <user preset>
		int64_t id;
		in >> id;
		std::string path;
		std::getline(in >> std::ws, path);
		findModule(id)->loadAction(path);
	}
	else if (cmd == "presetDir") {
		int64_t id;
		in >> id;
		json_t* rootJ = json_object();
		std::string dir = findModule(id)->model->getUserPresetDirectory();
		json_object_set_new(rootJ, "dir", json_string(dir.c_str()));
		json_t* entriesJ = json_array();
		if (system::isDirectory(dir)) {
			for (const std::string& e : system::getEntries(dir))
				json_array_append_new(entriesJ, json_string(e.c_str()));
		}
		json_object_set_new(rootJ, "entries", entriesJ);
		return rootJ;
	}
	else if (cmd == "archive") {
		// system::archiveDirectory(dst, src) as used by patch::Manager::save()
		std::string src, dst;
		in >> src >> dst;
		system::archiveDirectory(dst, src, 1);
	}
	else if (cmd == "saveTo") {
		// patch::Manager::save(path) without a dialog
		std::string path;
		std::getline(in >> std::ws, path);
		APP->patch->save(path);
	}
	else if (cmd == "pickCableColor0") {
		// Same as View > Cable colors > Color #1 > Set color (MenuBar.cpp, ARCH_WASM branch)
		NVGcolor color = settings::cableColors[0];
		wasm::pickColorAsync(color, [=](NVGcolor newColor) {
			if (settings::cableColors.empty())
				return;
			settings::cableColors[0] = newColor;
		});
	}
	else if (cmd == "openUrl") {
		// Same as Help > Manual
		std::string url;
		std::getline(in >> std::ws, url);
		system::openBrowser(url);
	}
	else if (cmd == "setCableOpacity") {
		// View > Cable opacity slider
		float v;
		in >> v;
		settings::cableOpacity = v;
	}
	else if (cmd == "saveSelection") {
		// Select all, then module context menu > Save selection as
		APP->scene->rack->selectAll();
		APP->scene->rack->saveSelectionDialog();
	}
	else if (cmd == "loadSelection") {
		APP->scene->rack->loadSelectionDialog();
	}
	else {
		throw Exception("Unknown command %s", cmd.c_str());
	}
	return stateJson();
}


extern "C" EMSCRIPTEN_KEEPALIVE void rack_test_call() {
	json_t* outJ;
	try {
		std::vector<uint8_t> cmd = system::readFile("/tmp/test_cmd");
		std::string line(cmd.begin(), cmd.end());
		INFO("Test command: %s", line.c_str());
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
	system::writeFile("/tmp/test_out", data);
}

#endif
