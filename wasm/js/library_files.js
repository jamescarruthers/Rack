// Browser side of file handling for the wasm build (WP4). See wasm/include/wasm/files.hpp.
//
// - Mounts IDBFS at /user before main() runs and loads it from IndexedDB (a run dependency holds main()).
// - Persists /user to IndexedDB: the IDBFS autoPersist hooks (file close, rename, unlink, mkdir, ...) call
//   IDBFS.queuePersist, which is replaced here by a debounced persist. The persist keeps the set of
//   entries IndexedDB confirmed last, so it can issue all requests synchronously in one explicitly
//   committed transaction; this lets the beforeunload/pagehide/visibilitychange handlers save the patch
//   and settings and still reach IndexedDB while the page is being unloaded.
// - Dialogs (alert/confirm/prompt), file chooser, colour picker, downloads, drag and drop,
//   "leave page?" prompt when the patch has unsaved changes, window.open.

addToLibrary({
	$RackFiles__deps: ['$FS', '$IDBFS', '$PATH', '$addOnPreRun', '$addRunDependency', '$removeRunDependency', '$stringToNewUTF8', 'free',
		'rack_wasm_file_opened', 'rack_wasm_color_picked', 'rack_wasm_drop', 'rack_wasm_flush_files', 'rack_wasm_is_unsaved'],
	$RackFiles__postset: 'addOnPreRun(() => RackFiles.init());',
	$RackFiles: {
		userDir: '/user',
		mount: null,
		// Map of path -> {timestamp} as last written to IndexedDB, or null if unknown (then a full syncfs is used)
		remote: null,
		seq: 0,
		confirmedSeq: 0,
		populating: false,
		timer: 0,
		debounceMs: 500,
		reloading: false,
		lastFlushTime: 0,

		init() {
			if (ENVIRONMENT_IS_PTHREAD) return;
			var dir = RackFiles.userDir;
			FS.mkdirTree(dir);
			FS.mount(IDBFS, {autoPersist: true}, dir);
			RackFiles.mount = FS.lookupPath(dir).node.mount;
			// Every change under /user goes through here (see IDBFS.mount with autoPersist)
			IDBFS.queuePersist = (mount) => RackFiles.requestSync();

			addRunDependency('rack-idbfs');
			RackFiles.populating = true;
			IDBFS.syncfs(RackFiles.mount, true, (err) => {
				RackFiles.populating = false;
				if (err) {
					console.error('[files] Could not load ' + dir + ' from IndexedDB:', err);
				}
				else {
					IDBFS.getLocalSet(RackFiles.mount, (err, local) => {
						RackFiles.remote = err ? null : local.entries;
						console.info('[files] Loaded ' + dir + ' from IndexedDB (' + local.entries.size + ' entries)');
					});
				}
				removeRunDependency('rack-idbfs');
			});

			RackFiles.installListeners();
		},

		requestSync() {
			if (RackFiles.populating || !RackFiles.mount) return;
			if (RackFiles.timer) return;
			RackFiles.timer = setTimeout(() => {
				RackFiles.timer = 0;
				RackFiles.persistNow();
			}, RackFiles.debounceMs);
		},

		// Writes changed entries of /user to IndexedDB. All requests are issued before this returns.
		persistNow(callback) {
			if (RackFiles.timer) {
				clearTimeout(RackFiles.timer);
				RackFiles.timer = 0;
			}
			var mount = RackFiles.mount;
			if (!mount || RackFiles.populating) {
				callback?.(null);
				return;
			}
			var db = IDBFS.dbs.get(mount.mountpoint);
			IDBFS.getLocalSet(mount, (err, local) => {
				if (err) {
					console.error('[files] Could not list ' + mount.mountpoint, err);
					callback?.(err);
					return;
				}
				var seq = ++RackFiles.seq;
				var done = (err) => {
					if (err) {
						console.error('[files] Could not write ' + mount.mountpoint + ' to IndexedDB:', err);
						RackFiles.remote = null;
					}
					else if (seq > RackFiles.confirmedSeq) {
						// IndexedDB commits readwrite transactions on a store in order, so the newest one wins
						RackFiles.confirmedSeq = seq;
						RackFiles.remote = local.entries;
					}
					callback?.(err || null);
				};
				if (!db || !RackFiles.remote) {
					// Unknown remote state: compare with IndexedDB first (asynchronous)
					IDBFS.syncfs(mount, false, done);
					return;
				}
				try {
					RackFiles.writeRemote(db, local.entries, RackFiles.remote, done);
				}
				catch (e) {
					done(e);
				}
			});
		},

		// Like IDBFS.reconcile() from local to remote, against the last confirmed remote set (entries of an
		// unconfirmed transaction are simply sent again). Commits explicitly, so the transaction completes
		// even if the page is unloaded right after this returns (pagehide, or a beforeunload dialog).
		writeRemote(db, localEntries, remoteEntries, callback) {
			var create = [];
			for (var [path, e] of localEntries) {
				var e2 = remoteEntries.get(path);
				if (!e2 || e['timestamp'].getTime() != e2['timestamp'].getTime()) create.push(path);
			}
			var remove = [];
			for (var path of remoteEntries.keys()) {
				if (!localEntries.has(path)) remove.push(path);
			}
			if (!create.length && !remove.length) return callback(null);

			var tx = db.transaction(['FILE_DATA'], 'readwrite');
			var store = tx.objectStore('FILE_DATA');
			var failed = false;
			var fail = (err) => {
				if (failed) return;
				failed = true;
				callback(err || new Error('IndexedDB transaction aborted'));
			};
			tx.onerror = (e) => {
				fail(e.target.error);
				e.preventDefault();
			};
			tx.onabort = (e) => fail(e.target.error);
			tx.oncomplete = () => {
				if (!failed) callback(null);
			};
			// Parents before children
			for (var path of create.sort()) {
				IDBFS.loadLocalEntry(path, (err, entry) => {
					if (err) return fail(err);
					store.put(entry, path);
				});
			}
			for (var path of remove) store.delete(path);
			if (tx.commit) tx.commit();
		},

		// Saves the autosave patch and settings (C++), then persists. Safe to call at any time.
		flush(callback) {
			var now = Date.now();
			if (runtimeInitialized && now - RackFiles.lastFlushTime > 1000) {
				RackFiles.lastFlushTime = now;
				try {
					_rack_wasm_flush_files();
				}
				catch (e) {
					console.error('[files] flush failed', e);
				}
			}
			RackFiles.persistNow(callback);
		},

		reload() {
			RackFiles.reloading = true;
			RackFiles.lastFlushTime = 0;
			RackFiles.flush(() => location.reload());
		},

		// Writes `data` to `dir`/`name` in MEMFS and returns the path. With `clear`, removes the files
		// previously written to `dir`.
		writeTemp(dir, name, data, clear) {
			FS.mkdirTree(dir);
			if (clear) {
				for (var entry of FS.readdir(dir)) {
					if (entry === '.' || entry === '..') continue;
					try {
						FS.unlink(dir + '/' + entry);
					}
					catch (e) {}
				}
			}
			name = String(name).replace(/[\/\\\x00]/g, '_') || 'file';
			var path = dir + '/' + name;
			FS.writeFile(path, data);
			return path;
		},

		// Browsers open a file chooser or colour picker only while the page has transient user activation (about
		// 5 s after a click or key press in Chrome). Rack's menu actions run inside the mouseup handler, so this
		// usually holds, but not when a confirm() came first and the user took longer to answer it (File > Open
		// with unsaved changes). Then a small in-page prompt asks for one more click, which runs `action` from
		// inside that click's handler. Without the User Activation API (older browsers) `action` runs directly.
		withActivation(message, buttonText, action, cancel) {
			var ua = navigator.userActivation;
			if (!ua || ua.isActive) {
				action();
				return;
			}
			RackFiles.showActivationPrompt(message, buttonText, action, cancel);
		},

		activationClose: null,

		showActivationPrompt(message, buttonText, action, cancel) {
			// A newer request replaces a pending one, which is cancelled
			RackFiles.activationClose?.(true);
			var box = document.createElement('div');
			box.id = 'rack-activation';
			box.setAttribute('role', 'dialog');
			box.style.cssText = 'position:fixed;left:50%;top:40%;transform:translate(-50%,-50%);z-index:1000;' +
				'background:#333;color:#eee;font:14px sans-serif;padding:16px 20px;border-radius:6px;' +
				'box-shadow:0 4px 24px rgba(0,0,0,.6);display:flex;gap:12px;align-items:center;';
			var text = document.createElement('span');
			text.textContent = message;
			var ok = document.createElement('button');
			ok.textContent = buttonText;
			var no = document.createElement('button');
			no.textContent = 'Cancel';
			for (var b of [ok, no])
				b.style.cssText = 'font:14px sans-serif;padding:6px 14px;border-radius:4px;border:1px solid #666;background:#444;color:#eee;cursor:pointer;';
			ok.style.background = '#2a5d9f';
			box.append(text, ok, no);
			var close = (cancelled) => {
				if (RackFiles.activationClose !== close) return;
				RackFiles.activationClose = null;
				box.remove();
				if (cancelled) cancel?.();
			};
			RackFiles.activationClose = close;
			ok.addEventListener('click', () => {
				close(false);
				action();
			});
			no.addEventListener('click', () => close(true));
			// Keep Rack (emscripten-glfw listens on document) from seeing keys and clicks meant for the prompt
			for (var type of ['keydown', 'keyup', 'keypress', 'mousedown', 'mouseup', 'wheel']) {
				box.addEventListener(type, (e) => {
					e.stopPropagation();
					if (e.type == 'keydown' && e.key == 'Escape')
						close(true);
				});
			}
			document.body.appendChild(box);
			ok.focus();
			console.info('[files] ' + message + ': waiting for a click (no user activation left)');
		},

		download(path) {
			var data;
			try {
				data = FS.readFile(path);
			}
			catch (e) {
				console.error('[files] Cannot download ' + path, e);
				return;
			}
			if (path.startsWith('/tmp/export/')) {
				try {
					FS.unlink(path);
				}
				catch (e) {}
			}
			var name = PATH.basename(path);
			var url = URL.createObjectURL(new Blob([data], {type: 'application/octet-stream'}));
			var a = document.createElement('a');
			a.href = url;
			a.download = name;
			a.style.display = 'none';
			document.body.appendChild(a);
			a.click();
			a.remove();
			setTimeout(() => URL.revokeObjectURL(url), 60 * 1000);
			console.info('[files] Download ' + name + ' (' + data.length + ' bytes)');
		},

		// Downloads the files that code writes into `dir` after osdialog_file(OSDIALOG_SAVE) answered, unless the
		// caller downloads it itself with wasm::offerDownload() (Rack's own call sites do). Plugins written for the
		// desktop just write the file, so without this their "Save ..." items would write into the virtual
		// filesystem and nothing more. A file is taken once it has been written after the answer and is no longer
		// open. The first check runs as a microtask, i.e. right after the menu action that called osdialog_file()
		// returned, still inside the input event (with user activation); later checks poll for 15 s for code that
		// writes the file later.
		saveWatch: null,

		watchSave(dir) {
			var w = {dir: dir, since: Date.now(), deadline: Date.now() + 15000, handled: false, taken: new Set()};
			RackFiles.saveWatch = w;
			var tick = () => {
				if (RackFiles.saveWatch !== w || w.handled)
					return;
				if (RackFiles.checkSave(w) || Date.now() > w.deadline) {
					RackFiles.saveWatch = null;
					return;
				}
				setTimeout(tick, 200);
			};
			queueMicrotask(tick);
		},

		// Downloads new closed files in w.dir. Returns true when done (something downloaded, nothing still open).
		checkSave(w) {
			var names;
			try {
				names = FS.readdir(w.dir);
			}
			catch (e) {
				return false;
			}
			var found = false, open = false;
			for (var name of names) {
				if (name === '.' || name === '..') continue;
				var path = w.dir + '/' + name;
				if (w.taken.has(path)) continue;
				var node;
				try {
					node = FS.lookupPath(path).node;
				}
				catch (e) {
					continue;
				}
				if (!FS.isFile(node.mode) || FS.stat(path).mtime.getTime() < w.since) continue;
				if (FS.streams.some((s) => s && s.node === node)) {
					open = true;
					continue;
				}
				w.taken.add(path);
				RackFiles.download(path);
				found = true;
			}
			return found && !open;
		},

		callWithString(fn, ...args) {
			// The last argument is a JS string (or null), passed as a temporary C string
			var s = args.pop();
			var p = (s === null || s === undefined) ? 0 : stringToNewUTF8(s);
			try {
				fn(...args, p);
			}
			catch (e) {
				console.error('[files] callback failed', e);
			}
			finally {
				if (p) _free(p);
			}
		},

		installListeners() {
			// Drag and drop of files anywhere on the page. GLFW's drop callback is not implemented by the
			// Emscripten GLFW port, so the files are written to /tmp/drop/ and passed to Rack's drop handler.
			var hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
			window.addEventListener('dragover', (e) => {
				if (!hasFiles(e)) return;
				e.preventDefault();
				e.dataTransfer.dropEffect = 'copy';
			});
			window.addEventListener('drop', async (e) => {
				if (!hasFiles(e)) return;
				e.preventDefault();
				// The DataTransfer is only readable during the event
				var files = Array.from(e.dataTransfer.files);
				var canvas = Module['canvas'];
				var rect = canvas ? canvas.getBoundingClientRect() : {left: 0, top: 0};
				var x = e.clientX - rect.left;
				var y = e.clientY - rect.top;
				var paths = [];
				for (var file of files) {
					try {
						var data = new Uint8Array(await file.arrayBuffer());
						paths.push(RackFiles.writeTemp('/tmp/drop', file.name, data, false));
					}
					catch (err) {
						console.error('[files] Could not read dropped file ' + file.name, err);
					}
				}
				if (!paths.length || !runtimeInitialized) return;
				console.info('[files] Dropped ' + paths.join(', '));
				RackFiles.callWithString(_rack_wasm_drop, x, y, paths.join('\n'));
			});

			// Save state when the page is hidden or unloaded. pagehide is the last reliable event; the
			// IndexedDB requests issued there are committed by the browser after the page is gone.
			document.addEventListener('visibilitychange', () => {
				if (document.visibilityState === 'hidden') RackFiles.flush();
			});
			window.addEventListener('pagehide', () => {
				RackFiles.lastFlushTime = 0;
				RackFiles.flush();
			});
			// Ask before leaving if the patch has unsaved changes. (The autosave restores it on the next
			// visit anyway, but it has not been saved or downloaded as a file.)
			window.addEventListener('beforeunload', (e) => {
				if (RackFiles.reloading || !runtimeInitialized) return;
				RackFiles.flush();
				var unsaved = 0;
				try {
					unsaved = _rack_wasm_is_unsaved();
				}
				catch (err) {}
				if (unsaved) {
					e.preventDefault();
					e.returnValue = '';
				}
			});
		},
	},

	rack_files_request_sync__deps: ['$RackFiles'],
	rack_files_request_sync__proxy: 'sync',
	rack_files_request_sync: () => RackFiles.requestSync(),

	rack_files_persist_now__deps: ['$RackFiles'],
	rack_files_persist_now__proxy: 'sync',
	rack_files_persist_now: () => RackFiles.persistNow(),

	rack_files_reload__deps: ['$RackFiles'],
	rack_files_reload__proxy: 'sync',
	rack_files_reload: () => RackFiles.reload(),

	// Opens the browser's file chooser. Calls rack_wasm_file_opened(id, path) when a file was chosen and
	// copied into /tmp/upload/, or rack_wasm_file_opened(id, NULL) when cancelled.
	rack_files_open__deps: ['$RackFiles', '$UTF8ToString'],
	rack_files_open__proxy: 'sync',
	rack_files_open: (id, acceptPtr) => {
		var input = document.createElement('input');
		input.type = 'file';
		input.accept = UTF8ToString(acceptPtr);
		input.style.display = 'none';
		document.body.appendChild(input);
		var finished = false;
		var finish = (path) => {
			if (finished) return;
			finished = true;
			input.remove();
			RackFiles.callWithString(_rack_wasm_file_opened, id, path);
		};
		input.addEventListener('change', async () => {
			var file = input.files && input.files[0];
			if (!file) return finish(null);
			try {
				var data = new Uint8Array(await file.arrayBuffer());
				var path = RackFiles.writeTemp('/tmp/upload', file.name, data, true);
				console.info('[files] Opened ' + file.name + ' (' + data.length + ' bytes) as ' + path);
				finish(path);
			}
			catch (e) {
				console.error('[files] Could not read ' + file.name, e);
				finish(null);
			}
		});
		input.addEventListener('cancel', () => finish(null));
		RackFiles.withActivation('Open a file', 'Choose file\u2026', () => input.click(), () => finish(null));
	},

	// Opens the browser's colour picker. Calls rack_wasm_color_picked(id, r, g, b) when a colour was chosen.
	rack_files_pick_color__deps: ['$RackFiles'],
	rack_files_pick_color__proxy: 'sync',
	rack_files_pick_color: (id, r, g, b) => {
		var hex = (v) => ('0' + (v & 255).toString(16)).slice(-2);
		document.getElementById('rack-color-input')?.remove();
		var input = document.createElement('input');
		input.type = 'color';
		input.id = 'rack-color-input';
		input.value = '#' + hex(r) + hex(g) + hex(b);
		// Invisible but present in the layout, so the picker opens near the top left of the page
		input.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;border:0;padding:0;';
		document.body.appendChild(input);
		input.addEventListener('change', () => {
			var v = input.value;
			input.remove();
			var m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(v);
			if (!m || !runtimeInitialized) return;
			try {
				_rack_wasm_color_picked(id, parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16));
			}
			catch (e) {
				console.error('[files] colour callback failed', e);
			}
		});
		RackFiles.withActivation('Choose a colour', 'Choose colour\u2026', () => input.click(), () => input.remove());
	},

	// Offers a file of the virtual filesystem as a browser download. Files in /tmp/export/ are removed.
	rack_files_download__deps: ['$RackFiles', '$UTF8ToString'],
	rack_files_download__proxy: 'sync',
	rack_files_download: (pathPtr) => {
		// The caller downloads the file itself, so the save watcher (see watchSave) has nothing to do
		if (RackFiles.saveWatch) RackFiles.saveWatch.handled = true;
		RackFiles.download(UTF8ToString(pathPtr));
	},

	// Called by osdialog_file(OSDIALOG_SAVE) after it answered with a path in `dir`.
	rack_files_watch_save__deps: ['$RackFiles', '$UTF8ToString'],
	rack_files_watch_save__proxy: 'sync',
	rack_files_watch_save: (dirPtr) => RackFiles.watchSave(UTF8ToString(dirPtr)),

	// Synchronous browser dialogs. Buttons: 0 OK, 1 OK/Cancel, 2 Yes/No. Returns 1 for OK/Yes.
	rack_dialog_message__deps: ['$UTF8ToString'],
	rack_dialog_message__proxy: 'sync',
	rack_dialog_message: (level, buttons, msgPtr) => {
		var msg = msgPtr ? UTF8ToString(msgPtr) : '';
		if (buttons == 0) {
			alert(msg);
			return 1;
		}
		return confirm(msg) ? 1 : 0;
	},

	// Returns a malloc'd string, or NULL if cancelled.
	rack_dialog_prompt__deps: ['$UTF8ToString', '$stringToNewUTF8'],
	rack_dialog_prompt__proxy: 'sync',
	rack_dialog_prompt: (msgPtr, textPtr) => {
		var r = prompt(msgPtr ? UTF8ToString(msgPtr) : '', textPtr ? UTF8ToString(textPtr) : '');
		return (r === null) ? 0 : stringToNewUTF8(r);
	},

	rack_open_url__deps: ['$UTF8ToString'],
	rack_open_url__proxy: 'sync',
	rack_open_url: (urlPtr) => {
		var url = UTF8ToString(urlPtr);
		if (!/^(https?|mailto):/i.test(url)) {
			console.warn('[files] Not opening ' + url);
			return;
		}
		window.open(url, '_blank', 'noopener');
	},
});
