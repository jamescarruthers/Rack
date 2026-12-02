# VCV Rack for WebAssembly (Emscripten). See wasm/README.md and wasm/PLAN.md.
#
#   make -C wasm [-jN] [BUILD=build-foo] [DIST=...] [OPT=-O2] [DEBUG=1] [CONFIG=/abs/path/site.mk] [VAR=value ...]
#   make -C wasm serve [PORT=8000]
#   make -C wasm test               build the test variant and run every browser test (wasm/test/run_all.mjs)
#   make -C wasm perf               engine CPU and heap measurements (wasm/test/perf.mjs)
#
# Every variable below that changes the result (app name, plugins, hidden plugins, asset exclusions, template,
# shell, flags) can be set on the command line or in a site configuration file, CONFIG=/abs/path/site.mk (a make
# fragment, see "Using this build from another repository" in wasm/README.md and wasm/example/site.mk). Changing one
# rebuilds what depends on it: the values are recorded in $(BUILD)/config/*.txt and compared on every run.
#
# Inputs picked up automatically (no Makefile edit needed):
#   wasm/src/*.cpp, wasm/src/*.c  compiled and linked. A wasm/src/<name>.cpp with the same name as a
#                                 top-level src/<name>.cpp *replaces* it (the Rack file is excluded).
#   wasm/js/library_*.js          passed with --js-library
#   wasm/js/pre_*.js              passed with --pre-js
#   wasm/js/post_*.js             passed with --post-js
#   wasm/js/<anything else>       copied to the dist directory (e.g. AudioWorklet modules)
#   $(SHELL_HTML)                 wasm/shell.html by default, copied to <dist>/index.html with @APP_NAME@ and
#                                 @SOURCE_URL@ replaced
#
# Outputs:
#   $(BUILD)/...                  objects and the linked Rack.{js,wasm,data}
#   $(DIST)/                      index.html Rack.js Rack.wasm Rack.data + copied js
#                                 (wasm/dist for the default BUILD=build, else $(BUILD)/dist)
# Cross-built libraries live in wasm/dep/ and are shared by all build directories (see deps.mk).

WASM_DIR := $(CURDIR)
RACK_DIR := $(abspath $(WASM_DIR)/..)

CC := emcc
CXX := em++

include deps.mk

# Helpers
empty :=
space := $(empty) $(empty)
comma := ,
hash := \#
# Single-quoted shell word
sh_quote = '$(subst ','\'',$(1))'
# C string literal
c_string = "$(subst ",\",$(subst \,\\,$(1)))"
# Text for HTML element content and attribute values
html_escape = $(subst ',&$(hash)39;,$(subst ",&quot;,$(subst >,&gt;,$(subst <,&lt;,$(subst &,&amp;,$(1))))))
# Replacement text for sed s|...|...|
sed_escape = $(subst |,\|,$(subst &,\&,$(subst \,\\,$(1))))
# $(call write_stamp,FILE,TEXT,FILES TO DELETE WHEN TEXT CHANGED): writes TEXT to FILE when it differs from the
# file's content, evaluated while the Makefile is read. A target that lists FILE as a prerequisite is then rebuilt.
# The files in the third argument are deleted too, because make 3.81 compares whole-second timestamps and would
# miss a change made within a second of the previous build.
write_stamp = $(shell mkdir -p $(dir $(1)) && printf '%s\n' $(call sh_quote,$(strip $(2))) > $(1).tmp && \
	(cmp -s $(1).tmp $(1) || (mv $(1).tmp $(1) && rm -f $(3))); rm -f $(1).tmp)


################################################################################
# Site configuration
################################################################################

# CONFIG names a make fragment (in another repository) that sets the variables below and describes plugins (see
# wasm/plugins.mk). Inside it, $(CONFIG_DIR) is its directory, $(RACK_DIR) and $(WASM_DIR) this checkout.
# Command-line variables override what it sets. An environment variable named CONFIG is ignored (too common a name).
ifeq ($(origin CONFIG),environment)
  CONFIG :=
endif
CONFIG ?=
ifneq ($(strip $(CONFIG)),)
  ifeq ($(filter /%,$(CONFIG)),)
    $(error CONFIG must be an absolute path (make -C changes the directory): $(CONFIG))
  endif
  ifeq ($(wildcard $(CONFIG)),)
    $(error CONFIG file not found: $(CONFIG))
  endif
  CONFIG_DIR := $(patsubst %/,%,$(dir $(CONFIG)))
  include $(CONFIG)
endif

BUILD ?= build
ifeq ($(BUILD),build)
	DIST ?= dist
else
	DIST ?= $(BUILD)/dist
endif

# -O2 by measurement (WP6, wasm/test/perf.mjs, two rounds each): engine CPU of -O3 and -O3 -flto was within 1-2% of
# -O2 (tutorial patch 4.1-4.2%, 35-module patch 10.9-11.15%), while the wasm grew by 2.4% (-O3) and 7.7% (-flto).
OPT ?= -O2

# Name shown to the visitor: page and window title, menu bar, error messages. Any other value than "VCV Rack" makes
# an unbranded build: VCV's links, tips and logo file are left out (see wasm/README.md, "Branding").
APP_NAME ?= VCV Rack
# Page template, copied to $(DIST)/index.html with @APP_NAME@ and @SOURCE_URL@ replaced (HTML-escaped)
SHELL_HTML ?= $(WASM_DIR)/shell.html
# Factory template patch, served as /rack/template.vcv (File > New, first visit)
TEMPLATE_PATCH ?= $(RACK_DIR)/template.vcv
# Where visitors get the source code of this build (GPLv3). Shown as Help > Source code and on the loading page.
SOURCE_URL ?=
# Plugins whose modules run without a widget (wasm/src/hidden.cpp): slugs, or Plugin:Model for single models,
# separated by spaces. Whole plugins listed here ship no panel graphics (see "Assets" below).
HIDDEN_PLUGINS ?=
# CJK_FONTS=1 ships the Chinese and Japanese fallback fonts (12.9 MB)
CJK_FONTS ?=
# ComponentLibrary graphics: "all", or "ui" for only the files Rack's own UI draws (rail, cable plugs). "ui" suits
# sites whose plugins draw their own knobs and ports, or whose plugins are all hidden.
COMPONENT_LIBRARY ?= all
# More --exclude-file patterns (fnmatch against the absolute source path; "!pattern" includes again)
ASSET_EXCLUDE ?=

APP_NAME_ := $(strip $(APP_NAME))
ifeq ($(APP_NAME_),)
  $(error APP_NAME must not be empty)
endif
ifeq ($(APP_NAME_),VCV Rack)
  BRANDED := 1
else
  BRANDED := 0
endif
SOURCE_URL_ := $(strip $(SOURCE_URL))
HIDDEN_PLUGINS_ := $(strip $(HIDDEN_PLUGINS))
# Whole plugins (entries without ":")
HIDDEN_WHOLE_PLUGINS := $(foreach h,$(HIDDEN_PLUGINS_),$(if $(findstring :,$(h)),,$(h)))
ifeq ($(wildcard $(SHELL_HTML)),)
  $(error SHELL_HTML not found: $(SHELL_HTML))
endif
ifeq ($(wildcard $(TEMPLATE_PATCH)),)
  $(error TEMPLATE_PATCH not found: $(TEMPLATE_PATCH))
endif
ifeq ($(BRANDED)$(SOURCE_URL_),0)
  $(warning APP_NAME is set but SOURCE_URL is empty: the GPL requires offering the source code of this build)
endif
ifeq ($(BRANDED),0)
  ifeq ($(filter Core,$(HIDDEN_WHOLE_PLUGINS)),)
    $(warning Unbranded build with visible Core modules: their panels show the VCV logo. Add Core to HIDDEN_PLUGINS.)
  endif
endif

RACK_VERSION ?= $(patsubst v%,%,$(shell git -C $(RACK_DIR) describe --tags --match "v2.*" 2>/dev/null || echo v2.0.0))

# Sources

# Same C dependencies as the root Makefile, minus the per-OS osdialog backend.
RACK_SOURCES += dep/nanovg/src/nanovg.c
RACK_SOURCES += dep/osdialog/osdialog.c
RACK_SOURCES += dep/oui-blendish/blendish.c
RACK_SOURCES += dep/pffft/pffft.c dep/pffft/fftpack.c
RACK_SOURCES += dep/tinyexpr/tinyexpr.c
RACK_SOURCES += $(patsubst $(RACK_DIR)/%,%,$(wildcard $(RACK_DIR)/src/*.c $(RACK_DIR)/src/*/*.c))
RACK_SOURCES += $(patsubst $(RACK_DIR)/%,%,$(wildcard $(RACK_DIR)/src/*.cpp $(RACK_DIR)/src/*/*.cpp))
RACK_SOURCES += adapters/standalone.cpp

WASM_SOURCES := $(wildcard src/*.cpp src/*.c)

# Rack sources that are not built for wasm. Files replaced by a same-named wasm/src/*.cpp are
# excluded automatically below; list here only files dropped without a same-named replacement.
RACK_EXCLUDE +=
RACK_EXCLUDE += $(filter $(patsubst $(RACK_DIR)/%,%,$(wildcard $(RACK_DIR)/src/*.cpp)),$(WASM_SOURCES))
RACK_SOURCES := $(filter-out $(RACK_EXCLUDE),$(RACK_SOURCES))

RACK_OBJECTS := $(patsubst %,$(BUILD)/rack/%.o,$(RACK_SOURCES))
WASM_OBJECTS := $(patsubst %,$(BUILD)/wasm/%.o,$(WASM_SOURCES))
OBJECTS := $(RACK_OBJECTS) $(WASM_OBJECTS)

JS_LIBRARIES := $(wildcard js/library_*.js)
JS_PRE := $(wildcard js/pre_*.js)
JS_POST := $(wildcard js/post_*.js)
JS_COPY := $(filter-out $(JS_LIBRARIES) $(JS_PRE) $(JS_POST),$(wildcard js/*))

# Compile flags

FLAGS += -DARCH_WASM
FLAGS += -pthread -fwasm-exceptions
FLAGS += -msimd128 -msse4.2
FLAGS += $(OPT) -funsafe-math-optimizations
FLAGS += -MMD -MP
FLAGS += -Wall -Wextra -Wno-unused-parameter -Wno-vla-extension
# Make __FILE__ (used by the logger) relative to the repository root
FLAGS += -fmacro-prefix-map=$(RACK_DIR)/=
FLAGS += --use-port=contrib.glfw3
FLAGS += -I$(WASM_DIR)/include
FLAGS += -I$(RACK_DIR)/include
FLAGS += -I$(DEP_INCLUDE)
FLAGS += -I$(RACK_DIR)/dep/nanovg/src
FLAGS += -I$(RACK_DIR)/dep/nanovg/example
FLAGS += -I$(RACK_DIR)/dep/nanosvg/src
FLAGS += -I$(RACK_DIR)/dep/oui-blendish
FLAGS += -I$(RACK_DIR)/dep/osdialog
FLAGS += -I$(RACK_DIR)/dep/pffft
FLAGS += -I$(RACK_DIR)/dep/tinyexpr
FLAGS += -I$(RACK_DIR)/dep/simde
FLAGS += -I$(RACK_DIR)/dep/filesystem/include
FLAGS += -I$(RACK_DIR)/dep/fuzzysearchdatabase/src
ifdef DEBUG
	FLAGS += -g
endif
# Appended last, e.g. EXTRA_FLAGS='-DFOO=1'
FLAGS += $(EXTRA_FLAGS)

CFLAGS += $(FLAGS)
CXXFLAGS += $(FLAGS) -std=c++11

$(BUILD)/rack/src/common.cpp.o: CXXFLAGS += -D_RACK_VERSION=$(RACK_VERSION)
# Test-only exported functions in wasm/src/*_test.cpp are compiled in with WASM_TEST=1
ifdef WASM_TEST
$(BUILD)/wasm/src/%_test.cpp.o: CXXFLAGS += -DRACK_WASM_TEST
endif
$(BUILD)/rack/dep/tinyexpr/tinyexpr.c.o: CFLAGS += -DTE_POW_FROM_RIGHT -DTE_NAT_LOG
# Third-party C code: keep the log readable
$(BUILD)/rack/dep/%.c.o: CFLAGS += -w

# Build configuration compiled into the binary. wasm/src/branding.cpp gets the app name, the source URL and the
# hidden plugin list; wasm/src/hidden.cpp (hidden modules) gets the list as RACK_WASM_HIDDEN_PLUGINS, a string
# literal with comma-separated entries, e.g. "Core,Fundamental".
HIDDEN_PLUGINS_CSV := $(subst $(space),$(comma),$(HIDDEN_PLUGINS_))
HIDDEN_DEFINE := -DRACK_WASM_HIDDEN_PLUGINS=$(call sh_quote,$(call c_string,$(HIDDEN_PLUGINS_CSV)))
BRANDING_DEFINES := -DRACK_WASM_APP_NAME=$(call sh_quote,$(call c_string,$(APP_NAME_)))
BRANDING_DEFINES += -DRACK_WASM_SOURCE_URL=$(call sh_quote,$(call c_string,$(SOURCE_URL_)))
BRANDING_DEFINES += -DRACK_WASM_BRANDED=$(BRANDED)
$(BUILD)/wasm/src/branding.cpp.o: CXXFLAGS += $(BRANDING_DEFINES) $(HIDDEN_DEFINE)
$(BUILD)/wasm/src/hidden.cpp.o: CXXFLAGS += $(HIDDEN_DEFINE)

# Link flags

LDFLAGS += -pthread -fwasm-exceptions
LDFLAGS += $(OPT)
LDFLAGS += --use-port=contrib.glfw3
LDFLAGS += -sMIN_WEBGL_VERSION=2 -sMAX_WEBGL_VERSION=2
LDFLAGS += -sPTHREAD_POOL_SIZE=8
LDFLAGS += -sSTACK_SIZE=8MB -sDEFAULT_PTHREAD_STACK_SIZE=2MB
# Memory (see wasm/README.md, "Memory"). INITIAL_MEMORY is sized from measurements; growth stays enabled for heavy
# patches. Emscripten warns that -pthread with ALLOW_MEMORY_GROWTH makes JS heap access slower (every access checks
# whether the memory grew) and suggests GROWABLE_ARRAYBUFFERS=2. That setting is not usable here: it gives JS a
# resizable SharedArrayBuffer, and WebGL refuses views of one ("The provided SharedArrayBuffer value must not be
# resizable", Chrome, measured), so NanoVG's uniform uploads fail. The audio worklet keeps its own fixed views over
# static data in the initial memory (wasm/js/rack-worklet.js), which stay valid after growth.
INITIAL_MEMORY ?= 128MB
LDFLAGS += -sINITIAL_MEMORY=$(INITIAL_MEMORY) -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=2GB
LDFLAGS += -Wno-pthreads-mem-growth
LDFLAGS += -sENVIRONMENT=web,worker
LDFLAGS += -sEXPORTED_RUNTIME_METHODS=FS
# IndexedDB filesystem for the persistent user directory /user (wasm/js/library_files.js)
LDFLAGS += -lidbfs.js
LDFLAGS += -sASSERTIONS=1
LDFLAGS += $(addprefix --js-library ,$(JS_LIBRARIES))
LDFLAGS += $(addprefix --pre-js ,$(JS_PRE))
LDFLAGS += $(addprefix --post-js ,$(JS_POST))
ifdef DEBUG
	LDFLAGS += -g
endif

LDLIBS += $(DEP_LIB)/libarchive.a $(DEP_LIB)/libzstd.a $(DEP_LIB)/libjansson.a $(DEP_LIB)/libspeexdsp.a

# Assets: read-only files in Rack.data, mounted under /rack (asset::systemDir). Absolute source paths.
PRELOAD += $(RACK_DIR)/res@/rack/res
PRELOAD += $(RACK_DIR)/translations@/rack/translations
PRELOAD += $(RACK_DIR)/Core.json@/rack/Core.json
PRELOAD += $(TEMPLATE_PATCH)@/rack/template.vcv
# Link prerequisites (a superset of what is packaged: exclusions are not applied here)
PRELOAD_FILES := $(shell find $(RACK_DIR)/res $(RACK_DIR)/translations -type f ! -path '* *') $(RACK_DIR)/Core.json $(TEMPLATE_PATCH)

# Files the browser build never reads: the app icon (a page has no window icon; the favicon comes from the shell)
# and the DSEG7 variants nobody loads (Fundamental reads BoldItalic only). Override to keep them for a plugin that
# reads them.
UNUSED_ASSETS ?= res/icon.png $(addprefix res/fonts/DSEG7ClassicMini-,Bold.ttf Italic.ttf Light.ttf LightItalic.ttf Regular.ttf)
ASSET_EXCLUDES += *.DS_Store
ASSET_EXCLUDES += $(addprefix $(RACK_DIR)/,$(UNUSED_ASSETS))
# The Chinese and Japanese fallback fonts are 12.9 MB of the 18 MB data file. They are left out
# unless CJK_FONTS=1; Window::loadFont() skips fallback fonts that are missing.
ifneq ($(CJK_FONTS),1)
	ASSET_EXCLUDES += $(RACK_DIR)/res/fonts/NotoSansSC-Medium.otf $(RACK_DIR)/res/fonts/NotoSansJP-Medium.otf
endif
# Hidden Core: no panels are drawn, so its panel graphics are not shipped (Core.json stays)
ifneq ($(filter Core,$(HIDDEN_WHOLE_PLUGINS)),)
	ASSET_EXCLUDES += $(RACK_DIR)/res/Core
endif
# Only the ComponentLibrary files src/app draws itself (RailWidget, CableWidget)
ifeq ($(COMPONENT_LIBRARY),ui)
	ASSET_EXCLUDES += $(RACK_DIR)/res/ComponentLibrary/*
	ASSET_EXCLUDES += !$(RACK_DIR)/res/ComponentLibrary/Rail*.svg !$(RACK_DIR)/res/ComponentLibrary/Plug.svg !$(RACK_DIR)/res/ComponentLibrary/PlugPort.svg
else ifneq ($(COMPONENT_LIBRARY),all)
  $(error COMPONENT_LIBRARY must be "all" or "ui": $(COMPONENT_LIBRARY))
endif
ASSET_EXCLUDES += $(ASSET_EXCLUDE)

# Statically linked plugins: adds to OBJECTS, DEP_LIBS, LDLIBS, PRELOAD, PRELOAD_FILES
include plugins.mk

LDFLAGS += $(foreach p,$(PRELOAD),--preload-file $(p))
LDFLAGS += $(foreach p,$(ASSET_EXCLUDES),--exclude-file $(call sh_quote,$(p)))

# Targets

all: dist

LINK_OUTPUT := $(BUILD)/Rack.js

# Configuration stamps: rebuild what depends on a variable when its value changes (see write_stamp)
CONFIG_STAMP_DIR := $(BUILD)/config
COMPILE_STAMP := $(CONFIG_STAMP_DIR)/compile.txt
TEST_STAMP := $(CONFIG_STAMP_DIR)/test.txt
BRANDING_STAMP := $(CONFIG_STAMP_DIR)/branding.txt
HIDDEN_STAMP := $(CONFIG_STAMP_DIR)/hidden.txt
SHELL_STAMP := $(CONFIG_STAMP_DIR)/shell.txt
LINK_STAMP := $(CONFIG_STAMP_DIR)/link.txt
$(call write_stamp,$(COMPILE_STAMP),$(CC) $(CXX) $(CFLAGS) | $(CXXFLAGS),)
$(call write_stamp,$(TEST_STAMP),WASM_TEST=$(WASM_TEST),$(filter %_test.cpp.o,$(WASM_OBJECTS)))
$(call write_stamp,$(BRANDING_STAMP),$(BRANDING_DEFINES),$(BUILD)/wasm/src/branding.cpp.o)
$(call write_stamp,$(HIDDEN_STAMP),$(HIDDEN_DEFINE),$(BUILD)/wasm/src/branding.cpp.o $(BUILD)/wasm/src/hidden.cpp.o)
$(call write_stamp,$(SHELL_STAMP),$(SHELL_HTML) $(APP_NAME_) $(SOURCE_URL_),$(DIST)/index.html)
$(call write_stamp,$(LINK_STAMP),$(CXX) $(OBJECTS) $(LDLIBS) $(LDFLAGS),$(LINK_OUTPUT))

$(OBJECTS): $(COMPILE_STAMP)
$(filter %_test.cpp.o,$(WASM_OBJECTS)): $(TEST_STAMP)
$(BUILD)/wasm/src/branding.cpp.o: $(BRANDING_STAMP) $(HIDDEN_STAMP)
$(filter $(BUILD)/wasm/src/hidden.cpp.o,$(WASM_OBJECTS)): $(HIDDEN_STAMP)

$(LINK_OUTPUT): $(OBJECTS) $(DEP_LIBS) $(JS_LIBRARIES) $(JS_PRE) $(JS_POST) $(PRELOAD_FILES) $(LINK_STAMP)
	$(CXX) -o $@ $(OBJECTS) $(LDLIBS) $(LDFLAGS)

DIST_FILES := $(DIST)/index.html $(DIST)/Rack.js $(DIST)/Rack.wasm $(DIST)/Rack.data $(patsubst js/%,$(DIST)/%,$(JS_COPY))

dist: $(DIST_FILES)

$(DIST)/index.html: $(SHELL_HTML) $(SHELL_STAMP)
	@mkdir -p $(@D)
	sed -e 's|@APP_NAME@|$(call sed_escape,$(call html_escape,$(APP_NAME_)))|g' \
		-e 's|@SOURCE_URL@|$(call sed_escape,$(call html_escape,$(SOURCE_URL_)))|g' $< > $@.tmp
	mv $@.tmp $@

$(DIST)/Rack.js $(DIST)/Rack.wasm $(DIST)/Rack.data: $(DIST)/%: $(LINK_OUTPUT)
	@mkdir -p $(@D)
	cp $(BUILD)/$* $@

$(DIST)/%: js/%
	@mkdir -p $(@D)
	cp $< $@

# Compilation. Objects wait for the dependency headers to be installed.

$(BUILD)/rack/%.c.o: $(RACK_DIR)/%.c | $(DEP_LIBS)
	@mkdir -p $(@D)
	$(CC) $(CFLAGS) -c -o $@ $<

$(BUILD)/rack/%.cpp.o: $(RACK_DIR)/%.cpp | $(DEP_LIBS)
	@mkdir -p $(@D)
	$(CXX) $(CXXFLAGS) -c -o $@ $<

$(BUILD)/wasm/%.c.o: %.c | $(DEP_LIBS)
	@mkdir -p $(@D)
	$(CC) $(CFLAGS) -c -o $@ $<

$(BUILD)/wasm/%.cpp.o: %.cpp | $(DEP_LIBS)
	@mkdir -p $(@D)
	$(CXX) $(CXXFLAGS) -c -o $@ $<

-include $(OBJECTS:.o=.d)

PORT ?= 8000
serve: dist
	python3 serve.py --port $(PORT) --dir $(DIST)

# Contents of Rack.data by size (wasm/tools/data_report.mjs reads the file packager's metadata in Rack.js)
data-report: $(LINK_OUTPUT)
	@node tools/data_report.mjs $(BUILD)/Rack.js

# Browser tests (headless Chrome, Node >= 22): builds the test variant (WASM_TEST=1, in TEST_BUILD), the default
# build and the hidden-modules variant (HIDDEN_TEST_BUILD, below), then runs every suite in wasm/test/ (see
# wasm/test/run_all.mjs). The external-repository suite builds the example site (wasm/example) itself, in
# EXTERNAL_BUILD. TEST_OUT keeps logs and screenshots.
TEST_BUILD ?= build-test
HIDDEN_TEST_BUILD ?= build-hidden-test
EXTERNAL_BUILD ?= build-external
TEST_OUT ?=
# wasm/test/hidden.mjs needs Core and every Fundamental model except VCA-1 hidden, with their panels left out
FUNDAMENTAL_ROOT := $(call plugin_dir,Fundamental)
HIDDEN_TEST_MODELS = $$(node -e 'console.log(require(process.argv[1]).modules.map((m) => m.slug).filter((s) => s !== "VCA-1").map((s) => "Fundamental:" + s).join(" "))' $(FUNDAMENTAL_ROOT)/plugin.json)
test:
	$(MAKE) BUILD=$(TEST_BUILD) WASM_TEST=1
	$(MAKE)
ifneq ($(filter Fundamental,$(PLUGINS)),)
	$(MAKE) BUILD=$(HIDDEN_TEST_BUILD) DIST=$(HIDDEN_TEST_BUILD)/dist WASM_TEST=1 HIDDEN_PLUGINS="Core $(HIDDEN_TEST_MODELS)" \
		ASSET_EXCLUDE="$(FUNDAMENTAL_ROOT)/res/* !$(FUNDAMENTAL_ROOT)/res/VCA-1*"
endif
	node test/run_all.mjs --test-dist $(TEST_BUILD)/dist --dist $(DIST) --hidden-dist $(HIDDEN_TEST_BUILD)/dist \
		--external-build $(abspath $(EXTERNAL_BUILD)) $(if $(TEST_OUT),--out $(TEST_OUT))

# Engine CPU and heap measurements (wasm/test/perf.mjs) on the test variant
perf:
	$(MAKE) BUILD=$(TEST_BUILD) WASM_TEST=1
	node test/perf.mjs --dist $(TEST_BUILD)/dist

clean:
	rm -rf $(BUILD) $(DIST)

.PHONY: all dist serve clean test perf data-report
.DEFAULT_GOAL := all
