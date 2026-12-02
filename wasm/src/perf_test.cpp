// Test-only hooks for wasm/test/perf.mjs (WP6): read the engine's CPU meter and the heap size. Compiled in only with
// `make WASM_TEST=1` (see wasm/Makefile). They observe; they do not change the patch.
#if defined RACK_WASM_TEST

#include <malloc.h>
#include <unistd.h>

#include <emscripten.h>

#include <context.hpp>
#include <engine/Engine.hpp>


using namespace rack;


extern "C" {


/** Engine::getMeterAverage(): time spent in Engine::stepBlock() as a fraction of real time, averaged over ~1 s.
The menu bar shows the same value as "x% avg". */
EMSCRIPTEN_KEEPALIVE double rack_wp6_meter_average() {
	return APP->engine->getMeterAverage();
}


EMSCRIPTEN_KEEPALIVE double rack_wp6_meter_max() {
	return APP->engine->getMeterMax();
}


EMSCRIPTEN_KEEPALIVE int rack_wp6_num_modules() {
	return APP->engine->getNumModules();
}


EMSCRIPTEN_KEEPALIVE double rack_wp6_sample_rate() {
	return APP->engine->getSampleRate();
}


/** Top of the heap (sbrk(0)): static data, the main stack and everything malloc() has taken from the system so far.
INITIAL_MEMORY must exceed this to avoid memory growth. */
EMSCRIPTEN_KEEPALIVE double rack_wp6_heap_top() {
	return (double) (uintptr_t) sbrk(0);
}


/** Bytes currently allocated by malloc() */
EMSCRIPTEN_KEEPALIVE double rack_wp6_heap_in_use() {
	struct mallinfo mi = mallinfo();
	return (double) mi.uordblks;
}


} // extern "C"

#endif // RACK_WASM_TEST
