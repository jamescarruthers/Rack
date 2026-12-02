# Example site configuration for the wasm build of Rack (see "Using this build from another repository" in
# wasm/README.md). A website repository keeps a file like this next to its plugins and runs
#
#   make -C /path/to/Rack/wasm -j4 CONFIG=$PWD/site.mk BUILD=$PWD/build/rack DIST=$PWD/public/rack
#
# This file is a make fragment, read by wasm/Makefile before its own defaults. $(CONFIG_DIR) is the directory of
# this file; $(RACK_DIR) and $(WASM_DIR) are the Rack checkout. Command-line variables override what is set here.
# Paths must be absolute and must not contain spaces.

# Name shown to visitors. Anything other than "VCV Rack" removes VCV's name, links and tips.
APP_NAME := Example Synth Demo
# Where the source code of this build (Rack with the wasm changes, and these plugins) is published. GPLv3
# requires offering it; it is shown as Help > Source code and on the loading page.
SOURCE_URL := https://example.org/source
# File > New and the first visit load this patch
TEMPLATE_PATCH := $(CONFIG_DIR)/template.vcv

# Plugins: Fundamental from the Rack checkout (if present; it is needed by nothing here and only shown as an
# example of hiding a plugin) and this site's own plugin.
PLUGINS := WebExample $(if $(wildcard $(RACK_DIR)/plugins/Fundamental/plugin.json),Fundamental)

WebExample_DIR := $(CONFIG_DIR)/plugins/WebExample
# Defaults shown for illustration:
WebExample_SOURCES := $(wildcard $(WebExample_DIR)/src/*.cpp)
WebExample_ASSETS := plugin.json res presets
WebExample_FLAGS :=
# Build-time patches kept with the site instead of in wasm/patches/WebExample
WebExample_PATCHES_DIR := $(CONFIG_DIR)/patches/WebExample

# Core and Fundamental run without panels (wasm/src/hidden.cpp; the Audio module in the template still plays):
# their VCV panel graphics are not shipped.
HIDDEN_PLUGINS := Core Fundamental
# The example module draws its own knobs and ports: ship only the ComponentLibrary files Rack's UI draws itself
# (rail and cable plugs).
COMPONENT_LIBRARY := ui
# More exclusions (fnmatch patterns on absolute source paths). These fonts are read only by the widgets of Core and
# Fundamental (and of other plugins that use them), so with both hidden and WebExample drawing with DejaVuSans,
# nothing reads them.
ASSET_EXCLUDE := */res/fonts/Nunito-Bold.ttf */res/fonts/DSEG7ClassicMini-BoldItalic.ttf */res/fonts/ShareTechMono-Regular.ttf
