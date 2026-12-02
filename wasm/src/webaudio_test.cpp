// Test-only hooks for WP3 (Web Audio and Web MIDI), compiled only with -DRACK_WASM_TEST:
//   FLAGS=-DRACK_WASM_TEST make -C wasm BUILD=build-wp3
// (FLAGS from the environment is appended to by wasm/Makefile.) Called from the page as Module._rack_wp3_*().
// Used by wasm/test/wp3_audio.mjs.
#if defined RACK_WASM_TEST

#include <cmath>
#include <atomic>
#include <emscripten.h>

#include <audio.hpp>
#include <midi.hpp>
#include <settings.hpp>
#include <context.hpp>
#include <plugin.hpp>
#include <patch.hpp>
#include <engine/Engine.hpp>
#include <engine/Module.hpp>
#include <engine/Cable.hpp>
#include <plugin/Model.hpp>
#include <logger.hpp>


namespace rack {
namespace webaudio {
audio::Device* getDevice();
} // namespace webaudio
namespace wp3test {


/** Sends MIDI from the engine thread (see TestSine::process()). */
static midi::Output* midiOutput = NULL;
static std::atomic<int> midiOutputPending{0};


/** Sine oscillator: one output, 5 V amplitude (0.5 full scale after the Audio module's /10). */
struct TestSine : engine::Module {
	float freq = 440.f;
	double phase = 0.0;

	TestSine() {
		config(0, 0, 1, 0);
	}
	void process(const ProcessArgs& args) override {
		phase += freq * args.sampleTime;
		phase -= std::floor(phase);
		outputs[0].setVoltage(5.f * std::sin(2.0 * M_PI * phase));
		// One message per frame while requested, stamped with the current frame like Core's CV-MIDI does
		if (midiOutput && midiOutputPending > 0) {
			int n = midiOutputPending--;
			midi::Message msg;
			msg.setStatus(0x9);
			msg.setNote(60 + n % 12);
			msg.setValue(100);
			msg.setFrame(args.frame);
			midiOutput->sendMessage(msg);
		}
	}
};


struct TestSineModel : plugin::Model {
	engine::Module* createModule() override {
		engine::Module* m = new TestSine;
		m->model = this;
		return m;
	}
};


static TestSineModel* sineModel = NULL;
static TestSine* sine = NULL;
static engine::Cable* sineCable = NULL;


static engine::Module* findAudioModule() {
	for (int64_t id : APP->engine->getModuleIds()) {
		engine::Module* m = APP->engine->getModule(id);
		if (m && m->model && m->model->plugin && m->model->plugin->slug == "Core" && m->model->slug == "AudioInterface2")
			return m;
	}
	return NULL;
}


/** Records messages from a Web MIDI input. */
struct TestMidiInput : midi::Input {
	int count = 0;
	int lastBytes = 0;
	int64_t lastFrame = -1;
	int64_t engineFrameAtReceive = 0;

	void onMessage(const midi::Message& message) override {
		count++;
		lastBytes = 0;
		for (int i = 0; i < std::min(message.getSize(), 3); i++)
			lastBytes |= message.bytes[i] << (8 * (2 - i));
		lastFrame = message.getFrame();
		engineFrameAtReceive = APP->engine->getFrame();
	}
};

static TestMidiInput* midiInput = NULL;


} // namespace wp3test
} // namespace rack


using namespace rack;
using namespace rack::wp3test;


extern "C" {

/** Adds a TestSine module and cables it to the first Core Audio-2 module's left input. Returns 1 on success. */
EMSCRIPTEN_KEEPALIVE int rack_wp3_test_sine(float freq) {
	engine::Module* audioModule = findAudioModule();
	if (!audioModule) {
		WARN("WP3 test: no Core AudioInterface2 module in the patch");
		return 0;
	}
	if (!sineModel) {
		sineModel = new TestSineModel;
		sineModel->plugin = plugin::getPlugin("Core");
		sineModel->slug = "WP3TestSine";
		sineModel->name = "WP3 test sine";
	}
	if (!sine) {
		sine = (TestSine*) sineModel->createModule();
		APP->engine->addModule(sine);
		sineCable = new engine::Cable;
		sineCable->outputModule = sine;
		sineCable->outputId = 0;
		sineCable->inputModule = audioModule;
		sineCable->inputId = 0;
		APP->engine->addCable(sineCable);
	}
	sine->freq = freq;
	INFO("WP3 test: %g Hz sine cabled to Audio-2 module %lld", freq, (long long) audioModule->id);
	return 1;
}

/** Sets the Web Audio device's block size through the Port API path (Device::setBlockSize). */
EMSCRIPTEN_KEEPALIVE int rack_wp3_test_set_block_size(int blockSize) {
	audio::Device* device = webaudio::getDevice();
	if (!device)
		return 0;
	device->setBlockSize(blockSize);
	return device->getBlockSize();
}

/** Sets the Engine thread count setting, as the Engine > Threads menu does. */
EMSCRIPTEN_KEEPALIVE int rack_wp3_test_set_threads(int threads) {
	settings::threadCount = threads;
	return settings::threadCount;
}

/** Takes the Engine write lock `n` times on the calling (main) thread, to provoke lock contention with the stepping thread. */
EMSCRIPTEN_KEEPALIVE int rack_wp3_test_engine_write_lock(int n) {
	if (!sine)
		return 0;
	for (int i = 0; i < n; i++)
		APP->engine->randomizeModule(sine);
	return n;
}

/** Reloads the template patch (closes and reopens the Web Audio device through the Audio-2 module). */
EMSCRIPTEN_KEEPALIVE int rack_wp3_test_reload_template() {
	// Remove the test module and cable first: they have no widgets, and RackWidget::clear() expects every cable
	// attached to a module it removes to have a CableWidget.
	if (sine) {
		APP->engine->removeCable(sineCable);
		delete sineCable;
		sineCable = NULL;
		APP->engine->removeModule(sine);
		delete sine;
		sine = NULL;
	}
	APP->patch->loadTemplate();
	return 1;
}

/** Initializes the Audio-2 module `n` times like its context menu's "Initialize" (Engine::resetModule() holds the
Engine write lock while Audio::onReset() closes and reopens the device). */
EMSCRIPTEN_KEEPALIVE int rack_wp3_test_reset_audio(int n) {
	engine::Module* audioModule = findAudioModule();
	if (!audioModule)
		return 0;
	for (int i = 0; i < n; i++)
		APP->engine->resetModule(audioModule);
	return n;
}

EMSCRIPTEN_KEEPALIVE double rack_wp3_test_engine_frame() {
	return (double) APP->engine->getFrame();
}

EMSCRIPTEN_KEEPALIVE double rack_wp3_test_engine_sample_rate() {
	return APP->engine->getSampleRate();
}

/** 1 if the Audio-2 module is the engine's master (i.e. the Web Audio device thread steps the engine). */
EMSCRIPTEN_KEEPALIVE int rack_wp3_test_audio_is_master() {
	engine::Module* audioModule = findAudioModule();
	return audioModule && APP->engine->getMasterModule() == audioModule;
}

/** Number of Web MIDI devices the driver lists (output = 0 inputs, 1 outputs), or -1 if the driver is missing. */
EMSCRIPTEN_KEEPALIVE int rack_wp3_test_midi_num_devices(int output) {
	midi::Driver* driver = NULL;
	for (int id : midi::getDriverIds()) {
		midi::Driver* d = midi::getDriver(id);
		if (d && d->getName() == "Web MIDI")
			driver = d;
	}
	if (!driver)
		return -1;
	try {
		return output ? driver->getOutputDeviceIds().size() : driver->getInputDeviceIds().size();
	}
	catch (Exception& e) {
		WARN("WP3 test: %s", e.what());
		return -2;
	}
}

/** Subscribes a test midi::Input to Web MIDI input `deviceId`. Returns 1 on success. */
EMSCRIPTEN_KEEPALIVE int rack_wp3_test_midi_subscribe(int deviceId) {
	if (!midiInput)
		midiInput = new TestMidiInput;
	midiInput->setDriverId(6);
	if (midiInput->getDriverId() != 6)
		return 0;
	midiInput->setDeviceId(deviceId);
	return midiInput->getDeviceId() == deviceId;
}

/** Subscribes a test midi::Output to Web MIDI output `deviceId`, then has the TestSine module send `count` note-on
messages from the engine thread, one per frame. Returns 1 on success. */
EMSCRIPTEN_KEEPALIVE int rack_wp3_test_midi_output(int deviceId, int count) {
	if (!sine)
		return 0;
	if (!midiOutput)
		midiOutput = new midi::Output;
	midiOutput->setDriverId(6);
	midiOutput->setDeviceId(deviceId);
	if (midiOutput->getDeviceId() != deviceId)
		return 0;
	midiOutputPending = count;
	return 1;
}

EMSCRIPTEN_KEEPALIVE int rack_wp3_test_midi_count() {
	return midiInput ? midiInput->count : 0;
}

/** Last message's first three bytes, packed big-endian. */
EMSCRIPTEN_KEEPALIVE int rack_wp3_test_midi_last_bytes() {
	return midiInput ? midiInput->lastBytes : 0;
}

/** Last message's frame minus the engine frame when it arrived (a small positive number of frames is expected). */
EMSCRIPTEN_KEEPALIVE double rack_wp3_test_midi_last_frame_delta() {
	return midiInput ? (double) (midiInput->lastFrame - midiInput->engineFrameAtReceive) : 0.0;
}

} // extern "C"

#endif // RACK_WASM_TEST
