// Replaces src/dep.cpp for the wasm build: compiles the implementation-in-header libraries.
// Differences from src/dep.cpp: no GLEW, and NanoVG uses its GLES2 backend (on a WebGL2 context).

#include <common.hpp> // for fopen_u8

#include <GLES3/gl3.h>

#include <nanovg.h>

#define NANOVG_GLES2_IMPLEMENTATION
#include <nanovg_gl.h>
// GLES2 has framebuffer objects, so nanovg_gl_utils.h enables them itself (NANOVG_FBO_VALID).
#include <nanovg_gl_utils.h>

#define BLENDISH_IMPLEMENTATION
#include <blendish.h>

#define NANOSVG_IMPLEMENTATION
#define NANOSVG_ALL_COLOR_KEYWORDS
#include <nanosvg.h>

#define STB_IMAGE_WRITE_IMPLEMENTATION
#include <stb_image_write.h>
