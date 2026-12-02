# Cross-builds the compiled third-party libraries for wasm32-emscripten.
#
# Included by wasm/Makefile. Everything goes under wasm/dep/, which is shared by all
# build directories (BUILD=...):
#   wasm/dep/<name>-<version>/   unpacked sources and their build trees
#   wasm/dep/include, wasm/dep/lib   install prefix used by the Rack build
#
# Header-only dependencies are used straight from the dep/ submodules through -I paths
# (see wasm/Makefile). speexdsp is compiled from the dep/speexdsp submodule without running
# its autotools (which would write into the submodule).

DEP_DIR := $(WASM_DIR)/dep
DEP_PREFIX := $(DEP_DIR)
DEP_INCLUDE := $(DEP_PREFIX)/include
DEP_LIB := $(DEP_PREFIX)/lib

# Flags used for every C/C++ object in the dependencies. -pthread is required: wasm-ld refuses to
# link objects without atomics/bulk-memory into a shared-memory module.
DEP_FLAGS := -O2 -pthread -fwasm-exceptions -msimd128 -msse4.2

DEP_CURL := curl -fL --retry 3 -o
DEP_SHA256 := shasum -a 256 -c
DEP_UNTAR := tar -x -f

# emcmake supplies the Emscripten toolchain file. CMAKE_POLICY_VERSION_MINIMUM is needed with CMake 4.
DEP_CMAKE := emcmake cmake -G "Unix Makefiles" \
	-DCMAKE_BUILD_TYPE=Release \
	-DCMAKE_INSTALL_PREFIX="$(DEP_PREFIX)" \
	-DCMAKE_INSTALL_LIBDIR=lib \
	-DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
	-DBUILD_SHARED_LIBS=OFF \
	-DCMAKE_C_FLAGS="$(DEP_FLAGS)" \
	-DCMAKE_CXX_FLAGS="$(DEP_FLAGS)"

DEP_LIBS := $(DEP_LIB)/libjansson.a $(DEP_LIB)/libzstd.a $(DEP_LIB)/libarchive.a $(DEP_LIB)/libspeexdsp.a

deps: $(DEP_LIBS)

# jansson

JANSSON := jansson-2.12

$(DEP_DIR)/$(JANSSON).tar.gz:
	@mkdir -p $(@D)
	$(DEP_CURL) $@.part "https://github.com/akheron/jansson/releases/download/v2.12/$(JANSSON).tar.gz"
	echo "5f8dec765048efac5d919aded51b26a32a05397ea207aa769ff6b53c7027d2c9  $@.part" | $(DEP_SHA256)
	mv $@.part $@

$(DEP_LIB)/libjansson.a: | $(DEP_DIR)/$(JANSSON).tar.gz
	rm -rf $(DEP_DIR)/$(JANSSON)
	cd $(DEP_DIR) && $(DEP_UNTAR) $(JANSSON).tar.gz
	mkdir -p $(DEP_DIR)/$(JANSSON)/build-wasm
	cd $(DEP_DIR)/$(JANSSON)/build-wasm && $(DEP_CMAKE) \
		-DJANSSON_BUILD_DOCS=OFF -DJANSSON_WITHOUT_TESTS=ON -DJANSSON_EXAMPLES=OFF -DJANSSON_BUILD_SHARED_LIBS=OFF \
		..
	$(MAKE) -C $(DEP_DIR)/$(JANSSON)/build-wasm
	$(MAKE) -C $(DEP_DIR)/$(JANSSON)/build-wasm install

# zstd

ZSTD := zstd-1.5.6

$(DEP_DIR)/$(ZSTD).tar.gz:
	@mkdir -p $(@D)
	$(DEP_CURL) $@.part "https://github.com/facebook/zstd/releases/download/v1.5.6/$(ZSTD).tar.gz"
	echo "8c29e06cf42aacc1eafc4077ae2ec6c6fcb96a626157e0593d5e82a34fd403c1  $@.part" | $(DEP_SHA256)
	mv $@.part $@

$(DEP_LIB)/libzstd.a: | $(DEP_DIR)/$(ZSTD).tar.gz
	rm -rf $(DEP_DIR)/$(ZSTD)
	cd $(DEP_DIR) && $(DEP_UNTAR) $(ZSTD).tar.gz
	mkdir -p $(DEP_DIR)/$(ZSTD)/build-wasm
	cd $(DEP_DIR)/$(ZSTD)/build-wasm && $(DEP_CMAKE) \
		-DZSTD_BUILD_PROGRAMS=OFF -DZSTD_BUILD_SHARED=OFF -DZSTD_BUILD_STATIC=ON -DZSTD_BUILD_TESTS=OFF \
		-DZSTD_MULTITHREAD_SUPPORT=OFF -DZSTD_LEGACY_SUPPORT=OFF \
		../build/cmake
	$(MAKE) -C $(DEP_DIR)/$(ZSTD)/build-wasm
	$(MAKE) -C $(DEP_DIR)/$(ZSTD)/build-wasm install

# libarchive (zstd only)

LIBARCHIVE := libarchive-3.7.7

$(DEP_DIR)/$(LIBARCHIVE).tar.gz:
	@mkdir -p $(@D)
	$(DEP_CURL) $@.part "https://github.com/libarchive/libarchive/releases/download/v3.7.7/$(LIBARCHIVE).tar.gz"
	echo "4cc540a3e9a1eebdefa1045d2e4184831100667e6d7d5b315bb1cbc951f8ddff  $@.part" | $(DEP_SHA256)
	mv $@.part $@

$(DEP_LIB)/libarchive.a: $(DEP_LIB)/libzstd.a | $(DEP_DIR)/$(LIBARCHIVE).tar.gz
	rm -rf $(DEP_DIR)/$(LIBARCHIVE)
	cd $(DEP_DIR) && $(DEP_UNTAR) $(LIBARCHIVE).tar.gz
	mkdir -p $(DEP_DIR)/$(LIBARCHIVE)/build-wasm
	cd $(DEP_DIR)/$(LIBARCHIVE)/build-wasm && $(DEP_CMAKE) \
		-DBUILD_TESTING=OFF -DENABLE_ACL=OFF -DENABLE_BZip2=OFF -DENABLE_CAT=OFF -DENABLE_CNG=OFF \
		-DENABLE_COVERAGE=OFF -DENABLE_CPIO=OFF -DENABLE_EXPAT=OFF -DENABLE_ICONV=OFF -DENABLE_LIBB2=OFF \
		-DENABLE_LIBXML2=OFF -DENABLE_LZ4=OFF -DENABLE_LZMA=OFF -DENABLE_LZO=OFF -DENABLE_MBEDTLS=OFF \
		-DENABLE_NETTLE=OFF -DENABLE_OPENSSL=OFF -DENABLE_TAR=OFF -DENABLE_TEST=OFF -DENABLE_UNZIP=OFF \
		-DENABLE_WERROR=OFF -DENABLE_XATTR=OFF -DENABLE_ZLIB=OFF -DENABLE_ZSTD=ON \
		-DHAVE_READDIR_R=OFF \
		-DZSTD_INCLUDE_DIR:PATH="$(DEP_INCLUDE)" -DZSTD_LIBRARY:FILEPATH="$(DEP_LIB)/libzstd.a" \
		..
	$(MAKE) -C $(DEP_DIR)/$(LIBARCHIVE)/build-wasm archive_static
	$(MAKE) -C $(DEP_DIR)/$(LIBARCHIVE)/build-wasm/libarchive install
	@# Only the static library is wanted; the install step may produce libarchive.a directly or as libarchive_static.a.
	test -f $@ || cp $(DEP_LIB)/libarchive_static.a $@
	grep -q "define HAVE_ZSTD_H 1" $(DEP_DIR)/$(LIBARCHIVE)/build-wasm/config.h
	@# musl readdir_r copies sizeof(struct dirent) bytes into libarchive's smaller buffer (heap overflow), so it must stay off.
	! grep -q "define HAVE_READDIR_R 1" $(DEP_DIR)/$(LIBARCHIVE)/build-wasm/config.h
	grep -q "define HAVE_LIBZSTD 1" $(DEP_DIR)/$(LIBARCHIVE)/build-wasm/config.h

# speexdsp, compiled out-of-tree from the dep/speexdsp submodule

SPEEX_SRC := $(RACK_DIR)/dep/speexdsp
SPEEX_BUILD := $(DEP_DIR)/speexdsp-build
SPEEX_SOURCES := $(addprefix $(SPEEX_SRC)/libspeexdsp/,preprocess.c jitter.c mdf.c fftwrap.c filterbank.c resample.c buffer.c scal.c smallft.c)
SPEEX_OBJECTS := $(patsubst $(SPEEX_SRC)/libspeexdsp/%.c,$(SPEEX_BUILD)/%.o,$(SPEEX_SOURCES))
SPEEX_HEADERS := $(addprefix $(DEP_INCLUDE)/speex/,speex_resampler.h speexdsp_types.h speex_buffer.h speex_echo.h speex_jitter.h speex_preprocess.h)
SPEEX_CFLAGS := $(DEP_FLAGS) -DFLOATING_POINT -DUSE_SMALLFT -DUSE_SSE -DEXPORT= -I$(DEP_INCLUDE) -I$(DEP_INCLUDE)/speex -I$(SPEEX_SRC)/libspeexdsp -w

$(DEP_INCLUDE)/speex/speexdsp_config_types.h:
	@mkdir -p $(@D)
	printf '%s\n' '#ifndef __SPEEX_TYPES_H__' '#define __SPEEX_TYPES_H__' '#include <stdint.h>' \
		'typedef int16_t spx_int16_t;' 'typedef uint16_t spx_uint16_t;' \
		'typedef int32_t spx_int32_t;' 'typedef uint32_t spx_uint32_t;' '#endif' > $@

$(SPEEX_HEADERS): $(DEP_INCLUDE)/speex/%.h: $(SPEEX_SRC)/include/speex/%.h
	@mkdir -p $(@D)
	cp $< $@

$(SPEEX_OBJECTS): $(SPEEX_BUILD)/%.o: $(SPEEX_SRC)/libspeexdsp/%.c $(SPEEX_HEADERS) $(DEP_INCLUDE)/speex/speexdsp_config_types.h
	@mkdir -p $(@D)
	emcc $(SPEEX_CFLAGS) -c -o $@ $<

$(DEP_LIB)/libspeexdsp.a: $(SPEEX_OBJECTS) $(SPEEX_HEADERS) $(DEP_INCLUDE)/speex/speexdsp_config_types.h
	@mkdir -p $(@D)
	rm -f $@
	emar rcs $@ $(SPEEX_OBJECTS)

# Static pattern rules above (not implicit ones) so make never deletes the headers as intermediate files.

cleandep:
	rm -rf $(DEP_DIR)

.PHONY: deps cleandep
