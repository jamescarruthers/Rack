// Web Audio driver for the wasm build. See wasm/PLAN.md section 2 (Audio).
//
// A single device ("Default output", stereo, no inputs) whose dedicated pthread calls Device::processBuffer()
// block by block, exactly like the RtAudio callback does natively (so the Audio module's Port steps the engine
// from this thread), and writes the interleaved output into a lock-free single-producer/single-consumer ring in
// wasm shared memory. wasm/js/rack-worklet.js (an AudioWorkletProcessor) reads one 128-frame quantum per
// process() call from the ring and wakes this thread with Atomics.notify on the read index.
//
// Buffering: the thread renders the next block when the ring holds no more than one quantum plus a safety
// margin, so the ring holds at most one block plus one quantum plus the margin. The margin starts at the size of
// the browser's audio callback minus one quantum (Chrome on macOS renders 256 frames = 2 quanta per callback, so
// 128; 0 where the browser pulls one quantum at a time), and grows by one quantum after each underrun while
// streaming, up to one block or one quantum above its initial value, whichever is larger (one block gives the
// render a whole block period, like native double buffering). It is
// reset when the block size changes and otherwise never shrinks.
//
// While the AudioContext is not running (no user gesture yet, suspended, or the worklet not loaded yet), the
// worklet does not call process() and the thread paces the engine by the clock and discards the output, so the
// patch keeps running and audio starts as soon as the context runs.
#include <atomic>
#include <thread>
#include <memory>
#include <cstring>
#include <cmath>
#include <climits>

#include <emscripten.h>
#include <emscripten/atomic.h>

#include <audio.hpp>
#include <math.hpp>
#include <system.hpp>
#include <string.hpp>
#include <logger.hpp>


extern "C" {
// wasm/js/library_webaudio.js
void rack_webaudio_init();
int rack_webaudio_pool_size();
double rack_webaudio_open(void* ctrl, void* ring, int capacity, int channels);
void rack_webaudio_close();
}


namespace rack {
namespace wasm {
int clampEngineThreadCount(int threadCount);
} // namespace wasm
namespace webaudio {


// Control block slots. Must match rack-worklet.js and library_webaudio.js.
enum {
	CTRL_WRITE = 0, // frames written by the device thread (wraps at 2^32)
	CTRL_READ, // frames consumed by the worklet (wraps at 2^32). The device thread waits on this slot.
	CTRL_UNDERRUNS, // quanta the worklet output as silence while primed
	CTRL_QUANTA, // worklet process() calls (heartbeat)
	CTRL_PRIMED, // set by the worklet when data first arrives; cleared here when the stream (re)starts
	CTRL_ACTIVE, // 1 while a device is open
	CTRL_SAFETY, // current safety margin in frames (written here; diagnostics)
	CTRL_BLOCK, // current block size (diagnostics)
	CTRL_STATE, // 0 stopped, 1 paced by clock, 2 streaming to the worklet (diagnostics)
	CTRL_ADAPTS, // number of times the safety margin grew (diagnostics)
	CTRL_BURST, // frames the browser renders per audio callback (AudioContext.baseLatency), written by JS on open
	CTRL_BROWSER_LATENCY, // AudioContext baseLatency + outputLatency in microseconds, updated by JS while open
	CTRL_LEN = 16
};

static const int QUANTUM = 128;
static const int MIN_BLOCK_SIZE = 128;
static const int MAX_BLOCK_SIZE = 4096;
static const int DEFAULT_BLOCK_SIZE = 512;
static const int MAX_CHANNELS = 2;
/** Frames. Power of 2, larger than MAX_BLOCK_SIZE + QUANTUM + maximum safety margin. */
static const int RING_CAPACITY = 16384;

// Static so that they lie in the initial wasm memory, which every SharedArrayBuffer handed to the worklet covers
// even after memory growth (see rack-worklet.js).
alignas(64) static int32_t ctrl[CTRL_LEN];
alignas(64) static float ring[RING_CAPACITY * MAX_CHANNELS];


static int32_t ctrlLoad(int slot) {
	return __atomic_load_n(&ctrl[slot], __ATOMIC_SEQ_CST);
}

static void ctrlStore(int slot, int32_t v) {
	__atomic_store_n(&ctrl[slot], v, __ATOMIC_SEQ_CST);
}


struct WebAudioDevice : audio::Device {
	/** Shared with the thread, so a thread that never got to run can be detached safely. */
	struct ThreadState {
		std::atomic<bool> running{true};
		std::atomic<bool> started{false};
	};

	float sampleRate = 0.f;
	int numInputs = 0;
	int numOutputs = MAX_CHANNELS;
	std::atomic<int> blockSize{DEFAULT_BLOCK_SIZE};
	std::shared_ptr<ThreadState> threadState;
	std::thread thread;

	WebAudioDevice() {
		// Empty the ring and disable underrun counting before the worklet sees the new device
		ctrlStore(CTRL_ACTIVE, 0);
		ctrlStore(CTRL_WRITE, ctrlLoad(CTRL_READ));
		ctrlStore(CTRL_PRIMED, 0);
		ctrlStore(CTRL_SAFETY, 0);
		ctrlStore(CTRL_BLOCK, blockSize);
		ctrlStore(CTRL_STATE, 0);
		std::memset(ring, 0, sizeof(ring));

		double rate = rack_webaudio_open(ctrl, ring, RING_CAPACITY, numOutputs);
		if (!(rate > 0.0))
			throw Exception("Web Audio: could not open the browser's audio output");
		sampleRate = rate;
		ctrlStore(CTRL_ACTIVE, 1);
		INFO("Opened Web Audio device (%d in, %d out, %g sample rate, %d block size)", numInputs, numOutputs, sampleRate, (int) blockSize);

		threadState = std::make_shared<ThreadState>();
		std::shared_ptr<ThreadState> state = threadState;
		thread = std::thread([this, state]() {
			state->started = true;
			// The device may have been destroyed before this thread got a Worker
			if (!state->running)
				return;
			run(state.get());
		});
	}

	~WebAudioDevice() {
		INFO("Closing Web Audio device");
		threadState->running = false;
		emscripten_atomic_notify(&ctrl[CTRL_READ], INT_MAX);
		if (threadState->started) {
			// No Port is subscribed any more, so the thread is not inside Engine::stepBlock() and exits within one wait.
			thread.join();
		}
		else {
			// The thread is waiting for a pool Worker to start. Joining could deadlock the main thread; it exits on its own.
			thread.detach();
		}
		ctrlStore(CTRL_ACTIVE, 0);
		ctrlStore(CTRL_STATE, 0);
		rack_webaudio_close();
	}

	void renderBlock(float* buffer, int frames) {
		try {
			processBuffer(NULL, numInputs, buffer, numOutputs, frames);
		}
		catch (Exception& e) {
			// Log nothing to avoid spamming the log, like the RtAudio callback.
			std::fill_n(buffer, frames * numOutputs, 0.f);
		}
	}

	void run(ThreadState* state) {
		system::setThreadName("Web Audio");
		static float buffer[MAX_BLOCK_SIZE * MAX_CHANNELS];

		int32_t lastQuanta = ctrlLoad(CTRL_QUANTA);
		double lastQuantaTime = -INFINITY;
		int32_t lastUnderruns = ctrlLoad(CTRL_UNDERRUNS);
		bool streaming = false;
		double clockTime = system::getTime();
		// The browser pulls a whole callback (often several quanta) at once, so start with the ring able to hold
		// one callback's worth before the next block is due: threshold = max(quantum, callback size).
		int burst = math::clamp((int) ctrlLoad(CTRL_BURST), 0, MAX_BLOCK_SIZE);
		const int initialSafety = std::max(0, (burst + QUANTUM - 1) / QUANTUM * QUANTUM - QUANTUM);
		int safety = initialSafety;
		int safetyWritten = safety;
		ctrlStore(CTRL_SAFETY, safety);
		ctrlStore(CTRL_STATE, 1);

		int lastFrames = blockSize;
		while (state->running) {
			int frames = blockSize;
			ctrlStore(CTRL_BLOCK, frames);
			if (frames != lastFrames) {
				// A block size change is a request for a different latency, so restart the margin from its initial value
				lastFrames = frames;
				safety = initialSafety;
			}
			double now = system::getTime();

			// The worklet is alive if its process() ran recently
			int32_t quanta = ctrlLoad(CTRL_QUANTA);
			if (quanta != lastQuanta) {
				lastQuanta = quanta;
				lastQuantaTime = now;
			}
			bool alive = (now - lastQuantaTime) < 0.25;

			if (alive) {
				if (!streaming) {
					streaming = true;
					ctrlStore(CTRL_PRIMED, 0);
					lastUnderruns = ctrlLoad(CTRL_UNDERRUNS);
					ctrlStore(CTRL_STATE, 2);
					INFO("Web Audio stream running");
				}

				// Grow the safety margin after underruns
				int32_t underruns = ctrlLoad(CTRL_UNDERRUNS);
				if (underruns != lastUnderruns) {
					lastUnderruns = underruns;
					int maxSafety = std::max(frames, initialSafety + QUANTUM);
					if (safety < maxSafety) {
						safety = std::min(safety + QUANTUM, maxSafety);
						__atomic_fetch_add(&ctrl[CTRL_ADAPTS], 1, __ATOMIC_SEQ_CST);
						INFO("Web Audio underrun, safety margin now %d frames", safety);
					}
				}
				// JS may override the margin through the control block (diagnostics)
				int32_t safetyCtrl = ctrlLoad(CTRL_SAFETY);
				if (safetyCtrl != safetyWritten && safetyCtrl >= 0 && safetyCtrl <= MAX_BLOCK_SIZE)
					safety = safetyCtrl;
				safety = std::min(safety, std::max(frames, initialSafety + QUANTUM));
				ctrlStore(CTRL_SAFETY, safety);
				safetyWritten = safety;

				uint32_t w = ctrlLoad(CTRL_WRITE);
				uint32_t r = ctrlLoad(CTRL_READ);
				int fill = (int32_t) (w - r);
				if (fill > QUANTUM + safety) {
					// Wait for the worklet to consume a quantum. The timeout only bounds the time to notice a stall or stop.
					emscripten_atomic_wait_u32(&ctrl[CTRL_READ], r, 50 * 1000 * 1000LL);
					continue;
				}

				renderBlock(buffer, frames);

				// Copy to ring, wrapping
				uint32_t pos = w & (RING_CAPACITY - 1);
				int first = std::min(frames, (int) (RING_CAPACITY - pos));
				std::memcpy(&ring[pos * MAX_CHANNELS], buffer, sizeof(float) * first * MAX_CHANNELS);
				std::memcpy(&ring[0], &buffer[first * MAX_CHANNELS], sizeof(float) * (frames - first) * MAX_CHANNELS);
				ctrlStore(CTRL_WRITE, (int32_t) (w + frames));
				clockTime = now;
			}
			else {
				if (streaming) {
					streaming = false;
					ctrlStore(CTRL_STATE, 1);
					INFO("Web Audio stream stopped, pacing the engine by the clock");
				}
				// Keep the engine running at real time and discard the output
				double blockTime = frames / sampleRate;
				if (now - clockTime > 0.2)
					clockTime = now;
				if (now < clockTime) {
					// Wake early if the worklet starts (it notifies after every quantum)
					emscripten_atomic_wait_u32(&ctrl[CTRL_READ], ctrlLoad(CTRL_READ), (int64_t) ((clockTime - now) * 1e9));
					continue;
				}
				renderBlock(buffer, frames);
				clockTime += blockTime;
			}
		}
	}

	std::string getName() override {
		return "Default output";
	}
	int getNumInputs() override {
		return numInputs;
	}
	int getNumOutputs() override {
		return numOutputs;
	}

	std::set<float> getSampleRates() override {
		// The AudioContext's rate is the only one. Rack's engine sample rate setting resamples if it differs.
		return {sampleRate};
	}
	float getSampleRate() override {
		return sampleRate;
	}
	void setSampleRate(float sampleRate) override {
		if (sampleRate != this->sampleRate && sampleRate > 0.f)
			INFO("Web Audio device sample rate is fixed at %g by the browser; ignoring %g", this->sampleRate, sampleRate);
	}

	std::set<int> getBlockSizes() override {
		std::set<int> blockSizes;
		for (int i = MIN_BLOCK_SIZE; i <= MAX_BLOCK_SIZE; i *= 2)
			blockSizes.insert(i);
		return blockSizes;
	}
	int getBlockSize() override {
		return blockSize;
	}
	void setBlockSize(int blockSize) override {
		if (blockSize <= 0)
			return;
		blockSize = math::clamp(blockSize, MIN_BLOCK_SIZE, MAX_BLOCK_SIZE);
		if (blockSize == this->blockSize)
			return;
		INFO("Web Audio block size %d", blockSize);
		// Takes effect at the thread's next block. The Audio module's Port handles any block length per call.
		this->blockSize = blockSize;
	}
};


struct WebAudioDriver : audio::Driver {
	WebAudioDevice* device = NULL;

	std::string getName() override {
		return "Web Audio";
	}
	std::vector<int> getDeviceIds() override {
		return {0};
	}
	int getDefaultDeviceId() override {
		// The browser has a single output, so select it by default
		return 0;
	}
	std::string getDeviceName(int deviceId) override {
		if (deviceId == 0)
			return "Default output";
		return "";
	}
	int getDeviceNumInputs(int deviceId) override {
		return 0;
	}
	int getDeviceNumOutputs(int deviceId) override {
		if (deviceId == 0)
			return MAX_CHANNELS;
		return 0;
	}

	audio::Device* subscribe(int deviceId, audio::Port* port) override {
		if (deviceId != 0)
			return NULL;
		if (!device) {
			// Can throw Exception
			device = new WebAudioDevice;
		}
		device->subscribe(port);
		return device;
	}

	void unsubscribe(int deviceId, audio::Port* port) override {
		if (deviceId != 0 || !device)
			return;
		device->unsubscribe(port);
		if (device->subscribed.empty()) {
			delete device;
			device = NULL;
		}
	}
};


/** Driver ID stored in patches. RtAudio's API IDs are 0 to 9. */
static const int DRIVER_ID = 20;
static WebAudioDriver* driver = NULL;


/** The open device, or NULL. For diagnostics and tests. */
audio::Device* getDevice() {
	return driver ? driver->device : NULL;
}


/** Estimated time in seconds from now until audio written to the ring now is heard (ring contents plus the
browser's own latency), or -1 if no device is streaming. Used to schedule Web MIDI output in step with audio.
*/
double getOutputLatency() {
	WebAudioDevice* device = driver ? driver->device : NULL;
	if (!device || ctrlLoad(CTRL_STATE) != 2 || !(device->sampleRate > 0.f))
		return -1.0;
	int32_t fill = (int32_t) ((uint32_t) ctrlLoad(CTRL_WRITE) - (uint32_t) ctrlLoad(CTRL_READ));
	return std::max(fill, 0) / device->sampleRate + ctrlLoad(CTRL_BROWSER_LATENCY) * 1e-6;
}


void init() {
	rack_webaudio_init();
	wasm::clampEngineThreadCount(1);
	// Registered first, so audio::Port falls back to it when a patch names a driver that does not exist here.
	driver = new WebAudioDriver;
	audio::addDriver(DRIVER_ID, driver);
}


} // namespace webaudio


namespace wasm {


static int maxEngineThreads = 0;

/** Caps the Engine's thread count so its workers always fit in the pthread pool.

Pool slots in use: the Engine fallback thread (1), the Web Audio device thread (1), and one spare for a
short-lived thread (e.g. a detached std::thread, or a device thread that has exited but whose Worker the main
thread has not returned to the pool yet). When the Engine changes from N to M threads inside one stepBlock(), the
N-1 joined workers may still hold their Workers while the M-1 new ones start, so (N-1) + (M-1) <= pool - 3 for any
N != M <= max, i.e. max = floor(pool / 2). A thread beyond the pool would need a new Worker, which only starts when
the main thread returns to the event loop; if the main thread is then blocked on the Engine mutex held by the
stepping thread, the page deadlocks.
*/
int clampEngineThreadCount(int threadCount) {
	if (maxEngineThreads <= 0) {
		int pool = rack_webaudio_pool_size();
		maxEngineThreads = std::max(1, pool / 2);
		INFO("Engine threads limited to %d (pthread pool size %d)", maxEngineThreads, pool);
	}
	if (threadCount > maxEngineThreads) {
		static int warnedFor = 0;
		if (warnedFor != threadCount) {
			warnedFor = threadCount;
			WARN("Engine thread count %d exceeds the pthread pool, using %d", threadCount, maxEngineThreads);
		}
		return maxEngineThreads;
	}
	return threadCount;
}


} // namespace wasm
} // namespace rack
