# Plugins linked statically into the wasm binary. Included by wasm/Makefile.
#
# Each plugin is compiled from its source checkout in $(PLUGINS_DIR)/<slug> (the git-ignored top-level
# plugins/ directory) into $(BUILD)/plugins/<slug>/, linked into Rack.wasm, and its assets are preloaded at
# /rack/plugins/<slug>/ where src/plugin.cpp (ARCH_WASM) loads it like an installed plugin.
#
# Adding a plugin
# ---------------
# 1. Describe it below (copy the Fundamental block):
#
#      PLUGINS_AVAILABLE += MySlug
#      MySlug_GIT := https://github.com/someone/MySlug.git   # used by `make -C wasm fetch-plugins`
#      MySlug_COMMIT := <commit or tag>
#      MySlug_SOURCES := $(wildcard $(PLUGINS_DIR)/MySlug/src/*.cpp)   # absolute paths, .c and .cpp
#      MySlug_FLAGS := -I$(PLUGINS_DIR)/MySlug/dep/include                # extra compiler flags (optional)
#      MySlug_ASSETS := plugin.json res presets                          # files/dirs to preload (missing ones are skipped)
#      MySlug_DEPS := $(DEP_LIB)/libfoo.a                                # static libraries to build and link (optional)
#
#    Source changes the browser needs (e.g. a synchronous osdialog_file(OSDIALOG_OPEN) call turned into
#    rack::wasm::openFileAsync(), see wasm/include/wasm/files.hpp) go in wasm/patches/MySlug/*.patch; they are
#    applied to a copy at build time (see "Build-time patches" below).
#
#    The directory name must equal the "slug" in its plugin.json. Use the flags the plugin's own Makefile
#    adds to FLAGS/CFLAGS/CXXFLAGS, and cross-build whatever its Makefile builds in dep/ (add a rule for the
#    library here, installing into $(DEP_PREFIX) under a new name; see libsamplerate below).
# 2. `make -C wasm fetch-plugins` (or clone it into plugins/MySlug yourself), then `make -C wasm`.
#
# Nothing else needs editing: the plugin table in wasm/src/plugin_static.cpp is generated from PLUGINS.
#
# How symbols are kept apart
# --------------------------
# Every plugin defines init(), pluginInstance and optionally destroy(), settingsToJson(), settingsFromJson().
# C++ sources are compiled with `-include wasm/plugin_symbols.hpp -DRACK_WASM_PLUGIN_ID=<id>`, which declares
# those five with asm labels (init_<id>, pluginInstance_<id>, ...), so only these global symbols are renamed.
# A blanket -Dinit=init_<id> is NOT used: it would also rename every other identifier `init` in the plugin and
# in the Rack headers it includes (e.g. rack::random::init(), rack::string::init(), members named init), and
# calls from the plugin to such libRack functions would then fail to link.
#
# Any *other* global symbol defined by two plugins (same class names such as `struct VCO`, same model names,
# bundled third-party C code like dr_wav) is NOT renamed. Strong duplicates fail the link; duplicate inline
# functions and vtables (weak/COMDAT) are silently merged, which is wrong code. `make -C wasm check-plugin-symbols`
# lists symbols defined by more than one plugin; fix clashes with per-plugin -D renames in <slug>_FLAGS.
#
# Variables
#   PLUGINS=...      plugins to build (default: all of PLUGINS_AVAILABLE that are checked out; PLUGINS= for none)
#   WASM_TEST=1      also link wasm/test/wp5_plugin_test.cpp (test-only exports used by wasm/test/wp5_models.mjs)

PLUGINS_DIR := $(RACK_DIR)/plugins


################################################################################
# Plugin list
################################################################################

# VCV Fundamental. Its Makefile adds -Idep/include but builds nothing there; Delay uses libsamplerate, which
# native Rack links into libRack.
PLUGINS_AVAILABLE += Fundamental
Fundamental_GIT := https://github.com/VCVRack/Fundamental.git
Fundamental_COMMIT := ce33264
Fundamental_SOURCES := $(wildcard $(PLUGINS_DIR)/Fundamental/src/*.cpp $(PLUGINS_DIR)/Fundamental/src/*.c)
Fundamental_FLAGS := -I$(PLUGINS_DIR)/Fundamental/dep/include
Fundamental_ASSETS := plugin.json res presets
Fundamental_DEPS := $(DEP_LIB)/libsamplerate.a


################################################################################
# Third-party libraries used by plugins (installed into the shared wasm/dep prefix, see deps.mk)
################################################################################

# libsamplerate 0.1.9, the version native Rack builds (dep/Makefile). Compiled directly, without configure.
LIBSAMPLERATE := libsamplerate-0.1.9
LIBSAMPLERATE_SRC := $(DEP_DIR)/$(LIBSAMPLERATE)

$(DEP_DIR)/$(LIBSAMPLERATE).tar.gz:
	@mkdir -p $(@D)
	$(DEP_CURL) $@.part "https://github.com/libsndfile/libsamplerate/releases/download/0.1.9/$(LIBSAMPLERATE).tar.gz"
	echo "0a7eb168e2f21353fb6d84da152e4512126f7dc48ccb0be80578c565413444c1  $@.part" | $(DEP_SHA256)
	mv $@.part $@

# Built in a private directory and moved into place, so a concurrent build never sees a partial library.
$(DEP_LIB)/libsamplerate.a: | $(DEP_DIR)/$(LIBSAMPLERATE).tar.gz
	rm -rf $(LIBSAMPLERATE_SRC).tmp
	mkdir -p $(LIBSAMPLERATE_SRC).tmp
	cd $(LIBSAMPLERATE_SRC).tmp && $(DEP_UNTAR) ../$(LIBSAMPLERATE).tar.gz
	printf '%s\n' '#define CPU_CLIPS_NEGATIVE 0' '#define CPU_CLIPS_POSITIVE 0' \
		'#define CPU_IS_BIG_ENDIAN 0' '#define CPU_IS_LITTLE_ENDIAN 1' \
		'#define HAVE_STDINT_H 1' '#define HAVE_LRINT 1' '#define HAVE_LRINTF 1' \
		'#define SIZEOF_INT 4' '#define SIZEOF_LONG 4' '#define SIZEOF_FLOAT 4' '#define SIZEOF_DOUBLE 8' \
		'#define PACKAGE "libsamplerate"' '#define VERSION "0.1.9"' \
		> $(LIBSAMPLERATE_SRC).tmp/$(LIBSAMPLERATE)/src/config.h
	cd $(LIBSAMPLERATE_SRC).tmp/$(LIBSAMPLERATE)/src && \
		for f in samplerate src_sinc src_zoh src_linear; do emcc $(DEP_FLAGS) -w -I. -c -o $$f.o $$f.c || exit 1; done && \
		emar rcs libsamplerate.a samplerate.o src_sinc.o src_zoh.o src_linear.o
	@mkdir -p $(DEP_INCLUDE) $(DEP_LIB)
	cp $(LIBSAMPLERATE_SRC).tmp/$(LIBSAMPLERATE)/src/samplerate.h $(DEP_INCLUDE)/samplerate.h.tmp
	mv $(DEP_INCLUDE)/samplerate.h.tmp $(DEP_INCLUDE)/samplerate.h
	cp $(LIBSAMPLERATE_SRC).tmp/$(LIBSAMPLERATE)/src/libsamplerate.a $@.tmp
	mv $@.tmp $@
	rm -rf $(LIBSAMPLERATE_SRC)
	mv $(LIBSAMPLERATE_SRC).tmp $(LIBSAMPLERATE_SRC)


################################################################################
# Generic rules
################################################################################

# Only plugins that are checked out are built, so a fresh clone still builds Rack with Core alone.
PLUGINS_PRESENT := $(foreach p,$(PLUGINS_AVAILABLE),$(if $(wildcard $(PLUGINS_DIR)/$(p)/plugin.json),$(p)))
PLUGINS_MISSING := $(filter-out $(PLUGINS_PRESENT),$(PLUGINS_AVAILABLE))
ifneq ($(PLUGINS_MISSING),)
$(warning Plugins not checked out, building without them: $(PLUGINS_MISSING). Run `make -C wasm fetch-plugins`.)
endif
PLUGINS ?= $(PLUGINS_PRESENT)

# Slug -> C identifier
plugin_id = $(subst -,_,$(subst .,_,$(1)))

# Plugins get Rack's own CFLAGS/CXXFLAGS (ARCH_WASM, -pthread -fwasm-exceptions, SIMD, $(OPT),
# -funsafe-math-optimizations, -std=c++11, -I$(RACK_DIR)/include and the dependency headers, which is what
# plugin.mk/compile.mk give native plugins apart from -O3 and -fPIC) plus these.
PLUGIN_FLAGS :=

define PLUGIN_template
$(1)_ID := $(call plugin_id,$(1))
$(1)_DIR := $(PLUGINS_DIR)/$(1)
$(1)_OBJECTS := $$(patsubst $$($(1)_DIR)/%,$(BUILD)/plugins/$(1)/%.o,$$($(1)_SOURCES))
PLUGIN_OBJECTS += $$($(1)_OBJECTS)
PLUGIN_DEP_LIBS += $$($(1)_DEPS)
PLUGIN_PRELOAD += $$(foreach a,$$($(1)_ASSETS),$$(if $$(wildcard $$($(1)_DIR)/$$(a)),plugins/$(1)/$$(a)@/rack/plugins/$(1)/$$(a)))
PLUGIN_ASSET_FILES += $$(patsubst $(RACK_DIR)/%,%,$$(shell find $$(addprefix $$($(1)_DIR)/,$$($(1)_ASSETS)) -type f ! -name .DS_Store ! -path '* *' 2>/dev/null))

# Build-time patches: wasm/patches/<slug>/*.patch (patch -p1, relative to the plugin's root) are applied to a copy
# of the plugin's src/ directory in $(BUILD)/plugins/<slug>/patched/, and sources found there are compiled from the
# copy. The checkout itself is never modified.
$(1)_PATCHES := $$(sort $$(wildcard $(WASM_DIR)/patches/$(1)/*.patch))
$(1)_PATCHED := $(BUILD)/plugins/$(1)/patched
$(1)_STAMP := $$(if $$($(1)_PATCHES),$(BUILD)/plugins/$(1)/patched.stamp)

$(BUILD)/plugins/$(1)/patched.stamp: $$($(1)_PATCHES) $$(wildcard $$($(1)_DIR)/src/*)
	rm -rf $(BUILD)/plugins/$(1)/patched
	mkdir -p $(BUILD)/plugins/$(1)/patched
	cp -R $$($(1)_DIR)/src $(BUILD)/plugins/$(1)/patched/src
	for p in $$($(1)_PATCHES); do echo "Applying $$$$p"; patch -s -p1 -d $(BUILD)/plugins/$(1)/patched < $$$$p || exit 1; done
	touch $$@

$(BUILD)/plugins/$(1)/%.cpp.o: $$($(1)_DIR)/%.cpp $$($(1)_STAMP) | $$(DEP_LIBS)
	@mkdir -p $$(@D)
	$$(CXX) $$(CXXFLAGS) $$(PLUGIN_FLAGS) -DRACK_WASM_PLUGIN_ID=$$($(1)_ID) -include $(WASM_DIR)/include/wasm/plugin_symbols.hpp $$($(1)_FLAGS) -c -o $$@ $$(if $$($(1)_STAMP),$$(firstword $$(wildcard $$($(1)_PATCHED)/$$*.cpp) $$<),$$<)

$(BUILD)/plugins/$(1)/%.c.o: $$($(1)_DIR)/%.c $$($(1)_STAMP) | $$(DEP_LIBS)
	@mkdir -p $$(@D)
	$$(CC) $$(CFLAGS) $$(PLUGIN_FLAGS) $$($(1)_FLAGS) -c -o $$@ $$(if $$($(1)_STAMP),$$(firstword $$(wildcard $$($(1)_PATCHED)/$$*.c) $$<),$$<)
endef

$(foreach p,$(PLUGINS),$(eval $(call PLUGIN_template,$(p))))

OBJECTS += $(PLUGIN_OBJECTS)
DEP_LIBS += $(sort $(PLUGIN_DEP_LIBS))
LDLIBS += $(sort $(PLUGIN_DEP_LIBS))
PRELOAD += $(PLUGIN_PRELOAD)
# Link prerequisites only (make cannot express paths with spaces, e.g. preset names; those files are still
# preloaded through their directory, but editing one alone does not trigger a relink)
PRELOAD_FILES += $(PLUGIN_ASSET_FILES)

# Plugin table for wasm/src/plugin_static.cpp. Rewritten only when its content changes, so changing PLUGINS
# or WASM_TEST rebuilds plugin_static.cpp.o and relinks. The object and link output are also deleted then,
# because make 3.81 compares whole-second timestamps and would miss a change made within a second of the
# previous build.
PLUGIN_TABLE := $(BUILD)/plugins/plugin_table.inc
PLUGIN_TABLE_LINES := '// Generated by wasm/plugins.mk. WASM_TEST=$(WASM_TEST)' $(foreach p,$(PLUGINS),'RACK_WASM_PLUGIN("$(p)", $(call plugin_id,$(p)))')
$(shell mkdir -p $(BUILD)/plugins && printf '%s\n' $(PLUGIN_TABLE_LINES) > $(PLUGIN_TABLE).tmp && \
	(cmp -s $(PLUGIN_TABLE).tmp $(PLUGIN_TABLE) || \
	(mv $(PLUGIN_TABLE).tmp $(PLUGIN_TABLE) && rm -f $(BUILD)/wasm/src/plugin_static.cpp.o $(BUILD)/Rack.js)); \
	rm -f $(PLUGIN_TABLE).tmp)
$(BUILD)/wasm/src/plugin_static.cpp.o: $(PLUGIN_TABLE)
$(BUILD)/wasm/src/plugin_static.cpp.o: CXXFLAGS += -I$(BUILD)/plugins

# Test-only exports
ifdef WASM_TEST
OBJECTS += $(BUILD)/wasm/test/wp5_plugin_test.cpp.o
endif


################################################################################
# Helper targets
################################################################################

# Clone missing plugins at their pinned commits (with submodules)
fetch-plugins:
	@$(foreach p,$(PLUGINS_MISSING),\
		echo "Cloning $(p)" && git clone --recursive $($(p)_GIT) $(PLUGINS_DIR)/$(p) && \
		git -C $(PLUGINS_DIR)/$(p) checkout $($(p)_COMMIT) && git -C $(PLUGINS_DIR)/$(p) submodule update --init --recursive &&) true

# List global symbols defined in the objects of more than one plugin (see "How symbols are kept apart")
LLVM_NM ?= $(shell em-config LLVM_ROOT)/llvm-nm
# Symbols in namespaces std and rack (instances of templates and inline functions from shared headers) are ignored.
check-plugin-symbols: $(PLUGIN_OBJECTS)
	@($(foreach p,$(PLUGINS),$(LLVM_NM) --defined-only --extern-only -j $($(p)_OBJECTS) 2>/dev/null | sort -u | sed 's/^/$(p) /' ;) true) \
		| grep -v ' _Z*T*[VIS]*Z*N*K*St\| _Z*T*[VIS]*Z*N*K*4rack\| __clang_call_terminate' \
		| awk '{n[$$2]++; s[$$2]=s[$$2] " " $$1} END {for (k in n) if (n[k] > 1) print k ":" s[k]}' \
		| sort > $(BUILD)/plugins/duplicate-symbols.txt
	@echo "$$(wc -l < $(BUILD)/plugins/duplicate-symbols.txt) symbols defined by more than one plugin, listed in $(BUILD)/plugins/duplicate-symbols.txt"

.PHONY: fetch-plugins check-plugin-symbols
