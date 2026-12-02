// Page side of Rack's Web MIDI driver (wasm/src/webmidi.cpp). Linked with --js-library.
//
// MIDI access is requested lazily: the first time Rack asks for the device list (e.g. when a MIDI module's device
// menu opens), or at startup if the origin already holds the "midi" permission, so no permission prompt appears
// at page load. Ports get stable integer IDs (per MIDIPort.id, never reused) so hot-plugging does not renumber
// devices. All functions here run on the main thread (C calls are proxied).
//
// window.RackWebMIDI is exposed for diagnostics and tests: RackWebMIDI.stats(), RackWebMIDI.addVirtualInput(name),
// RackWebMIDI.simulateInput(id, bytes).

var LibraryRackWebMIDI = {
	$RackWebMIDI__deps: ['rack_webmidi_on_message', 'rack_webmidi_buffer', 'rack_webmidi_buffer_size'],
	$RackWebMIDI: {
		access: null,
		// 0 not requested, 1 pending, 2 granted, 3 denied or unavailable
		status: 0,
		// kind ('input' or 'output') -> Map(MIDIPort.id -> int id)
		ids: {input: new Map(), output: new Map()},
		// kind -> Map(int id -> {port, name, connected, virtual})
		ports: {input: new Map(), output: new Map()},
		nextId: {input: 0, output: 0},
		openInputs: new Set(),
		messagesIn: 0,
		messagesOut: 0,

		init() {
			globalThis.RackWebMIDI = RackWebMIDI;
			// If the permission is already granted, request access now: it resolves without a prompt, and devices
			// are then listed by the time a patch or menu asks.
			try {
				if (navigator.permissions && navigator.requestMIDIAccess) {
					navigator.permissions.query({name: 'midi'}).then((st) => {
						if (st.state == 'granted')
							RackWebMIDI.request();
					}).catch((e) => {});
				}
			}
			catch (e) {}
		},

		request() {
			if (RackWebMIDI.status != 0)
				return RackWebMIDI.status;
			if (typeof navigator == 'undefined' || !navigator.requestMIDIAccess) {
				out('Web MIDI: not available in this browser');
				RackWebMIDI.status = 3;
				return RackWebMIDI.status;
			}
			RackWebMIDI.status = 1;
			out('Web MIDI: requesting access');
			navigator.requestMIDIAccess({sysex: false}).then((access) => {
				RackWebMIDI.access = access;
				RackWebMIDI.status = 2;
				access.onstatechange = (e) => RackWebMIDI.onStateChange(e);
				RackWebMIDI.scan();
				out(`Web MIDI: access granted, ${access.inputs.size} inputs, ${access.outputs.size} outputs`);
			}).catch((e) => {
				RackWebMIDI.status = 3;
				out(`Web MIDI: access denied: ${e}`);
			});
			return RackWebMIDI.status;
		},

		register(kind, port) {
			var id = RackWebMIDI.ids[kind].get(port.id);
			if (id === undefined) {
				id = RackWebMIDI.nextId[kind]++;
				RackWebMIDI.ids[kind].set(port.id, id);
			}
			var name = port.name || `${kind} ${id}`;
			RackWebMIDI.ports[kind].set(id, {port: port, name: name, connected: port.state == 'connected', virtual: false});
			return id;
		},

		scan() {
			var access = RackWebMIDI.access;
			if (!access)
				return;
			for (var kind of ['input', 'output']) {
				// Mark all hardware ports disconnected, then re-register the ones present
				for (var e of RackWebMIDI.ports[kind].values())
					if (!e.virtual) e.connected = false;
				var map = (kind == 'input') ? access.inputs : access.outputs;
				map.forEach((port) => RackWebMIDI.register(kind, port));
			}
			// Re-attach handlers of open inputs (e.g. a device that was unplugged and plugged back in)
			for (var id of RackWebMIDI.openInputs)
				RackWebMIDI.attachInput(id);
		},

		onStateChange(e) {
			var p = e.port;
			out(`Web MIDI: ${p.type} "${p.name}" ${p.state}`);
			RackWebMIDI.scan();
		},

		attachInput(id) {
			var e = RackWebMIDI.ports.input.get(id);
			if (!e || e.virtual || !e.port || !e.connected)
				return;
			// Setting onmidimessage opens the port implicitly
			e.port.onmidimessage = (ev) => RackWebMIDI.deliver(id, ev.data, ev.timeStamp);
		},

		// Passes one message to Rack. timeStamp is a DOMHighResTimeStamp on the page's performance timeline.
		deliver(id, data, timeStamp) {
			var n = data.length;
			if (!n || !RackWebMIDI.openInputs.has(id))
				return;
			var size = _rack_webmidi_buffer_size();
			if (n > size)
				return;
			var ptr = _rack_webmidi_buffer();
			new Uint8Array(wasmMemory.buffer, ptr, n).set(data);
			var age = (typeof timeStamp == 'number' && timeStamp > 0) ? (performance.now() - timeStamp) / 1000 : 0;
			RackWebMIDI.messagesIn++;
			_rack_webmidi_on_message(id, ptr, n, age);
		},

		// Test helpers (headless browsers have no MIDI devices)

		addVirtualInput(name) {
			var id = RackWebMIDI.nextId.input++;
			RackWebMIDI.ports.input.set(id, {port: null, name: name, connected: true, virtual: true});
			return id;
		},

		// A virtual output that records what Rack sends: RackWebMIDI.virtualSent = [{bytes, delayMs}]
		addVirtualOutput(name) {
			var id = RackWebMIDI.nextId.output++;
			RackWebMIDI.virtualSent = [];
			RackWebMIDI.virtualDelays = [];
			var port = {
				send: (data, timestamp) => RackWebMIDI.virtualSent.push({bytes: Array.from(data), delayMs: (timestamp === undefined) ? 0 : timestamp - performance.now()}),
				open: () => Promise.resolve(),
				close: () => Promise.resolve(),
			};
			RackWebMIDI.ports.output.set(id, {port: port, name: name, connected: true, virtual: true});
			return id;
		},

		simulateInput(id, bytes) {
			RackWebMIDI.deliver(id, Uint8Array.from(bytes), performance.now());
			return RackWebMIDI.messagesIn;
		},

		stats() {
			var list = (kind) => Array.from(RackWebMIDI.ports[kind].entries()).map(([id, e]) => ({id: id, name: e.name, connected: e.connected, virtual: e.virtual}));
			return {status: ['none', 'pending', 'granted', 'denied'][RackWebMIDI.status], inputs: list('input'), outputs: list('output'), openInputs: Array.from(RackWebMIDI.openInputs), messagesIn: RackWebMIDI.messagesIn, messagesOut: RackWebMIDI.messagesOut};
		},
	},

	rack_webmidi_init__deps: ['$RackWebMIDI'],
	rack_webmidi_init__proxy: 'sync',
	rack_webmidi_init: () => {
		RackWebMIDI.init();
	},

	// Starts the access request if not done yet. Returns 0 none, 1 pending, 2 granted, 3 denied.
	rack_webmidi_request__deps: ['$RackWebMIDI'],
	rack_webmidi_request__proxy: 'sync',
	rack_webmidi_request: () => RackWebMIDI.request(),

	// Writes the IDs of connected ports into out[0..max). Returns the count.
	rack_webmidi_get_ids__deps: ['$RackWebMIDI'],
	rack_webmidi_get_ids__proxy: 'sync',
	rack_webmidi_get_ids: (output, outPtr, max) => {
		var kind = output ? 'output' : 'input';
		var n = 0;
		var view = new Int32Array(wasmMemory.buffer, outPtr, max);
		for (var [id, e] of RackWebMIDI.ports[kind]) {
			if (!e.connected)
				continue;
			if (n >= max)
				break;
			view[n++] = id;
		}
		return n;
	},

	// Writes the port name (UTF-8, NUL-terminated) into buf. Returns 0 if the ID is unknown.
	rack_webmidi_get_name__deps: ['$RackWebMIDI', '$stringToUTF8'],
	rack_webmidi_get_name__proxy: 'sync',
	rack_webmidi_get_name: (output, id, buf, len) => {
		var e = RackWebMIDI.ports[output ? 'output' : 'input'].get(id);
		if (!e)
			return 0;
		stringToUTF8(e.name, buf, len);
		return 1;
	},

	// Returns 1 if the port exists and is connected.
	rack_webmidi_open_input__deps: ['$RackWebMIDI'],
	rack_webmidi_open_input__proxy: 'sync',
	rack_webmidi_open_input: (id) => {
		var e = RackWebMIDI.ports.input.get(id);
		if (!e || !e.connected)
			return 0;
		RackWebMIDI.openInputs.add(id);
		RackWebMIDI.attachInput(id);
		return 1;
	},

	rack_webmidi_close_input__deps: ['$RackWebMIDI'],
	rack_webmidi_close_input__proxy: 'sync',
	rack_webmidi_close_input: (id) => {
		RackWebMIDI.openInputs.delete(id);
		var e = RackWebMIDI.ports.input.get(id);
		if (e && e.port) {
			e.port.onmidimessage = null;
			e.port.close().catch((err) => {});
		}
	},

	rack_webmidi_open_output__deps: ['$RackWebMIDI'],
	rack_webmidi_open_output__proxy: 'sync',
	rack_webmidi_open_output: (id) => {
		var e = RackWebMIDI.ports.output.get(id);
		if (!e || !e.connected)
			return 0;
		if (e.port)
			e.port.open().catch((err) => out(`Web MIDI: could not open output "${e.name}": ${err}`));
		return 1;
	},

	rack_webmidi_close_output__deps: ['$RackWebMIDI'],
	rack_webmidi_close_output__proxy: 'sync',
	rack_webmidi_close_output: (id) => {
		var e = RackWebMIDI.ports.output.get(id);
		if (e && e.port)
			e.port.close().catch((err) => {});
	},

	// Main thread only. delay is in seconds from now; <= 0 sends immediately.
	rack_webmidi_send__deps: ['$RackWebMIDI'],
	rack_webmidi_send: (id, ptr, len, delay) => {
		var e = RackWebMIDI.ports.output.get(id);
		if (!e || !e.port || !e.connected)
			return;
		if (e.virtual)
			RackWebMIDI.virtualDelays.push(delay);
		// Copy out of the SharedArrayBuffer: MIDIOutput.send() does not accept shared views
		var data = new Uint8Array(new Uint8Array(wasmMemory.buffer, ptr, len));
		try {
			if (delay > 0)
				e.port.send(data, performance.now() + delay * 1000);
			else
				e.port.send(data);
			RackWebMIDI.messagesOut++;
		}
		catch (err) {
			// Invalid or partial messages throw; drop them like RtMidi does.
		}
	},
};

addToLibrary(LibraryRackWebMIDI);
