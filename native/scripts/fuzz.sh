#!/usr/bin/env bash
# -----------------------------------------------------------------------------
#  Copyright (c) NoMercy Entertainment
#
#  Licensed under the Apache License, Version 2.0. See LICENSE for details.
#
#  SPDX-License-Identifier: Apache-2.0
# -----------------------------------------------------------------------------
#
# Fuzz the pinned libass with its own fuzz/fuzz.c under AddressSanitizer.
# Run fetch.sh samples and build-target.sh linux-x86-64 first.
set -euo pipefail

SECONDS_TO_RUN="${FUZZ_SECONDS:?set FUZZ_SECONDS to the run time}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="$(dirname "$ROOT")"
SRC="$ROOT/build/src"
OUT="$ROOT/build/fuzz"
PREFIX="$ROOT/build/prefix/linux-x86-64"
SANITIZE="-fsanitize=address,fuzzer-no-link"

rm -rf "${OUT:?}"
mkdir -p "$OUT/seeds" "$OUT/corpus" "$OUT/crashes"
printf "[binaries]\nc = 'clang'\ncpp = 'clang++'\n" > "$OUT/clang.ini"

export PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig"
meson setup "$OUT/libass" "$SRC/libass" \
    --cross-file "$ROOT/cross/linux-x86-64.ini" --cross-file "$OUT/clang.ini" \
    --buildtype debugoptimized -Ddefault_library=static -Dfontconfig=disabled \
    -Drequire-system-font-provider=false -Dc_args="$SANITIZE" \
    -Dcheckasm=disabled -Dtest=disabled -Dcompare=disabled -Dprofile=disabled
meson compile -C "$OUT/libass" -j "${BUILD_JOBS:-4}"
meson install -C "$OUT/libass" --no-rebuild --destdir "$OUT/install"
library="$(find "$OUT/install" -name libass.a -print -quit)"
headers="$(dirname "$(dirname "$(find "$OUT/install" -name ass.h -print -quit)")")"

flags=(-g -O1 "$SANITIZE" -I"$headers" -I"$headers/ass" -DASS_FUZZMODE=2)
clang "${flags[@]}" -c "$SRC/libass/fuzz/fuzz.c" -o "$OUT/fuzz.o"
clang "${flags[@]}" -DFUZZ_FONT="\"$ROOT/fonts/default.ttf\"" \
    -c "$ROOT/scripts/fuzz-fallback-font.c" -o "$OUT/font.o"
clang "${flags[@]}" -c "$ROOT/scripts/fuzz-play-res.c" -o "$OUT/play-res.o"
read -r -a libraries <<< "$(pkg-config --static --libs freetype2 fribidi harfbuzz)"
clang++ -fsanitize=address,fuzzer -Wl,--wrap=ass_set_fonts -Wl,--wrap=ass_read_memory \
    "$OUT/fuzz.o" "$OUT/font.o" "$OUT/play-res.o" \
    "$library" "${libraries[@]}" -lm -o "$OUT/fuzz"

index=0
while IFS= read -r -d '' script; do
    index=$((index + 1))
    cp "$script" "$OUT/seeds/$index.ass"
done < <(find "$REPO/contract/cases" "$REPO/conformance/cases" "$SRC/libass-tests/crash" \
    -name '*.ass' -print0)
for script in "$REPO"/conformance/cases/memory/*.bin; do
    cp "$script" "$OUT/seeds/$(basename "$script")"
done
[ "$index" -gt 0 ] || { echo "no seed scripts found" >&2; exit 2; }
echo "fuzz: $index seed scripts, $SECONDS_TO_RUN seconds"

# Fork mode saves a script that needs too much time and goes on. A crash or too much memory fails.
result=0
"$OUT/fuzz" -fork=1 -ignore_crashes=0 -ignore_ooms=0 -ignore_timeouts=1 \
    -max_total_time="$SECONDS_TO_RUN" -timeout=60 -rss_limit_mb=2560 -max_len=65536 \
    -artifact_prefix="$OUT/crashes/" "$OUT/corpus" "$OUT/seeds" || result=$?
# After a full run libFuzzer still exits with 70 for a skipped timeout.
case "$result" in
    0) ;;
    70) echo "fuzz: skipped scripts that need too much time (code $result)" ;;
    *) exit "$result" ;;
esac
