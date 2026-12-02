// Page side of Rack's Web Audio driver (wasm/src/webaudio.cpp). Linked with --js-library.
//
// Owns the AudioContext and the AudioWorkletNode running wasm/js/rack-worklet.js. The context is created when
// the device opens (its sampleRate is needed synchronously) and resumed on the first user gesture, so audio
// starts whichever comes first: the gesture or the device subscription.
//
// window.RackWebAudio is exposed for diagnostics and tests: RackWebAudio.stats(), RackWebAudio.analyse().

var LibraryRackWebAudio = {
	$RackWebAudio: {
		// Control block slots. Must match webaudio.cpp and rack-worklet.js.
		CTRL_WRITE: 0,
		CTRL_READ: 1,
		CTRL_UNDERRUNS: 2,
		CTRL_QUANTA: 3,
		CTRL_PRIMED: 4,
		CTRL_ACTIVE: 5,
		CTRL_SAFETY: 6,
		CTRL_BLOCK: 7,
		CTRL_STATE: 8,
		CTRL_ADAPTS: 9,
		CTRL_BURST: 10,
		CTRL_BROWSER_LATENCY: 11,
		latencyTimer: 0,
		CTRL_LEN: 16,

		ctx: null,
		node: null,
		nodePromise: null,
		analyser: null,
		ctrl: null,
		ctrlPtr: 0,
		ringPtr: 0,
		capacity: 0,
		channels: 2,
		wanted: false,
		gestureInstalled: false,
		suspendTimer: 0,
		fill: null,

		installGestureListeners() {
			if (RackWebAudio.gestureInstalled || typeof window == 'undefined')
				return;
			RackWebAudio.gestureInstalled = true;
			// Kept installed: browsers may suspend the context again later (e.g. when the device changes).
			for (var type of ['pointerdown', 'mousedown', 'keydown', 'touchend'])
				window.addEventListener(type, RackWebAudio.onGesture, {capture: true, passive: true});
			globalThis.RackWebAudio = RackWebAudio;
		},

		onGesture() {
			RackWebAudio.resume();
		},

		resume() {
			var ctx = RackWebAudio.ctx;
			if (!ctx || !RackWebAudio.wanted)
				return;
			if (ctx.state == 'suspended' || ctx.state == 'interrupted') {
				ctx.resume().catch((e) => {});
			}
		},

		createContext() {
			if (RackWebAudio.ctx)
				return RackWebAudio.ctx;
			var AC = globalThis.AudioContext || globalThis.webkitAudioContext;
			if (!AC) {
				err('Web Audio: AudioContext is not available');
				return null;
			}
			if (typeof AudioWorkletNode == 'undefined') {
				err('Web Audio: AudioWorklet is not available (needs a secure context)');
				return null;
			}
			var ctx = new AC({latencyHint: 'interactive'});
			RackWebAudio.ctx = ctx;
			ctx.onstatechange = () => out(`Web Audio: AudioContext ${ctx.state}`);
			out(`Web Audio: AudioContext created, ${ctx.sampleRate} Hz, state ${ctx.state}, baseLatency ${ctx.baseLatency}`);
			RackWebAudio.nodePromise = ctx.audioWorklet.addModule(locateFile('rack-worklet.js')).then(() => {
				var node = new AudioWorkletNode(ctx, 'rack-worklet', {
					numberOfInputs: 0,
					numberOfOutputs: 1,
					outputChannelCount: [RackWebAudio.channels],
					processorOptions: {
						// The control block and ring are static wasm data, inside the initial memory, so this
						// SharedArrayBuffer (whatever its length after later growth) always covers them.
						buffer: wasmMemory.buffer,
						ctrlPtr: RackWebAudio.ctrlPtr,
						ringPtr: RackWebAudio.ringPtr,
						capacity: RackWebAudio.capacity,
						channels: RackWebAudio.channels,
					},
				});
				node.port.onmessage = (e) => {
					var d = e.data;
					if (d.type == 'fill')
						RackWebAudio.fill = d;
					else if (d.type == 'started')
						out(`Web Audio: worklet started at ${d.sampleRate} Hz`);
				};
				node.onprocessorerror = (e) => err('Web Audio: worklet processor error');
				node.connect(ctx.destination);
				RackWebAudio.node = node;
				return node;
			}).catch((e) => {
				err(`Web Audio: could not load rack-worklet.js: ${e}`);
			});
			return ctx;
		},

		// Diagnostics

		stats() {
			var ctx = RackWebAudio.ctx;
			var c = RackWebAudio.ctrl;
			var s = {
				state: ctx ? ctx.state : 'none',
				sampleRate: ctx ? ctx.sampleRate : 0,
				baseLatency: ctx ? ctx.baseLatency : 0,
				outputLatency: ctx ? ctx.outputLatency : 0,
			};
			if (c) {
				s.write = Atomics.load(c, RackWebAudio.CTRL_WRITE);
				s.read = Atomics.load(c, RackWebAudio.CTRL_READ);
				s.fill = (s.write - s.read) | 0;
				s.underruns = Atomics.load(c, RackWebAudio.CTRL_UNDERRUNS);
				s.quanta = Atomics.load(c, RackWebAudio.CTRL_QUANTA);
				s.primed = Atomics.load(c, RackWebAudio.CTRL_PRIMED);
				s.active = Atomics.load(c, RackWebAudio.CTRL_ACTIVE);
				s.safety = Atomics.load(c, RackWebAudio.CTRL_SAFETY);
				s.blockSize = Atomics.load(c, RackWebAudio.CTRL_BLOCK);
				s.thread = ['stopped', 'clock', 'streaming'][Atomics.load(c, RackWebAudio.CTRL_STATE)];
				s.adapts = Atomics.load(c, RackWebAudio.CTRL_ADAPTS);
				s.burst = Atomics.load(c, RackWebAudio.CTRL_BURST);
				s.browserLatency = Atomics.load(c, RackWebAudio.CTRL_BROWSER_LATENCY) / 1e6;
			}
			s.workletFill = RackWebAudio.fill;
			return s;
		},

		// Measures the output with an AnalyserNode tap: peak frequency (parabolic interpolation over the dB
		// spectrum), and RMS and peak level of the latest fftSize samples (mono downmix).
		// Returns a promise.
		async analyse(fftSize = 32768) {
			var ctx = RackWebAudio.ctx;
			var node = RackWebAudio.node;
			if (!ctx || !node)
				return null;
			var a = RackWebAudio.analyser;
			if (!a || a.fftSize != fftSize) {
				if (a)
					node.disconnect(a);
				a = ctx.createAnalyser();
				a.fftSize = fftSize;
				a.smoothingTimeConstant = 0;
				node.connect(a);
				RackWebAudio.analyser = a;
				// Let the tap fill
				await new Promise((r) => setTimeout(r, 1000 * fftSize / ctx.sampleRate + 100));
			}
			var spec = new Float32Array(a.frequencyBinCount);
			a.getFloatFrequencyData(spec);
			var k = 1;
			for (var i = 2; i < spec.length - 1; i++)
				if (spec[i] > spec[k]) k = i;
			var y0 = spec[k - 1], y1 = spec[k], y2 = spec[k + 1];
			var d = (y0 - 2 * y1 + y2) ? 0.5 * (y0 - y2) / (y0 - 2 * y1 + y2) : 0;
			var binHz = ctx.sampleRate / fftSize;
			var time = new Float32Array(fftSize);
			a.getFloatTimeDomainData(time);
			var sum = 0, peak = 0;
			for (var i = 0; i < time.length; i++) {
				sum += time[i] * time[i];
				peak = Math.max(peak, Math.abs(time[i]));
			}
			return {peakHz: (k + d) * binHz, peakDb: y1, binHz: binHz, rms: Math.sqrt(sum / time.length), peak: peak};
		},
	},

	// Called once from rtaudioInit() on the main thread.
	rack_webaudio_init__deps: ['$RackWebAudio'],
	rack_webaudio_init__proxy: 'sync',
	rack_webaudio_init: () => {
		RackWebAudio.installGestureListeners();
	},

	// Returns the PTHREAD_POOL_SIZE link setting (a number or a JS expression).
	rack_webaudio_pool_size: () => {{{ PTHREAD_POOL_SIZE }}},

	// Opens the output: creates the AudioContext and worklet if needed and resumes the context if allowed.
	// Returns the context's sample rate, or 0 on failure.
	rack_webaudio_open__deps: ['$RackWebAudio'],
	rack_webaudio_open__proxy: 'sync',
	rack_webaudio_open: (ctrlPtr, ringPtr, capacity, channels) => {
		RackWebAudio.installGestureListeners();
		if (RackWebAudio.ctx && RackWebAudio.ctrlPtr != ctrlPtr) {
			err('Web Audio: control block moved');
			return 0;
		}
		RackWebAudio.ctrlPtr = ctrlPtr;
		RackWebAudio.ringPtr = ringPtr;
		RackWebAudio.capacity = capacity;
		RackWebAudio.channels = channels;
		RackWebAudio.ctrl = new Int32Array(wasmMemory.buffer, ctrlPtr, RackWebAudio.CTRL_LEN);
		var ctx;
		try {
			ctx = RackWebAudio.createContext();
		}
		catch (e) {
			err(`Web Audio: could not create AudioContext: ${e}`);
			return 0;
		}
		if (!ctx)
			return 0;
		// Frames per browser audio callback, which the device thread uses for its initial buffering margin
		var burst = Math.round((ctx.baseLatency || 0) * ctx.sampleRate);
		Atomics.store(RackWebAudio.ctrl, RackWebAudio.CTRL_BURST, burst);
		// The browser's own output latency, for scheduling MIDI output in step with the audio
		var updateLatency = () => {
			var lat = (ctx.baseLatency || 0) + (ctx.outputLatency || 0);
			Atomics.store(RackWebAudio.ctrl, RackWebAudio.CTRL_BROWSER_LATENCY, Math.round(lat * 1e6));
		};
		updateLatency();
		if (!RackWebAudio.latencyTimer)
			RackWebAudio.latencyTimer = setInterval(updateLatency, 1000);
		RackWebAudio.wanted = true;
		// Succeeds without a gesture if the page already had user activation (or autoplay is allowed);
		// otherwise the gesture listeners resume it later.
		RackWebAudio.resume();
		return ctx.sampleRate;
	},

	rack_webaudio_close__deps: ['$RackWebAudio'],
	rack_webaudio_close__proxy: 'sync',
	rack_webaudio_close: () => {
		RackWebAudio.wanted = false;
		// Suspend a little later, so that the close/open sequences of patch loading do not toggle the context
		clearTimeout(RackWebAudio.suspendTimer);
		RackWebAudio.suspendTimer = setTimeout(() => {
			var ctx = RackWebAudio.ctx;
			if (ctx && !RackWebAudio.wanted && ctx.state == 'running')
				ctx.suspend().catch((e) => {});
		}, 1000);
	},
};

addToLibrary(LibraryRackWebAudio);
