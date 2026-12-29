#!/usr/bin/env bash
# -----------------------------------------------------------------------------
#  Copyright (c) NoMercy Entertainment
#
#  Licensed under the Apache License, Version 2.0. See LICENSE for details.
#
#  SPDX-License-Identifier: Apache-2.0
# -----------------------------------------------------------------------------
#
# Compile the module imported by the TypeScript worker.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PREFIX="$ROOT/build/prefix/wasm"
DIST="$ROOT/build/dist/wasm"
# shellcheck source=../versions.env
. "$ROOT/versions.env"

[ -d "$PREFIX/lib" ] || { echo "run scripts/build-target.sh wasm first" >&2; exit 2; }
command -v emcc >/dev/null 2>&1 || { echo "emcc not on PATH" >&2; exit 2; }
# The glue passes ass_render_frame a BigInt, so the compiler that links this
# has to be the one versions.env pins (BigInt for 64-bit arguments is the
# default since emscripten 4.0.0, and since 6.0.8 the WASM_BIGINT flag is
# deprecated: it can only be turned off by -sWASM=0, which this never sets).
bash "$ROOT/scripts/check-emsdk-pin.sh"

mkdir -p "$DIST"

# The C entry points the wrapper's worker bridge calls. Exported by name because
# emscripten drops anything it cannot prove is reachable, and a library linked
# with its API stripped fails at the first call with no symbol and no clue.
EXPORTS='["_ass_library_init","_ass_library_done","_ass_renderer_init","_ass_renderer_done","_ass_set_frame_size","_ass_set_storage_size","_ass_set_fonts","_ass_set_extract_fonts","_ass_set_pixel_aspect","_ass_set_margins","_ass_set_use_margins","_ass_set_font_scale","_ass_set_cache_limits","_ass_add_font","_ass_clear_fonts","_ass_read_memory","_ass_free_track","_ass_render_frame","_ass_new_track","_ass_process_codec_private","_ass_process_chunk","_ass_prune_events","_ass_flush_events","_malloc","_free"]'

# Optimisation shortens Wasm import names. Check the exact inputs while the
# original symbols are still available, in addition to the packaged module.
libraries=("$PREFIX/lib"/lib{ass,harfbuzz,fribidi,freetype}.a)
llvm_root=$(em-config LLVM_ROOT)
imports=$("$llvm_root/llvm-nm" --undefined-only "${libraries[@]}")
bash "$ROOT/scripts/check-imports.sh" wasm/link-inputs <<< "$imports"

emcc \
    "${libraries[@]}" \
    -O3 \
    -s WASM=1 \
    -s MODULARIZE=1 \
    -s EXPORT_NAME=NoMercyLibass \
    -s ENVIRONMENT=worker \
    -s ALLOW_MEMORY_GROWTH=1 \
    -s EXPORTED_FUNCTIONS="$EXPORTS" \
    -s EXPORTED_RUNTIME_METHODS='["ccall","cwrap","HEAPU8","HEAPU32","HEAP32","FS"]' \
    -s OFFSCREENCANVAS_SUPPORT=1 \
    --preload-file "$ROOT/fonts/default.ttf@/fonts/default.ttf" \
    --preload-file "$ROOT/../engine-kmp/NOTICE-fonts.md@/fonts/NOTICE-fonts.md" \
    -o "$DIST/nomercy-libass-worker.js"

echo "== wasm worker $LIBASS_VERSION"
find "$DIST" -type f -print
