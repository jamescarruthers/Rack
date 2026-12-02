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
by all build directories). Variables (on the command line or in a site configuration file, see "Using this build
from another repository"):

| Variable | Default | Meaning |
|---|---|---|
| `CONFIG` | | absolute path of a site configuration file (a make fragment) that sets any variable in this table |
| `BUILD` | `build` | build directory (relative to `wasm/`, or absolute) |
| `DIST` | `dist` for `BUILD=build`, else `$(BUILD)/dist` | output directory (relative to `wasm/`, or absolute) |
| `APP_NAME` | `VCV Rack` | name shown to the visitor: page and window title, menu bar, error messages. Any other value makes an unbranded build (see "Branding") |
| `SOURCE_URL` | | where the source code of this build is published; shown as Help > Source code and on the loading page. Leaving it empty in an unbranded build gives a warning |
| `SHELL_HTML` | `wasm/shell.html` | page template, copied to `$(DIST)/index.html` with `@APP_NAME@` and `@SOURCE_URL@` replaced (HTML-escaped) |
| `TEMPLATE_PATCH` | `template.vcv` | factory template patch (`/rack/template.vcv`): first visit and File > New. Plain JSON (`patch.json`) or a `.vcv` archive |
| `PLUGINS` | all of `PLUGINS_AVAILABLE` that are checked out | plugins to link, e.g. `PLUGINS=` for Core only |
| `PLUGINS_DIR` | `$(RACK_DIR)/plugins` | default parent directory of plugin sources |
| `<slug>_DIR` | `$(PLUGINS_DIR)/<slug>` | source directory of one plugin, anywhere on disk. The other per-plugin variables (`_SOURCES`, `_FLAGS`, `_ASSETS`, `_HIDDEN_ASSETS`, `_DEPS`, `_PATCHES_DIR`) are described at the top of [plugins.mk](plugins.mk) |
| `<slug>_PATCHES_DIR` | `wasm/patches/<slug>` | build-time patches for that plugin, anywhere on disk |
| `HIDDEN_PLUGINS` | | modules that run without a widget (`wasm/src/hidden.cpp`): plugin slugs or `Plugin:Model`, separated by spaces. Compiled in as `RACK_WASM_HIDDEN_PLUGINS`, e.g. `"Core,Fundamental"`. Whole plugins listed here ship no panel graphics: `res/Core` for Core, only `<slug>_HIDDEN_ASSETS` (default `plugin.json`) for others |
| `COMPONENT_LIBRARY` | `all` | `ui` ships only the ComponentLibrary files Rack's own UI draws (rail, cable plugs), for sites whose visible plugins draw their own components |
| `CJK_FONTS=1` | | ships the Chinese and Japanese fallback fonts (12.9 MB) |
| `UNUSED_ASSETS` | `res/icon.png` and the DSEG7 fonts other than BoldItalic | files under `res/` that are left out because nothing in the build reads them; set it empty to keep them for a plugin that reads them |
| `ASSET_EXCLUDE` | | more files to leave out of `Rack.data`: `fnmatch` patterns matched against the absolute source path, `!pattern` to keep again (e.g. `*/res/fonts/NotoEmoji-Medium.ttf` saves 0.9 MB if no visible text needs emoji) |
| `OPT` | `-O2` | optimisation flags for compiling and linking (see "Performance") |
| `DEBUG=1` | | adds `-g` |
| `EXTRA_FLAGS` | | appended to the compiler flags of every object |
| `WASM_TEST=1` | | links the test hooks (`wasm/src/*_test.cpp`, `wasm/test/wp5_plugin_test.cpp`) used by some tests |
| `INITIAL_MEMORY` | `128MB` | initial wasm memory (it grows when needed, up to 2 GB) |

Changing any of these rebuilds what depends on it, including a relink when only `Rack.data` changes: the values are
recorded in `$(BUILD)/config/*.txt` on every run and compared. `make -C wasm data-report` lists what `Rack.data`
contains, by size (`wasm/tools/data_report.mjs`).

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
make -C wasm -j8 test          # builds build-test (WASM_TEST=1) and dist, runs every suite (external.mjs builds
                               # build-external itself), prints a summary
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
| `hidden.mjs` | hidden (`build-hidden-test`) | hidden modules: Core and every Fundamental model except VCA-1 hidden, their panels left out of `Rack.data` (`make -C wasm test` builds this variant; the suite checks the build's configuration first and stops if it does not match). Boot with the mixed template, sound through hidden modules, save/load and autosave, cable replacement and undo, delete, duplicate, paste, module browser |
| `external.mjs` | builds its own | copies `example/` outside the repository and builds it with `CONFIG=` into `build-external` (`--build`), checks that make rebuilds by itself when a variable changes, then the page: runs, example module present with the site's patch applied, no "VCV" in the title or any visible string (except the KNOWN ones listed under "Branding"), Help > Source code, excluded files absent from `/rack`, and the page inside an iframe of an isolated parent page |

## Adding a plugin

Open-source plugins are compiled into the binary (browsers cannot load plugin libraries at run time). See the
comment at the top of [plugins.mk](plugins.mk); in short:

1. Add a block to `plugins.mk` (copy the Fundamental one), or to a site configuration file outside this checkout
   (see "Using this build from another repository"): source directory, Git URL and commit, sources, extra compiler flags from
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

## Using this build from another repository

A website repository can build Rack with its own plugins without changing this checkout: everything is set in a
site configuration file that lives in the website repository. [example/](example) is a complete example (used by
`test/external.mjs`):

```
example/
  site.mk                          the configuration
  template.vcv                     the patch visitors start with (plain JSON)
  plugins/WebExample/              a plugin with one module whose panel, knobs and ports are drawn in code
    plugin.json  src/plugin.cpp    (no SVG, no Component Library graphics, no res/ directory)
  patches/WebExample/*.patch       build-time patches kept with the site
```

**The configuration file** is a make fragment, read before the build's defaults. `$(CONFIG_DIR)` is its own
directory, `$(RACK_DIR)` and `$(WASM_DIR)` are the Rack checkout. A minimal one:

```make
APP_NAME := My Synth Demo
SOURCE_URL := https://github.com/me/my-site
TEMPLATE_PATCH := $(CONFIG_DIR)/template.vcv
PLUGINS := MyPlugin
MyPlugin_DIR := $(CONFIG_DIR)/plugins/MyPlugin    # sources: src/*.cpp and src/*.c; assets: plugin.json res presets
HIDDEN_PLUGINS := Core                            # Core's Audio module plays, without its VCV panel
COMPONENT_LIBRARY := ui                           # if MyPlugin draws its own knobs and ports
```

Any variable in the table under "Build" can be set there. Per plugin, `<slug>_SOURCES`, `<slug>_FLAGS`,
`<slug>_ASSETS`, `<slug>_DEPS` and `<slug>_PATCHES_DIR` default to what a plain plugin needs (see
[plugins.mk](plugins.mk)); the slug must equal the one in its `plugin.json`. Paths must be absolute and must not
contain spaces.

**Build** (Emscripten and the prerequisites above; `wasm/dep` is built on first use):

```sh
make -C /path/to/Rack/wasm -j4 CONFIG=$PWD/site.mk BUILD=$PWD/build/rack DIST=$PWD/public/rack
```

`CONFIG`, `BUILD` and `DIST` must be absolute (`make -C` changes the directory). Command-line variables override the
file. Rebuilding after a change to the file, a plugin source, a patch or an asset rebuilds only what changed.

**What lands in `DIST`:** `index.html` (the shell with the app name and source link filled in), `Rack.js`,
`Rack.wasm`, `Rack.data` (Rack's resources, translations, the template patch and the plugins' assets),
`rack-worklet.js` and `coi-serviceworker.js`. Copy or publish the whole directory; the files refer to each other
by relative URL, so it can live at any path, e.g. `https://example.org/rack/`.

**Serving.** The page needs a secure context and cross-origin isolation (see "Hosting"): every response must carry
`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. On hosts that cannot set
headers (GitHub Pages), `coi-serviceworker.js` adds them: on the first visit the page registers it and reloads once.

**Embedding in a page of the site** with an iframe:

```html
<iframe src="/rack/" width="1000" height="640" style="border:0"
        allow="cross-origin-isolated; autoplay; midi; fullscreen"></iframe>
```

Cross-origin isolation is decided by the top-level page, so the page that contains the iframe must itself be served
with the two headers above (and the iframe's responses too, which is the case when the whole site sends them). The
service-worker fallback inside the iframe cannot change that: Rack's `coi-serviceworker.js` only controls pages
under its own directory (`/rack/`). On a host without headers, register a copy of `coi-serviceworker.js` from the
embedding page, at a scope that covers it (e.g. the site root), and reload once, as `shell.html` does. Inside an
iframe of a page that is not isolated, Rack shows a message that says so. `allow="cross-origin-isolated"` is needed
when the iframe is on another origin; `autoplay`, `midi` and `fullscreen` let Rack use those features from the frame.
Clicking into the frame gives it keyboard focus (Rack's shortcuts and the computer keyboard as MIDI input). Opening
the build in its own tab (a link to `/rack/`) avoids all of this.

`test/external.mjs` copies `example/` outside the repository, builds it, and checks the page at top level and in an
iframe of an isolated page (served by `serve.py`; the service-worker case for a parent page is not tested).

## Hidden modules

`HIDDEN_PLUGINS` (see "Build") lists plugins (`Core`) or single models (`Fundamental:VCO`) whose modules run without
a panel: their code is linked and processes audio, but they are never drawn, so their panel graphics need not be
shipped. This lets a site keep the parts of Core and Fundamental it needs (Core's Audio module for sound output,
for example) without VCV's panel designs. Implemented in `wasm/src/hidden.cpp`; the full rules are at the top of
`wasm/include/wasm/hidden.hpp`. What the visitor sees:

- A hidden module is created, processed, saved and loaded with the patch like any other, but has no widget: it
  cannot be seen, selected, moved or removed. A cable with a hidden module at either end (a hidden cable) carries
  signal but is not drawn.
- The module browser does not list hidden models. Pasted or loaded selections drop hidden models.
- Visitors cannot plug a cable into a hidden module (it has no ports to drag to).
- Plugging a visible cable into a visible input that has hidden cables replaces them. Undo of that plug restores
  them; unplugging the visible cable later does not.
- Deleting a visible module removes its hidden cables; undo restores them. "Disconnect cables" and "Clear cables"
  leave hidden cables alone. "Duplicate with cables" copies only visible cables.
- File > New, Open and Revert replace the whole patch, hidden modules included. A patch that should start with
  hidden modules (an audio output, say) comes from the template patch (`TEMPLATE_PATCH`).

Whole plugins in `HIDDEN_PLUGINS` ship no panel graphics (`res/Core` for Core, only `plugin.json` for others, see
`<slug>_HIDDEN_ASSETS`). For single hidden models, leave their files out with `ASSET_EXCLUDE`, as
`make -C wasm test` does for `hidden.mjs`.

## Branding

`APP_NAME` other than `VCV Rack` makes an unbranded build. Then:

- The page title (shell and window title), the error messages of the page and the menu bar show `APP_NAME` only.
- The Help menu has only Language and, if `SOURCE_URL` is set, Source code: no Tips (they advertise VCV products
  and the VCV Library), user manual, support, VCVRack.com or changelog links. The tips window is not shown on start.
  The Library menu and update checks are absent in every web build.
- `res/icon.png` (the VCV icon) is left out of `Rack.data` in every web build, as nothing reads it; the page has no
  favicon unless the site's shell adds one.
- Core's and Fundamental's panels show VCV's logo and are VCV's design; hide them with `HIDDEN_PLUGINS` (the build
  warns about an unbranded build with visible Core modules). Their plugin brand ("VCV") then appears nowhere.

Still shown in an unbranded build, from files this build does not change yet: the "Browse VCV Library" button in the
module browser (`src/app/Browser.cpp`), the "VCV Library page" item in a module's Info submenu
(`src/plugin/Model.cpp`), and F1 opens VCV's online manual (`src/app/Scene.cpp`). `test/external.mjs` reports the
first two as KNOWN. The phrase "for VCV Rack" is allowed by Rack's licence for promoting plugins.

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
4. Preferably compress: `Rack.data` is 2 to 5 MB and `Rack.wasm` about 4 MB (see "Sizes"); serve them with
   `Content-Encoding: gzip` or `br` (precompressed files or on the fly). The page works with compressed responses
   (tested with gzip by `test/hosting.mjs`); the loading bar then shows the uncompressed amount downloaded.

### Sizes

Bytes, raw / `gzip -9`, measured 2026-12-02 (`Rack.wasm` also contains work in progress on hidden modules):

| Build | `Rack.data` | `Rack.wasm` | `Rack.js` | All four files, gzip |
|---|---|---|---|---|
| Default, before (CJK fonts already left out) | 5,210,430 / 1,741,116 | 3,927,190 / 2,116,253 | 290,577 / 72,687 | 3,933,128 |
| Default, now | 5,071,661 / 1,713,169 | 3,938,652 / 2,119,442 | 290,416 / 72,697 | 3,908,829 |
| `example/site.mk` (WebExample and Fundamental) without hiding or exclusions | 5,207,654 / 1,738,251 | 3,940,609 / 2,120,030 | 291,044 / 72,816 | 3,934,636 |
| `example/site.mk` as is: Core and Fundamental hidden, `COMPONENT_LIBRARY=ui`, three fonts excluded | 1,988,640 / 1,038,336 | 3,940,620 / 2,120,044 | 264,909 / 68,193 | 3,230,112 |

(index.html is 8 to 9.5 kB, 3 to 3.5 kB compressed.) The default build now leaves out `res/icon.png` (23 kB) and
the five DSEG7 fonts nothing reads (116 kB). What `Rack.data` contains by default (`make -C wasm data-report`):

| Directory | Bytes | Read by |
|---|---|---|
| `res/fonts` | 1,805,872 | DejaVuSans (UI, 757 kB), NotoEmoji (fallback for emoji in the UI, 891 kB), Nunito, ShareTechMono, DSEG7 BoldItalic (Core's and Fundamental's displays, 131 kB together), licence texts (27 kB) |
| `plugins/Fundamental/res` | 1,780,839 | Fundamental's panels, light and dark |
| `res/ComponentLibrary` | 901,992 | knobs, ports, switches of Core and Fundamental (and of any plugin using them); `Rail*.svg` (143 kB), `Plug.svg`, `PlugPort.svg` are drawn by Rack itself |
| `res/Core` | 399,834 | Core's panels |
| `translations` | 148,873 | the seven UI languages (Help > Language) |
| `plugins/Fundamental/presets` and `plugin.json`, `Core.json`, `template.vcv` | 34,251 | |

With Core and Fundamental hidden, the rest is DejaVuSans and NotoEmoji (1.65 MB), translations and the rail. A site
whose visible text needs no emoji can drop NotoEmoji too (`ASSET_EXCLUDE=*/res/fonts/NotoEmoji-Medium.ttf`, 891 kB;
glyphs such as the 🌐 in Help > Language then do not draw). `Rack.wasm` does not shrink when plugins are hidden: their
code still runs.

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
- In the default build, the panel graphics, logo and name are part of `Rack.data` and of what the page shows. A
  build with its own `APP_NAME` and with Core and Fundamental in `HIDDEN_PLUGINS` ships none of Core's or
  Fundamental's panel graphics and no logo file, and shows VCV's name only where listed under "Branding". It still
  ships, and draws, the ComponentLibrary rail and cable plug graphics (`Rail*.svg`, `Plug.svg`, `PlugPort.svg`,
  CC BY-NC 4.0 per the licence quoted above) and Rack's fonts (each with its licence file in `res/fonts`).
- `SOURCE_URL` puts a "Source code" link in the Help menu and on the loading page; the source it points to must
  include this checkout (with the `wasm/` directory and the `ARCH_WASM` changes) and the plugins' sources.
