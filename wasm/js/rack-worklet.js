// AudioWorkletProcessor for Rack's Web Audio driver (wasm/src/webaudio.cpp).
//
// Plain JS, no Emscripten runtime. The "Web Audio" device thread renders Rack's audio block by block into a
// single-producer/single-consumer ring buffer in the wasm SharedArrayBuffer; this processor copies one render
// quantum per process() call out of it, and wakes the device thread with Atomics.notify.
//
// Memory growth: the processor receives the wasm memory's SharedArrayBuffer once, at construction. After
// memory.grow the old SharedArrayBuffer object keeps its old length but still aliases the same memory, so views
// over ranges that existed at construction stay valid. The control block and ring are static arrays in the wasm
// data/bss segment, which is always inside the initial memory, so the views created here never go stale.
//
// Control block layout (Int32Array slots). Must match webaudio.cpp and library_webaudio.js.
const CTRL_WRITE = 0; // frames written by the device thread (wraps at 2^32)
const CTRL_READ = 1; // frames consumed here (wraps at 2^32). The device thread waits on this slot.
const CTRL_UNDERRUNS = 2; // quanta output as silence because the ring was short, while primed
const CTRL_QUANTA = 3; // process() calls, heartbeat for the device thread
const CTRL_PRIMED = 4; // set here when data first arrives; cleared by the device thread when the stream (re)starts
const CTRL_ACTIVE = 5; // 1 while a device is open
// 6 to 10 are used only by webaudio.cpp and library_webaudio.js
const CTRL_LEN = 16;

class RackProcessor extends AudioWorkletProcessor {
	constructor(options) {
		super();
		const o = options.processorOptions;
		this.ctrl = new Int32Array(o.buffer, o.ctrlPtr, CTRL_LEN);
		this.channels = o.channels;
		this.capacity = o.capacity;
		this.mask = o.capacity - 1;
		this.ring = new Float32Array(o.buffer, o.ringPtr, o.capacity * o.channels);
		// Fill statistics, posted to the page about twice a second
		this.statQuanta = 0;
		this.statFillSum = 0;
		this.statFillMin = 1e9;
		this.statFillMax = 0;
		this.statEvery = Math.max(1, Math.round(sampleRate / 128 / 2));
		this.port.postMessage({type: "started", sampleRate});
	}

	process(inputs, outputs) {
		const out = outputs[0];
		const n = out[0].length;
		const ctrl = this.ctrl;
		Atomics.add(ctrl, CTRL_QUANTA, 1);

		const r = Atomics.load(ctrl, CTRL_READ);
		const w = Atomics.load(ctrl, CTRL_WRITE);
		const avail = (w - r) | 0;
		const active = Atomics.load(ctrl, CTRL_ACTIVE);

		if (active && avail >= n) {
			const ring = this.ring;
			const ch = this.channels;
			const mask = this.mask;
			for (let c = 0; c < out.length; c++) {
				const dst = out[c];
				const src = c < ch ? c : ch - 1;
				let pos = r;
				for (let i = 0; i < n; i++, pos++)
					dst[i] = ring[(pos & mask) * ch + src];
			}
			Atomics.store(ctrl, CTRL_READ, (r + n) | 0);
			if (!Atomics.load(ctrl, CTRL_PRIMED))
				Atomics.store(ctrl, CTRL_PRIMED, 1);
		}
		else {
			for (let c = 0; c < out.length; c++)
				out[c].fill(0);
			if (active && Atomics.load(ctrl, CTRL_PRIMED))
				Atomics.add(ctrl, CTRL_UNDERRUNS, 1);
		}
		// Wake the device thread: it waits on CTRL_READ for space, and watches CTRL_QUANTA as a heartbeat
		Atomics.notify(ctrl, CTRL_READ);

		// Statistics: frames buffered at the start of each quantum
		if (active) {
			this.statFillSum += avail;
			if (avail < this.statFillMin) this.statFillMin = avail;
			if (avail > this.statFillMax) this.statFillMax = avail;
			if (++this.statQuanta >= this.statEvery) {
				this.port.postMessage({type: "fill", avg: this.statFillSum / this.statQuanta, min: this.statFillMin, max: this.statFillMax, quanta: this.statQuanta});
				this.statQuanta = 0;
				this.statFillSum = 0;
				this.statFillMin = 1e9;
				this.statFillMax = 0;
			}
		}
		return true;
	}
}

registerProcessor("rack-worklet", RackProcessor);
