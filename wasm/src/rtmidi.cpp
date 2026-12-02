// Replaces src/rtmidi.cpp for the wasm build: RtMidi has no web backend.
// The Web MIDI driver lives in wasm/src/webmidi.cpp.
#include <rtmidi.hpp>


namespace rack {
namespace webmidi {
void init();
} // namespace webmidi


void rtmidiInit() {
	webmidi::init();
}


} // namespace rack
