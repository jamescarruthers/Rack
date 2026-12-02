# VCV Rack in the browser (WebAssembly)

This directory builds VCV Rack 2 Free, with the Core modules and VCV Fundamental, to WebAssembly with
Emscripten. The result is a static web page: Rack's own UI drawn with WebGL 2, audio output through Web Audio,
MIDI input and output through Web MIDI (and the computer keyboard), and patches, presets and settings kept in the
browser's IndexedDB. The native build is unchanged; everything browser-specific is in `wasm/` or inside
`#if defined ARCH_WASM` blocks. The design and the work packages are in [PLAN.md](PLAN.md).

## Prerequisites

- Emscripten (tested with 7.0.1; `emcc`, `em++`, `emar`, `emcmake` on `PATH`)
- GNU Make (3.81 works), CMake, curl, `shasum`, `patch`, Python 3 (for `serve.py`)
- The repository's submodules (`git submodule update --init --recursive`)
- For the tests: Node.js 22 or later, Google Chrome; `zstd` on `PATH` for the patch file checks; Firefox
  (optional) for `test/firefox.mjs`

## Build

```sh
make -C wasm fetch-plugins     # clones VCV Fundamental into plugins/Fundamental (git-ignored), once
make -C wasm -j8               # -> wasm/dist/
```

The first build also cross-compiles jansson, zstd, libarchive, speexdsp and libsamplerate into `wasm/dep/` (shared
by all build directories). Variables:

| Variable | Default | Meaning |
|---|---|---|
| `BUILD` | `build` | build directory; the output goes to `wasm/dist` for the default, `$(BUILD)/dist` otherwise |
| `OPT` | `-O2` | optimisation flags for compiling and linking (see "Performance") |
| `DEBUG=1` | | adds `-g` |
| `WASM_TEST=1` | | links the test hooks (`wasm/src/*_test.cpp`, `wasm/test/wp5_plugin_test.cpp`) used by some tests |
| `PLUGINS` | all checked out | plugins to link, e.g. `PLUGINS=` for Core only |
| `INITIAL_MEMORY` | `128MB` | initial wasm memory (it grows when needed, up to 2 GB) |

`wasm/dist/` contains `index.html`, `Rack.js`, `Rack.wasm`, `Rack.data` (the preloaded `res/`, translations, the
template patch and the plugins' assets), `rack-worklet.js` (the audio worklet) and `coi-serviceworker.js`.

## Serve

```sh
make -C wasm serve             # or: python3 wasm/serve.py --port 8000 --dir wasm/dist
```

and open <http://localhost:8000/>. The page needs a secure context (HTTPS, or `localhost`) and cross-origin
isolation (see "Hosting").

## Test

```sh
make -C wasm -j8 test          # builds build-test (WASM_TEST=1) and dist, runs every suite, prints a summary
make -C wasm test TEST_OUT=/tmp/rack-tests   # keep logs and screenshots in a known place
node wasm/test/run_all.mjs --only e2e,hosting  # a subset, against existing builds
make -C wasm perf              # engine CPU and heap measurements
```

The tests drive headless Chrome through the DevTools protocol (and Firefox through WebDriver BiDi). Set
`SMOKE_TMPDIR` to choose where browser profiles go. Suites in `wasm/test/`:

| Suite | Build | What it checks |
|---|---|---|
| `smoke.mjs` | any | boots to "Running window" without uncaught exceptions |
| `wp2_input.mjs` (+ `--platform mac`) | any | mouse, wheel, keyboard, clipboard, pointer lock, zoom, fullscreen, resize, with screenshots |
| `wp3_audio.mjs` | test | Web Audio output level and pitch, underruns, block sizes, engine threads, Web MIDI |
| `wp4_files.mjs` | test | IndexedDB persistence, Save as / Open / presets / selections / drop, dialogs |
| `wp5_models.mjs --models` | test | every Fundamental and Core model can be created, drawn and removed |
| `e2e.mjs` | default | a user session with real input only: first click starts audio, a held key plays C3, File menu by mouse, Save as downloads, Open through the file chooser (also after a slow confirm), module browser, cable, reload restores the autosave, WT VCO load/save/drop |
| `hosting.mjs` | default | static host without headers (service worker), messages for missing isolation and WebGL 2, gzip delivery and the loading indicator |
| `firefox.mjs` | default | boot, audio and a held key in Firefox over WebDriver BiDi (skipped if Firefox is not installed or does not start; never observed running here, see PLAN.md) |
| `perf.mjs` | test | engine CPU meter for the tutorial patch, a 35-module patch, and a denormal check |

## Adding a plugin

Open-source plugins are compiled into the binary (browsers cannot load plugin libraries at run time). See the
comment at the top of [plugins.mk](plugins.mk); in short:

1. Add a block to `plugins.mk` (copy the Fundamental one): Git URL and commit, sources, extra compiler flags from
   the plugin's own Makefile, assets to preload (`plugin.json res presets`), and any third-party libraries it
   builds (cross-compile them into `wasm/dep/` with a rule like the one for libsamplerate).
2. `make -C wasm fetch-plugins && make -C wasm -j8`.
3. `make -C wasm check-plugin-symbols` lists global symbols defined by more than one plugin; same-named classes in
   two plugins are silently merged by the linker and must be renamed with `-D` flags in `<slug>_FLAGS`.
4. Code that needs a change for the browser gets a patch file in `wasm/patches/<slug>/*.patch`; patches are
   applied to a copy of the plugin's `src/` at build time, the checkout is never modified. The usual case is a
   synchronous `osdialog_file(OSDIALOG_OPEN, ...)`: replace it with `rack::wasm::openFileAsync()`
   (`#include <wasm/files.hpp>`), as `wasm/patches/Fundamental/wavetable-load-dialog.patch` does. Without a patch,
   such a menu item shows an alert that suggests dragging the file onto the module instead.
   `osdialog_file(OSDIALOG_SAVE, ...)` needs no change: the file the plugin writes is downloaded.
5. Run `wasm/test/wp5_models.mjs --models` on a `WASM_TEST=1` build to create every model once.

Plugins with closed source, or that need threads with blocking waits on the main thread, files outside the virtual
file system, or dynamic code loading, cannot be added this way.

## Files on the web: Save, Open, presets

The browser has no file system Rack can see, so these commands map onto the page's storage and downloads:

- **Storage.** Rack's user folder is `/user` in the browser's IndexedDB for this site. Settings, the autosave,
  saved patches and module presets live there and survive reloads. Clearing the site's data in the browser
  removes them. The patch is autosaved every 15 s and when the page is hidden or closed.
- **File > Save as** asks for a name (a browser prompt), keeps the patch in the browser storage (`/user/patches`)
  and downloads a copy. **Save** writes the stored copy again without downloading. **Save a copy** only downloads.
- **File > Open** shows the browser's file chooser. The opened patch is copied into the browser storage, so Save,
  Revert and Open recent work on it. **Open recent** lists patches in the browser storage.
- Dropping a `.vcv` onto the page opens it the same way; dropping other files onto modules works where the module
  accepts dropped files (e.g. a `.wav` on the WT VCO display).
- **Presets.** Save preset stores it in the browser storage (it appears in the module's Preset menu) and downloads
  it. Open preset uses the file chooser. Selections are only downloaded and opened from files.
- **Plugin dialogs.** A plugin's "Save ..." item downloads what it writes. "Load ..." items work for plugins with a
  patch in `wasm/patches/` (Fundamental's WT VCO and WT LFO "Load wavetable").
- **Leaving the page** with unsaved changes asks for confirmation; the autosave restores the patch on the next
  visit anyway.
- Browsers show a file chooser only shortly after a click or key press (about 5 s in Chrome). If a confirmation
  came first and was answered slowly, a small "Choose file..." prompt asks for one more click.

## Known limitations

- No audio input (microphone) and only one audio output device ("Default output", stereo). Its sample rate is the
  browser's; block sizes 128 to 4096.
- No VCV Library, login, plugin downloads or updates; no "open user folder", screenshots, multiple windows or
  quitting. "Browse VCV Library" in the module browser and "VCV Library page" in a module's Info menu open the
  website in a new tab.
- The engine runs at most `PTHREAD_POOL_SIZE / 2` (4) threads.
- Desktop browsers only. Chrome is tested in CI-style headless runs; see "Browsers".
- Panels are rendered into framebuffers one or a few per frame; on slow software rendering (no GPU) a patch can
  take several seconds to appear completely.
- Opening a patch blocks the page briefly while the engine is locked (the console shows Emscripten's "Blocking on
  the main thread is very dangerous" warning once).

## Browsers

Requires WebAssembly with threads and SIMD, WebGL 2, AudioWorklet and `SharedArrayBuffer` (cross-origin
isolation). The page checks these and explains what is missing instead of showing a blank canvas.

- **Chrome / Edge**: the development and test target.
- **Firefox**: see the WP6 status in [PLAN.md](PLAN.md) for what was observed.
- **Safari**: not tested. Points most likely to differ: blocking `Atomics.wait` on the main thread during patch
  loads, AudioWorklet with `SharedArrayBuffer`, pointer lock on knob drags (Safari asks the user), clipboard
  events, and IndexedDB quotas and eviction (Safari may delete site data after 7 days without a visit).

## Hosting

Any static web server works. It must:

1. Serve over HTTPS (or `localhost`).
2. Make the page cross-origin isolated, by sending on every response

   ```
   Cross-Origin-Opener-Policy: same-origin
   Cross-Origin-Embedder-Policy: require-corp
   ```

   (as `serve.py` does). Hosts that cannot set headers (GitHub Pages, for example) work through
   `coi-serviceworker.js`, which is always in `dist/`: when the page finds itself not isolated it registers the
   service worker, which adds the headers, and reloads once. Private browsing windows that disable service workers
   then get an explanation instead. `?coi=0` disables the service worker.
3. Serve `.wasm` as `application/wasm` (needed for streaming compilation).
4. Preferably compress: `Rack.data` is about 18 MB and `Rack.wasm` about 4 MB (see "Sizes"); serve them with
   `Content-Encoding: gzip` or `br` (precompressed files or on the fly). The page works with compressed responses
   (tested with gzip by `test/hosting.mjs`); the loading bar then shows the uncompressed amount downloaded.

### Sizes

See the WP6 status in [PLAN.md](PLAN.md) for the measured sizes of the release build, raw and compressed.

## Memory

`INITIAL_MEMORY` is 128 MB. Measured `sbrk` tops: about 37 MB with the tutorial patch, about 55 MB with a 35-module
patch, so neither grows the memory. Memory growth stays enabled for heavier patches (samples, many modules). The
JS side of a threaded build with growth checks for a grown heap on each access; Emscripten's
`GROWABLE_ARRAYBUFFERS` would avoid that but is not usable because WebGL rejects views of resizable
`SharedArrayBuffer`s. The audio worklet only uses static data in the initial memory, so growth does not affect it.

## Performance

Engine CPU is Rack's own meter (the "% avg" in the menu bar). See the WP6 status in [PLAN.md](PLAN.md) for the
measurements of `-O2`, `-O3` and `-O3 -flto` and the denormal check.

## Licensing

This section states facts from the licence files; it is not legal advice.

- Rack's source code is licensed under the GNU General Public License version 3 or later (with a non-commercial
  plugin exception), see [../LICENSE.md](../LICENSE.md) and [../LICENSE-GPLv3.txt](../LICENSE-GPLv3.txt). A web
  build is a binary distribution of that code, so whoever publishes it must also offer the corresponding source
  code under the GPL, including the changes in this directory and in the `ARCH_WASM` blocks.
- Third-party libraries compiled in are listed with their licences in [../LICENSE-dist.md](../LICENSE-dist.md).
- From Rack's LICENSE.md: "The **Component Library graphics** for Rack are copyright © 2016-2023 VCV and licensed
  under CC BY-NC 4.0." and "The **visual design of the Core modules** is copyright © 2016-2023 VCV and licensed
  under CC BY-NC-ND 4.0. Commercial use and derivative works are not allowed."
- From Fundamental's LICENSE.md: its source code is GPL-3.0-or-later; "The **visual design of the Fundamental
  modules** is copyright © 2019-2023 VCV and licensed under CC BY-NC-ND 4.0. Commercial use and derivative works
  are not allowed."
- Both files: "The **VCV logo and icon** are copyright © 2017 VCV and may not be used in derivative works." and
  "The **"VCV" name** is trademarked and may not be used for unofficial products." (Rack's adds: "However, it is
  acceptable to use the phrase "for VCV Rack" for promotion of your Rack plugin.")
- The panel graphics, logo and name are part of `Rack.data` and of what the page shows.
