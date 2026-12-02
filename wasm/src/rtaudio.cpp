// Replaces src/rtaudio.cpp for the wasm build: RtAudio has no web backend.
// The Web Audio driver lives in wasm/src/webaudio.cpp.
#include <rtaudio.hpp>


namespace rack {
namespace webaudio {
void init();
} // namespace webaudio


void rtaudioInit() {
	webaudio::init();
}


} // namespace rack
