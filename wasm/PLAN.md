# Rack in the browser: Emscripten port plan

Goal: build this repository (VCV Rack 2 Free, C++) to WebAssembly with Emscripten so it runs in a
desktop browser with Core and Fundamental modules, working audio output, MIDI input, and patch
load/save. The native builds must keep working unchanged.

Reference: Cardinal (https://github.com/DISTRHO/Cardinal) ships a browser build of Rack. It wraps
Rack in the DPF framework, which we do not use, but its `src/override/`, `src/custom/`,
`deps/Makefile` and `src/Makefile.cardinal.mk` show working answers to most problems below.

## 1. Ground rules

1. All new files live under `wasm/`. Native build files (`Makefile`, `compile.mk`, `arch.mk`,
   `dep/Makefile`) are not edited.
2. Changes to existing sources in `src/`, `include/`, `adapters/` are allowed only inside
   `#if defined ARCH_WASM` / `#if !defined ARCH_WASM` guards, and kept as small as possible.
   Prefer replacing a whole translation unit (exclude `src/foo.cpp` from the wasm build and supply
   `wasm/src/foo.cpp`) when more than about a third of the file would change.
3. Submodules under `dep/` are not modified. Patch at build time or shim in `wasm/` if needed.
4. No commits. The lead reviews and commits.
5. Every agent builds in its own build directory: `make -C wasm BUILD=build-<name>`.
6. A work package is done only when its acceptance check has been run and the output reported.
   Report failures and anything skipped plainly.

## 2. Architecture decisions

| Topic | Decision | Reason |
|---|---|---|
| Arch macro | `-DARCH_WASM`; none of `ARCH_LIN/MAC/WIN` defined. Also `-DARCH_ARM64`-style CPU macro is NOT defined; add `ARCH_WASM` branches where the code requires one | Makes every platform assumption a compile error, not a silent wrong branch |
| Linking | One static binary: libRack + Core + plugins. No `dlopen` | Browser has no usable dynamic loading for this ABI |
| Exceptions | `-fwasm-exceptions` on every object, including deps | Rack throws in ~100 places; native wasm EH is fast |
| Threads | `-pthread`, `-sPTHREAD_POOL_SIZE=8` (tunable), shared memory | Keeps Rack's model: UI on main thread, engine on an audio thread, mutexes between. Needs COOP/COEP headers |
| SIMD | `-msimd128 -msse4.2`, through the existing simde include in `include/simd/common.hpp` | Rack's SIMD is SSE via simde |
| Graphics | NanoVG `NANOVG_GLES2` backend on a WebGL2 context (`-sMAX_WEBGL_VERSION=2 -sMIN_WEBGL_VERSION=2`). `fbVg = nvgCreateSharedGLES2(vg, flags)`. No GLEW | `nanovg_gl.h` in the Rack fork already has the GLES2 shared-context path |
| Windowing | `--use-port=contrib.glfw3` (emscripten-glfw), fall back to `-sUSE_GLFW=3` only if the contrib port fails | Hi-DPI, clipboard, cursors and keyboard are much better in the contrib port |
| Main loop | `Window::run()` calls `emscripten_set_main_loop_arg(..., 0, true)`; frame limiter sleep is skipped | Browser drives frames with requestAnimationFrame |
| Audio | `wasm/src/webaudio.cpp`: an `audio::Driver` whose device runs a dedicated pthread. The thread calls `Port::processBuffer` block by block and writes into a ring buffer in wasm shared memory. A small plain-JS `AudioWorkletProcessor` reads the ring. The thread sleeps with a futex wait until the worklet has consumed data | Avoids running Rack code inside the AudioWorklet (which cannot block on a mutex) and does not depend on Emscripten's Wasm Audio Worklet support |
| MIDI | `wasm/src/webmidi.cpp`: a `midi::Driver` over the Web MIDI API. JS callbacks post to the main thread; messages are forwarded with `InputDevice::onMessage` | RtMidi has no web backend |
| Keyboard / gamepad drivers | Keep `src/keyboard.cpp` and `src/gamepad.cpp` (they use GLFW) | GLFW port supports both |
| Network / library | `src/network.cpp` and `src/library.cpp` are excluded; `wasm/src/network.cpp` and `wasm/src/library.cpp` provide the same symbols as no-ops. Library/login/update UI is hidden under `ARCH_WASM` | No curl, no OpenSSL, no plugin downloads |
| Files, read-only | `--preload-file` maps `res/`, `translations/`, `Core.json`, `template.vcv`, `cacert.pem` is omitted, and each plugin's `plugin.json`, `res/`, `presets/` under `/rack` | `asset::systemDir = "/rack"` |
| Files, user data | IDBFS mounted at `/user` (`asset::userDir`). Mounted and loaded in `preRun` before `main`. `FS.syncfs` is called (debounced) after settings save, patch save and autosave | Settings, autosave and patches survive reloads |
| Dialogs | `wasm/src/osdialog_wasm.cpp` replaces osdialog. `osdialog_message` -> `alert`/`confirm`; `osdialog_prompt` -> `prompt` (all synchronous in browsers). File save: return a path in `/tmp/export/`, then the call site calls `wasm::offerDownload(path)` after writing. File open: asynchronous `<input type=file>`; the six call sites get an `ARCH_WASM` branch using `wasm::openFileAsync(filters, callback)`, the callback runs on the main thread in a later frame. Colour picker: `<input type=color>` asynchronous in the same style | Only "open" is truly asynchronous on the web; Asyncify is avoided because of its size and speed cost |
| Drag and drop | GLFW drop callback: files dropped on the canvas are written to `/tmp/drop/` and passed to the existing `dropCallback` | Loading a `.vcv` by dropping it should work |
| Patch archives | libarchive + zstd cross-built with `emcmake` | `.vcv` files are tar+zstd |
| Plugins | `wasm/src/plugin_static.cpp` holds a table of `{slug, initCallback}`. `plugin::init()` under `ARCH_WASM` loads Core, then each static plugin from `/rack/plugins/<slug>/plugin.json`. Each plugin is compiled with `-Dinit=init_<slug> -DpluginInstance=pluginInstance_<slug>` to avoid symbol clashes | Replaces `dlopen` |
| OpenGlWidget | Immediate-mode demo drawing in `src/widget/OpenGlWidget.cpp` is compiled out under `ARCH_WASM` | No fixed-function GL in WebGL |

Known limits accepted for the first version: no audio input (microphone), no MIDI output timing
guarantees, no Library, no screenshots, no multi-window, desktop browsers only (Chrome first, then
Firefox and Safari).

Known risk: WebAssembly has no flush-to-zero mode, so denormals can slow filters. Measure before
acting; if needed add a tiny DC offset or snap-to-zero in the worst modules.

## 3. Layout

```
wasm/
  PLAN.md
  Makefile            top-level: deps, objects, link, dist. BUILD=<dir> selects build dir
  deps.mk             cross-builds jansson, zstd, libarchive, speexdsp into wasm/dep/{include,lib}
  src/                replacement and new translation units (wildcard-compiled)
  js/                 audio worklet, pre/post JS, library_*.js
  shell.html          page shell
  serve.py            dev server that sends COOP/COEP headers
  test/               browser smoke tests
  dist/               output: index.html, Rack.js, Rack.wasm, Rack.data, worklet js
```

`wasm/Makefile` compiles `wasm/src/*.cpp` and `wasm/src/*.c` by wildcard, and `wasm/js/*` is
picked up by wildcard too, so agents adding files do not need to edit the Makefile.

## 4. Work packages

### WP1 Build skeleton (blocks everything; one agent)

- `wasm/deps.mk`: build jansson 2.12, zstd 1.5.6, libarchive 3.7.7 (zstd only), speexdsp for
  wasm32 with `-pthread -fwasm-exceptions -O2`. Header-only deps are used from the `dep/`
  submodules directly through `-I` paths (nanovg/src, nanosvg/src, oui-blendish, pffft, tinyexpr,
  simde, filesystem/include, fuzzysearchdatabase/src, plus a `wasm/include/osdialog.h` copy or
  `-Idep/osdialog`).
- `wasm/Makefile`: compile all of `src/**/*.cpp`, the C deps listed in the root `Makefile`,
  `adapters/standalone.cpp`, minus the excluded files (`rtaudio.cpp`, `rtmidi.cpp`, `network.cpp`,
  `library.cpp`, `dep.cpp` if replaced, `*.mm`), plus `wasm/src/*`.
- Add `ARCH_WASM` to `include/arch.hpp` and to every site that needs it (about 110 sites; most are
  in `src/system.cpp`, `src/plugin.cpp`, `src/asset.cpp`, `src/common.cpp`).
- Minimal stubs so it links and boots: `wasm/src/network.cpp`, `library.cpp`, an osdialog stub
  that logs, `rtaudioInit`/`rtmidiInit` no-ops, static plugin table with Core only.
- GL/GLFW: get `include/window/Window.hpp` and `src/dep.cpp` compiling for GLES2 without GLEW and
  the window opening with the main loop set up. Rendering polish belongs to WP2.
- `wasm/shell.html`, `wasm/serve.py`.

Acceptance: `make -C wasm` produces `wasm/dist/`; served with `serve.py`, the page loads in
Chrome, the log shows Rack reaching "Running window" with Core modules registered, and the rack
scene is visible. No uncaught exceptions in the console.

### WP2 Window and input (after WP1)

Owns: `src/window/Window.cpp`, `src/widget/FramebufferWidget.cpp`, `src/widget/OpenGlWidget.cpp`,
`wasm/shell.html` canvas parts, `wasm/src/window_*.cpp`.

Canvas fills the browser window and tracks resize and devicePixelRatio. Framebuffer widgets render
correctly (module panels are cached in FBOs). Mouse, wheel/trackpad scroll and zoom, keyboard
including Cmd/Ctrl shortcuts (and stopping the browser taking them where possible), text entry,
clipboard copy/paste, cursor lock for knob dragging (pointer lock), cursor shapes, fullscreen.
Fonts and SVGs load from `/rack/res`.

Acceptance: screenshots through Chrome showing the module browser open, a module added, a knob
turned, a cable patched between two Core modules, text typed into a Notes module.

### WP3 Audio and MIDI (after WP1)

Owns: `wasm/src/webaudio.cpp`, `wasm/src/webmidi.cpp`, `wasm/js/rack-worklet.js`,
`wasm/js/library_webaudio.js`, `wasm/js/library_webmidi.js`.

Web Audio driver as in section 2, registered as the default audio driver, stereo out, sample rate
taken from the `AudioContext`, block sizes 128 to 4096. `AudioContext` starts on first user
gesture. Underruns output silence and are counted. Web MIDI driver for input and output, with
device hot-plug. Engine worker threads (`Engine::setThreadCount`) must work with the pthread pool.

Acceptance: with the Audio module selected on the Web Audio device and a test tone source, an
`AnalyserNode` tap (or the worklet's own peak meter exposed to JS) reports non-zero signal at the
expected frequency, with zero underruns over 10 seconds at block size 512.

### WP4 Files, persistence and dialogs (after WP1)

Owns: `wasm/src/osdialog_wasm.cpp`, `wasm/src/files_wasm.cpp`, `wasm/js/library_files.js`,
`ARCH_WASM` branches at the osdialog call sites in `src/patch.cpp`, `src/app/ModuleWidget.cpp`,
`src/app/RackWidget.cpp`, `src/app/MenuBar.cpp`, `src/asset.cpp`, `src/plugin.cpp`.

IDBFS user directory, debounced sync, dialogs, file open/save/download, drag and drop, browser
"leave page?" prompt when the patch is unsaved, `system::openBrowser` -> `window.open`, the other
process/directory functions as no-ops. Hide menu items that cannot work (Library, log in, update,
open user folder, screenshots).

Acceptance: build a patch, Save As downloads a `.vcv`; reload the page and the autosave restores
the patch; open the downloaded `.vcv` through the menu and by drag and drop; a module preset
saves and loads; settings changes survive a reload.

### WP5 Fundamental plugin (after WP1)

Owns: `wasm/plugins.mk`, `wasm/src/plugin_static.cpp`, `ARCH_WASM` branch in `src/plugin.cpp`.

Clone `https://github.com/VCVRack/Fundamental` (branch `v2`) into `plugins/Fundamental`
(git-ignored), cross-build its own deps if any, compile it into the binary with renamed
`init`/`pluginInstance`, preload its assets. The mechanism must make adding a further open-source
plugin a few lines in `plugins.mk`.

Acceptance: all Fundamental modules appear in the module browser and each can be instantiated
without an exception (scripted check that creates every model once).

### WP6 Integration, test and performance (after WP2 to WP5; lead plus one agent)

Merge order WP2, WP4, WP5, WP3. End-to-end test in Chrome: VCO -> VCF -> Audio produces sound;
save, reload, reopen. Check Firefox and Safari. Measure engine CPU with a 20-module patch,
check denormal behaviour, try `-O3` and `-flto`, set the final `INITIAL_MEMORY`,
`ALLOW_MEMORY_GROWTH` and pool size. Add `coi-serviceworker` so static hosts without header
control (GitHub Pages) work. Write `wasm/README.md` with build and serve steps.

## 5. Parallel work rules for WP2 to WP5

Each agent edits only the files its package owns. `src/plugin.cpp` is shared by WP4 (one dialog
call) and WP5 (loading): WP5 owns it; WP4 reports the one-line change instead of making it.
`wasm/shell.html` is owned by WP2; other agents put page behaviour in `wasm/js/` files.
Anything needed outside an agent's files is reported to the lead, not edited.

## Status (WP6, 2026-12-02)

WP1 to WP6 are done. Measurements below are from an Apple M1 Pro under heavy unrelated load (load average 20 to 45),
headless Chrome with SwiftShader, 48 kHz, block size 512.

- **Tests.** `make -C wasm test` builds `build-test` (WASM_TEST=1) and `dist`, runs every suite in `wasm/test/`
  through `run_all.mjs` and exits non-zero on failure. New suites: `e2e.mjs` (real CDP input only, default build),
  `hosting.mjs`, `firefox.mjs`, `perf.mjs` (`make -C wasm perf`).
- **Real menus.** Mouse clicks open Rack's menus, and menu actions run inside the DOM `mouseup` with user
  activation, so Save as downloads and Open shows the file chooser. If the activation has expired (a confirmation
  answered after more than about 5 s), an in-page "Choose file..." prompt asks for one more click
  (`RackFiles.withActivation`, wasm/js/library_files.js).
- **Plugin file dialogs.** `osdialog_file(SAVE)` returns a path in `/tmp/export` and the file is downloaded once
  the plugin has closed it (polling the FS, 15 s limit). Synchronous `OPEN` cannot work; it shows an alert that
  suggests drag and drop. Fundamental's WT VCO / WT LFO "Load wavetable" is patched at build time
  (`wasm/patches/Fundamental/`, applied by plugins.mk to a copy) to use `rack::wasm::openFileAsync`. Load, save and
  drop of a `.wav` on WT VCO are checked by e2e.mjs.
- **Optimisation.** Engine CPU, mean of two 15 s rounds: tutorial patch (16 modules) -O2 4.13%, -O3 4.16%,
  -O3 -flto 4.19%; 35-module patch -O2 10.95%, -O3 11.12%, -flto 11.05%. No underruns. Differences are within
  noise, so `-O2` stays (smallest wasm; -O3 +2.4%, -flto +7.7%).
- **Denormals.** A 29-module patch with 6 resonant filter voices and a 0.9-feedback delay: 8.8% while playing and
  8.8% in every 10 s window up to 60 s after the output decayed to zero. No slowdown, but this machine is arm64,
  which has no subnormal penalty; on x86 the result may differ and was not measured.
- **Memory.** `INITIAL_MEMORY` 128 MB (was 256 MB). `sbrk` top 35 to 39 MB (tutorial) and 51 to 55 MB (35 modules).
  A 40 MB build grew to 50.8 MB with the heavy patch and kept running and drawing. `GROWABLE_ARRAYBUFFERS` breaks
  WebGL (resizable SAB views refused), so it is not used.
- **Sizes of dist (bytes, raw / gzip -9 / brotli -q 11):** Rack.wasm 3,927,190 / 2,116,253 / 1,680,917;
  Rack.data 18,104,998 / 12,955,092 / 9,661,133 (14 MB of it is `res/fonts`); Rack.js 290,759 / 72,724 / 60,528;
  index.html 8,021 / 3,072 / 2,416.
- **Hosting.** `coi-serviceworker.js` makes a plain `python3 -m http.server` work (one reload on the first visit).
  The page explains missing secure context, WebAssembly, WebGL 2, cross-origin isolation and SharedArrayBuffer, and
  warns when AudioWorklet is missing. A loading bar shows download progress; gzip `Content-Encoding` was tested.
- **Firefox.** Firefox 117.0.1 is installed, but in this environment it hangs at start-up in headless mode (it
  never writes its profile or opens the remote-debugging listener, with or without the sandbox), so Rack could not
  be tested in it. `firefox.mjs` (WebDriver BiDi, no extra software) skips in that case.
- **Safari.** Safari cannot run headless and its remote automation is not enabled on this machine; not tested.
- **Not done.** Plugin "Load ..." items other than Fundamental's wavetables show the drag-and-drop alert. Audio
  input is not supported.
