// Test-only hook for wasm/test/external.mjs. Compiled in only with `make WASM_TEST=1` (see wasm/Makefile).
//
//   Module._rack_wasm_test_ui() sets globalThis.rackTestResult to
//     {appName, branded, sourceUrl, hidden,
//      modules: [{id, plugin, model, data, widget: {x, y, w, h} or null}],
//      texts: [{text, type, x, y, w, h}]}
//   with the build configuration compiled in (wasm/include/wasm/branding.hpp), every module in the engine, and
//   the text of every visible label, button, menu item, text field and tooltip in the scene, with its box in CSS
//   pixels of the canvas (window coordinates), so the test can check what a visitor reads and click on it.
#if defined RACK_WASM_TEST

#include <rack.hpp>
#include <emscripten.h>
#include <wasm/branding.hpp>


using namespace rack;


static json_t* boxJson(widget::Widget* w) {
	math::Vec pos = w->getAbsoluteOffset(math::Vec(0, 0));
	float zoom = w->getAbsoluteZoom();
	json_t* boxJ = json_object();
	json_object_set_new(boxJ, "x", json_real(pos.x));
	json_object_set_new(boxJ, "y", json_real(pos.y));
	json_object_set_new(boxJ, "w", json_real(w->box.size.x * zoom));
	json_object_set_new(boxJ, "h", json_real(w->box.size.y * zoom));
	return boxJ;
}


static void addText(json_t* textsJ, widget::Widget* w, const std::string& text, const char* type) {
	if (text.empty())
		return;
	json_t* tJ = boxJson(w);
	json_object_set_new(tJ, "text", json_string(text.c_str()));
	json_object_set_new(tJ, "type", json_string(type));
	json_array_append_new(textsJ, tJ);
}


static void collectTexts(widget::Widget* w, json_t* textsJ) {
	if (!w->isVisible())
		return;
	if (auto x = dynamic_cast<ui::MenuItem*>(w)) {
		addText(textsJ, w, x->text, "MenuItem");
		addText(textsJ, w, x->rightText, "MenuItem.rightText");
	}
	else if (auto x = dynamic_cast<ui::MenuLabel*>(w)) {
		addText(textsJ, w, x->text, "MenuLabel");
	}
	else if (auto x = dynamic_cast<ui::Label*>(w)) {
		addText(textsJ, w, x->text, "Label");
	}
	else if (auto x = dynamic_cast<ui::Button*>(w)) {
		addText(textsJ, w, x->text, "Button");
	}
	else if (auto x = dynamic_cast<ui::TextField*>(w)) {
		addText(textsJ, w, x->text, "TextField");
		addText(textsJ, w, x->placeholder, "TextField.placeholder");
	}
	else if (auto x = dynamic_cast<ui::Tooltip*>(w)) {
		addText(textsJ, w, x->text, "Tooltip");
	}
	for (widget::Widget* child : w->children)
		collectTexts(child, textsJ);
}


extern "C" {


EMSCRIPTEN_KEEPALIVE void rack_wasm_test_ui() {
	json_t* rootJ = json_object();
	json_object_set_new(rootJ, "appName", json_string(wasm::appName().c_str()));
	json_object_set_new(rootJ, "branded", json_boolean(wasm::isBranded()));
	json_object_set_new(rootJ, "sourceUrl", json_string(wasm::sourceUrl().c_str()));
	json_object_set_new(rootJ, "hidden", json_string(wasm::hiddenPluginsSpec().c_str()));

	json_t* modulesJ = json_array();
	for (int64_t id : APP->engine->getModuleIds()) {
		engine::Module* m = APP->engine->getModule(id);
		if (!m || !m->model)
			continue;
		json_t* mJ = json_object();
		json_object_set_new(mJ, "id", json_integer(id));
		json_object_set_new(mJ, "plugin", json_string(m->model->plugin->slug.c_str()));
		json_object_set_new(mJ, "model", json_string(m->model->slug.c_str()));
		json_t* dataJ = m->dataToJson();
		json_object_set_new(mJ, "data", dataJ ? dataJ : json_null());
		app::ModuleWidget* mw = APP->scene->rack->getModule(id);
		json_object_set_new(mJ, "widget", mw ? boxJson(mw) : json_null());
		json_array_append_new(modulesJ, mJ);
	}
	json_object_set_new(rootJ, "modules", modulesJ);

	json_t* textsJ = json_array();
	collectTexts(APP->scene, textsJ);
	json_object_set_new(rootJ, "texts", textsJ);

	char* s = json_dumps(rootJ, JSON_COMPACT);
	EM_ASM({globalThis.rackTestResult = JSON.parse(UTF8ToString($0));}, s);
	free(s);
	json_decref(rootJ);
}


} // extern "C"


#endif // RACK_WASM_TEST
