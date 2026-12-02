# VCV Rack for WebAssembly (Emscripten). See wasm/PLAN.md.
#
#   make -C wasm [-jN] [BUILD=build-foo] [OPT=-O2] [DEBUG=1]
#   make -C wasm serve [PORT=8000]
#   make -C wasm test               build the test variant and run every browser test (wasm/test/run_all.mjs)
#   make -C wasm perf               engine CPU and heap measurements (wasm/test/perf.mjs)
#
# Inputs picked up automatically (no Makefile edit needed):
#   wasm/src/*.cpp, wasm/src/*.c  compiled and linked. A wasm/src/<name>.cpp with the same name as a
#                                 top-level src/<name>.cpp *replaces* it (the Rack file is excluded).
#   wasm/js/library_*.js          passed with --js-library
#   wasm/js/pre_*.js              passed with --pre-js
#   wasm/js/post_*.js             passed with --post-js
#   wasm/js/<anything else>       copied to the dist directory (e.g. AudioWorklet modules)
#   wasm/shell.html               copied to <dist>/index.html
#
# Outputs:
#   $(BUILD)/...                  objects and the linked Rack.{js,wasm,data}
#   $(DIST)/                      index.html Rack.js Rack.wasm Rack.data + copied js
#                                 (wasm/dist for the default BUILD=build, else $(BUILD)/dist)
# Cross-built libraries live in wasm/dep/ and are shared by all build directories (see deps.mk).

WASM_DIR := $(CURDIR)
RACK_DIR := $(abspath $(WASM_DIR)/..)

BUILD ?= build
ifeq ($(BUILD),build)
	DIST ?= dist
else
	DIST ?= $(BUILD)/dist
endif

# -O2 by measurement (WP6, wasm/test/perf.mjs, two rounds each): engine CPU of -O3 and -O3 -flto was within 1-2% of
# -O2 (tutorial patch 4.1-4.2%, 35-module patch 10.9-11.15%), while the wasm grew by 2.4% (-O3) and 7.7% (-flto).
OPT ?= -O2

CC := emcc
CXX := em++

include deps.mk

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

CFLAGS += $(FLAGS)
CXXFLAGS += $(FLAGS) -std=c++11

$(BUILD)/rack/src/common.cpp.o: CXXFLAGS += -D_RACK_VERSION=$(RACK_VERSION)
# Test-only exported functions in wasm/src/*_test.cpp are compiled in with WASM_TEST=1 (touch the file after toggling)
ifdef WASM_TEST
$(BUILD)/wasm/src/%_test.cpp.o: CXXFLAGS += -DRACK_WASM_TEST
endif
$(BUILD)/rack/dep/tinyexpr/tinyexpr.c.o: CFLAGS += -DTE_POW_FROM_RIGHT -DTE_NAT_LOG
# Third-party C code: keep the log readable
$(BUILD)/rack/dep/%.c.o: CFLAGS += -w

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

# Read-only files, mounted under /rack (asset::systemDir)
PRELOAD += res@/rack/res
PRELOAD += translations@/rack/translations
PRELOAD += Core.json@/rack/Core.json
PRELOAD += template.vcv@/rack/template.vcv
PRELOAD_FILES := $(shell cd $(RACK_DIR) && find res translations Core.json template.vcv -type f)
LDFLAGS += $(foreach p,$(PRELOAD),--preload-file $(RACK_DIR)/$(p))
# Exclude files the browser build never reads
LDFLAGS += --exclude-file '*.DS_Store'

# Statically linked plugins: adds to OBJECTS, DEP_LIBS, LDLIBS, PRELOAD, PRELOAD_FILES
include plugins.mk

# Targets

all: dist

LINK_OUTPUT := $(BUILD)/Rack.js

$(LINK_OUTPUT): $(OBJECTS) $(DEP_LIBS) $(JS_LIBRARIES) $(JS_PRE) $(JS_POST) $(addprefix $(RACK_DIR)/,$(PRELOAD_FILES))
	$(CXX) -o $@ $(OBJECTS) $(LDLIBS) $(LDFLAGS)

DIST_FILES := $(DIST)/index.html $(DIST)/Rack.js $(DIST)/Rack.wasm $(DIST)/Rack.data $(patsubst js/%,$(DIST)/%,$(JS_COPY))

dist: $(DIST_FILES)

$(DIST)/index.html: shell.html
	@mkdir -p $(@D)
	cp $< $@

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

# Browser tests (headless Chrome, Node >= 22): builds the test variant (WASM_TEST=1, in TEST_BUILD) and the default
# build, then runs every suite in wasm/test/ (see wasm/test/run_all.mjs). TEST_OUT keeps logs and screenshots.
TEST_BUILD ?= build-test
TEST_OUT ?=
test:
	$(MAKE) BUILD=$(TEST_BUILD) WASM_TEST=1
	$(MAKE)
	node test/run_all.mjs --test-dist $(TEST_BUILD)/dist --dist $(DIST) $(if $(TEST_OUT),--out $(TEST_OUT))

# Engine CPU and heap measurements (wasm/test/perf.mjs) on the test variant
perf:
	$(MAKE) BUILD=$(TEST_BUILD) WASM_TEST=1
	node test/perf.mjs --dist $(TEST_BUILD)/dist

clean:
	rm -rf $(BUILD) $(DIST)

.PHONY: all dist serve clean test perf
.DEFAULT_GOAL := all
