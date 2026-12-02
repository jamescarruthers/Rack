// Web MIDI driver for the wasm build. See wasm/PLAN.md section 2 (MIDI) and wasm/js/library_webmidi.js.
//
// Inputs: the browser calls MIDIInput.onmidimessage on the main thread; library_webmidi.js copies the bytes into a
// static buffer and calls rack_webmidi_on_message(), which timestamps the message in engine frames and passes it to
// InputDevice::onMessage(), which forwards it to the subscribed midi::Inputs.
//
// Outputs: midi::Output::sendMessage() is usually called on the engine thread. Messages are queued and flushed on
// the main thread, where they are passed to MIDIOutput.send() with a timestamp, so the browser schedules them at
// the time the audio of the message's frame is heard (see webaudio::getOutputLatency()). Messages that reach the
// main thread after that time are sent immediately.
#include <vector>
#include <map>
#include <mutex>
#include <atomic>
#include <cmath>

#include <emscripten.h>
#include <emscripten/threading.h>
#include <emscripten/proxying.h>

#include <midi.hpp>
#include <math.hpp>
#include <system.hpp>
#include <context.hpp>
#include <engine/Engine.hpp>
#include <logger.hpp>


extern "C" {
// wasm/js/library_webmidi.js
void rack_webmidi_init();
int rack_webmidi_request();
int rack_webmidi_get_ids(int output, int* out, int max);
int rack_webmidi_get_name(int output, int id, char* buf, int len);
int rack_webmidi_open_input(int id);
void rack_webmidi_close_input(int id);
int rack_webmidi_open_output(int id);
void rack_webmidi_close_output(int id);
void rack_webmidi_send(int id, const uint8_t* data, int len, double delay);
}


namespace rack {
namespace webaudio {
double getOutputLatency();
} // namespace webaudio
namespace webmidi {


/** Same value as RtMidi::WEB_MIDI_API. */
static const int DRIVER_ID = 6;
static const int MAX_DEVICES = 256;
/** Seconds added to the scheduled time of timestamped output messages when no Web Audio device is streaming:
covers the wait for the main thread (about one animation frame). */
static const double OUTPUT_DELAY = 0.020;


static std::vector<int> getIds(bool output) {
	// Lazily request MIDI access the first time a device list is needed. Until the browser grants it, lists are empty.
	rack_webmidi_request();
	int ids[MAX_DEVICES];
	int n = rack_webmidi_get_ids(output, ids, MAX_DEVICES);
	return std::vector<int>(ids, ids + n);
}


static std::string getPortName(bool output, int id) {
	if (id < 0)
		return "";
	char buf[256];
	if (!rack_webmidi_get_name(output, id, buf, sizeof(buf)))
		return "";
	return buf;
}


struct WebMidiInputDevice : midi::InputDevice {
	int id;
	std::string name;

	WebMidiInputDevice(int id) {
		this->id = id;
		name = getPortName(false, id);
		if (!rack_webmidi_open_input(id))
			throw Exception("Web MIDI input %d is not connected", id);
		INFO("Opened Web MIDI input %d: %s", id, name.c_str());
	}

	~WebMidiInputDevice() {
		rack_webmidi_close_input(id);
	}

	std::string getName() override {
		return name;
	}
};


struct OutputMessage {
	int id;
	std::vector<uint8_t> bytes;
	/** In system::getTime() seconds, or NAN to send immediately. */
	double time;
};

static std::mutex outputMutex;
static std::vector<OutputMessage> outputQueue;
static std::atomic<bool> outputFlushScheduled{false};

/** Main thread. */
static void flushOutput(void* arg = NULL) {
	outputFlushScheduled = false;
	std::vector<OutputMessage> queue;
	{
		std::lock_guard<std::mutex> lock(outputMutex);
		queue.swap(outputQueue);
	}
	double now = system::getTime();
	for (const OutputMessage& m : queue) {
		double delay = std::isfinite(m.time) ? (m.time - now) : 0.0;
		rack_webmidi_send(m.id, m.bytes.data(), m.bytes.size(), delay);
	}
}


struct WebMidiOutputDevice : midi::OutputDevice {
	int id;
	std::string name;

	WebMidiOutputDevice(int id) {
		this->id = id;
		name = getPortName(true, id);
		if (!rack_webmidi_open_output(id))
			throw Exception("Web MIDI output %d is not connected", id);
		INFO("Opened Web MIDI output %d: %s", id, name.c_str());
	}

	~WebMidiOutputDevice() {
		rack_webmidi_close_output(id);
	}

	std::string getName() override {
		return name;
	}

	void sendMessage(const midi::Message& message) override {
		OutputMessage m;
		m.id = id;
		m.bytes = message.bytes;
		m.time = NAN;
		if (message.getFrame() >= 0) {
			int64_t deltaFrames = message.getFrame() - APP->engine->getBlockFrame();
			m.time = APP->engine->getBlockTime() + deltaFrames * APP->engine->getSampleTime();
			double latency = webaudio::getOutputLatency();
			if (latency >= 0.0) {
				// Schedule the message for when the audio of its frame is heard: the block is written to the Web Audio
				// ring after the ring's current contents, then passes through the browser's output latency.
				m.time += latency;
			}
			else {
				// No audio device: RtMidiOutputDevice's rule (one engine block later), plus a margin for the wait
				// for the main thread.
				m.time += APP->engine->getBlockFrames() * APP->engine->getSampleTime() + OUTPUT_DELAY;
			}
		}
		{
			std::lock_guard<std::mutex> lock(outputMutex);
			outputQueue.push_back(std::move(m));
		}
		if (emscripten_is_main_runtime_thread()) {
			flushOutput();
		}
		else if (!outputFlushScheduled.exchange(true)) {
			emscripten_proxy_async(emscripten_proxy_get_system_queue(), emscripten_main_runtime_thread_id(), flushOutput, NULL);
		}
	}
};


struct WebMidiDriver : midi::Driver {
	std::map<int, WebMidiInputDevice*> inputDevices;
	std::map<int, WebMidiOutputDevice*> outputDevices;

	std::string getName() override {
		return "Web MIDI";
	}

	std::vector<int> getInputDeviceIds() override {
		return getIds(false);
	}
	std::string getInputDeviceName(int deviceId) override {
		return getPortName(false, deviceId);
	}
	midi::InputDevice* subscribeInput(int deviceId, midi::Input* input) override {
		WebMidiInputDevice* device = get(inputDevices, deviceId, NULL);
		if (!device) {
			// Can throw Exception
			device = new WebMidiInputDevice(deviceId);
			inputDevices[deviceId] = device;
		}
		device->subscribe(input);
		return device;
	}
	void unsubscribeInput(int deviceId, midi::Input* input) override {
		auto it = inputDevices.find(deviceId);
		if (it == inputDevices.end())
			return;
		WebMidiInputDevice* device = it->second;
		device->unsubscribe(input);
		if (device->subscribed.empty()) {
			inputDevices.erase(it);
			delete device;
		}
	}

	std::vector<int> getOutputDeviceIds() override {
		return getIds(true);
	}
	std::string getOutputDeviceName(int deviceId) override {
		return getPortName(true, deviceId);
	}
	midi::OutputDevice* subscribeOutput(int deviceId, midi::Output* output) override {
		WebMidiOutputDevice* device = get(outputDevices, deviceId, NULL);
		if (!device) {
			// Can throw Exception
			device = new WebMidiOutputDevice(deviceId);
			outputDevices[deviceId] = device;
		}
		device->subscribe(output);
		return device;
	}
	void unsubscribeOutput(int deviceId, midi::Output* output) override {
		auto it = outputDevices.find(deviceId);
		if (it == outputDevices.end())
			return;
		WebMidiOutputDevice* device = it->second;
		device->unsubscribe(output);
		if (device->subscribed.empty()) {
			outputDevices.erase(it);
			delete device;
		}
	}
};


static WebMidiDriver* driver = NULL;
static uint8_t messageBuffer[65536];


void init() {
	rack_webmidi_init();
	driver = new WebMidiDriver;
	midi::addDriver(DRIVER_ID, driver);
}


} // namespace webmidi
} // namespace rack


extern "C" {

EMSCRIPTEN_KEEPALIVE uint8_t* rack_webmidi_buffer() {
	return rack::webmidi::messageBuffer;
}

EMSCRIPTEN_KEEPALIVE int rack_webmidi_buffer_size() {
	return sizeof(rack::webmidi::messageBuffer);
}

/** Called by library_webmidi.js on the main thread for each received message.
`age` is how long ago (seconds) the browser received the message, from MIDIMessageEvent.timeStamp.
*/
EMSCRIPTEN_KEEPALIVE void rack_webmidi_on_message(int id, const uint8_t* data, int len, double age) {
	using namespace rack;
	webmidi::WebMidiDriver* driver = webmidi::driver;
	if (!driver || len <= 0)
		return;
	auto it = driver->inputDevices.find(id);
	if (it == driver->inputDevices.end())
		return;

	midi::Message msg;
	msg.bytes.assign(data, data + len);
	// Timestamp with the time the browser received it rather than now, using the same rule as
	// midi::InputDevice::onMessage(): process one engine block after the message time.
	Context* context = contextGet();
	if (context && context->engine && context->engine->getSampleRate() > 0.f) {
		engine::Engine* engine = context->engine;
		age = std::fmin(std::fmax(age, 0.0), 1.0);
		double msgTime = system::getTime() - age;
		int64_t deltaFrames = std::floor((msgTime - engine->getBlockTime()) * engine->getSampleRate());
		deltaFrames += engine->getBlockFrames();
		msg.setFrame(engine->getBlockFrame() + deltaFrames);
	}
	it->second->onMessage(msg);
}

} // extern "C"
