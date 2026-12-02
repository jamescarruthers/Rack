// Example plugin for the wasm build used from another repository (wasm/example, wasm/README.md).
// One module, a sine oscillator. Its panel, knobs and ports are drawn in code with NanoVG: no SVG files and no
// Component Library graphics, so the plugin ships no res/ directory at all. Nothing in it is specific to the
// browser.
#include <rack.hpp>


using namespace rack;


Plugin* pluginInstance;


// Changed by the build-time patch in wasm/example/patches/WebExample/, so a test can see that patches from a
// directory outside the Rack repository are applied. Saved in the module's JSON as "buildNote".
static const char* const BUILD_NOTE = "unpatched";


struct Sine : Module {
	enum ParamId {
		FREQ_PARAM,
		LEVEL_PARAM,
		PARAMS_LEN
	};
	enum InputId {
		PITCH_INPUT,
		INPUTS_LEN
	};
	enum OutputId {
		SINE_OUTPUT,
		OUTPUTS_LEN
	};
	enum LightId {
		LIGHTS_LEN
	};

	float phase = 0.f;

	Sine() {
		config(PARAMS_LEN, INPUTS_LEN, OUTPUTS_LEN, LIGHTS_LEN);
		configParam(FREQ_PARAM, -4.f, 4.f, 0.f, "Frequency", " Hz", 2.f, dsp::FREQ_C4);
		configParam(LEVEL_PARAM, 0.f, 1.f, 0.5f, "Level", "%", 0.f, 100.f);
		configInput(PITCH_INPUT, "1V/octave pitch");
		configOutput(SINE_OUTPUT, "Sine");
	}

	void process(const ProcessArgs& args) override {
		float pitch = params[FREQ_PARAM].getValue() + inputs[PITCH_INPUT].getVoltage();
		float freq = dsp::FREQ_C4 * std::pow(2.f, math::clamp(pitch, -8.f, 8.f));
		phase += freq * args.sampleTime;
		phase -= std::floor(phase);
		outputs[SINE_OUTPUT].setVoltage(5.f * params[LEVEL_PARAM].getValue() * std::sin(2.f * float(M_PI) * phase));
	}

	json_t* dataToJson() override {
		json_t* rootJ = json_object();
		json_object_set_new(rootJ, "buildNote", json_string(BUILD_NOTE));
		return rootJ;
	}
};


static std::shared_ptr<window::Font> panelFont() {
	return APP->window->loadFont(asset::system("res/fonts/DejaVuSans.ttf"));
}


static void drawLabel(NVGcontext* vg, float x, float y, float size, const char* text) {
	std::shared_ptr<window::Font> font = panelFont();
	if (!font || font->handle < 0)
		return;
	nvgFontFaceId(vg, font->handle);
	nvgFontSize(vg, size);
	nvgTextAlign(vg, NVG_ALIGN_CENTER | NVG_ALIGN_BASELINE);
	nvgFillColor(vg, nvgRGB(0xe8, 0xec, 0xf2));
	nvgText(vg, x, y, text, NULL);
}


struct CodePanel : widget::Widget {
	void draw(const DrawArgs& args) override {
		nvgBeginPath(args.vg);
		nvgRect(args.vg, 0.f, 0.f, box.size.x, box.size.y);
		nvgFillPaint(args.vg, nvgLinearGradient(args.vg, 0.f, 0.f, 0.f, box.size.y, nvgRGB(0x2f, 0x4b, 0x6e), nvgRGB(0x1d, 0x2c, 0x40)));
		nvgFill(args.vg);
		nvgBeginPath(args.vg);
		nvgRect(args.vg, 0.5f, 0.5f, box.size.x - 1.f, box.size.y - 1.f);
		nvgStrokeColor(args.vg, nvgRGBA(0, 0, 0, 0x80));
		nvgStrokeWidth(args.vg, 1.f);
		nvgStroke(args.vg);

		float cx = box.size.x / 2.f;
		drawLabel(args.vg, cx, mm2px(9.f), 13.f, "SINE");
		drawLabel(args.vg, cx, mm2px(22.f), 9.f, "FREQ");
		drawLabel(args.vg, cx, mm2px(47.f), 9.f, "LEVEL");
		drawLabel(args.vg, cx, mm2px(72.f), 9.f, "V/OCT");
		drawLabel(args.vg, cx, mm2px(96.f), 9.f, "OUT");
		drawLabel(args.vg, cx, box.size.y - mm2px(3.f), 8.f, "EXAMPLE");
	}
};


struct CodeKnob : app::Knob {
	CodeKnob() {
		box.size = mm2px(math::Vec(12.f, 12.f));
		minAngle = -0.83f * float(M_PI);
		maxAngle = 0.83f * float(M_PI);
	}

	void draw(const DrawArgs& args) override {
		float r = box.size.x / 2.f;
		nvgBeginPath(args.vg);
		nvgCircle(args.vg, r, r, r - 1.f);
		nvgFillColor(args.vg, nvgRGB(0x16, 0x18, 0x1c));
		nvgFill(args.vg);
		nvgStrokeColor(args.vg, nvgRGB(0x8a, 0x95, 0xa5));
		nvgStrokeWidth(args.vg, 1.5f);
		nvgStroke(args.vg);

		engine::ParamQuantity* pq = getParamQuantity();
		float angle = math::rescale(pq ? pq->getScaledValue() : 0.5f, 0.f, 1.f, minAngle, maxAngle);
		nvgBeginPath(args.vg);
		nvgMoveTo(args.vg, r, r);
		nvgLineTo(args.vg, r + std::sin(angle) * (r - 3.f), r - std::cos(angle) * (r - 3.f));
		nvgStrokeColor(args.vg, nvgRGB(0xff, 0xc8, 0x4a));
		nvgStrokeWidth(args.vg, 2.f);
		nvgLineCap(args.vg, NVG_ROUND);
		nvgStroke(args.vg);
		Knob::draw(args);
	}
};


struct CodePort : app::PortWidget {
	CodePort() {
		box.size = mm2px(math::Vec(8.f, 8.f));
	}

	void draw(const DrawArgs& args) override {
		float r = box.size.x / 2.f;
		nvgBeginPath(args.vg);
		nvgCircle(args.vg, r, r, r - 0.5f);
		nvgFillColor(args.vg, nvgRGB(0xc8, 0xcc, 0xd2));
		nvgFill(args.vg);
		nvgBeginPath(args.vg);
		nvgCircle(args.vg, r, r, r * 0.55f);
		nvgFillColor(args.vg, nvgRGB(0x10, 0x10, 0x10));
		nvgFill(args.vg);
		PortWidget::draw(args);
	}
};


struct SineWidget : ModuleWidget {
	SineWidget(Sine* module) {
		setModule(module);
		CodePanel* panel = new CodePanel;
		panel->box.size = math::Vec(RACK_GRID_WIDTH * 6, RACK_GRID_HEIGHT);
		setPanel(panel);

		float cx = box.size.x / 2.f;
		addParam(createParamCentered<CodeKnob>(math::Vec(cx, mm2px(32.f)), module, Sine::FREQ_PARAM));
		addParam(createParamCentered<CodeKnob>(math::Vec(cx, mm2px(57.f)), module, Sine::LEVEL_PARAM));
		addInput(createInputCentered<CodePort>(math::Vec(cx, mm2px(80.f)), module, Sine::PITCH_INPUT));
		addOutput(createOutputCentered<CodePort>(math::Vec(cx, mm2px(104.f)), module, Sine::SINE_OUTPUT));
	}
};


Model* modelSine = createModel<Sine, SineWidget>("Sine");


void init(Plugin* p) {
	pluginInstance = p;
	p->addModel(modelSine);
}
