#!/usr/bin/env bash
# -----------------------------------------------------------------------------
#  Copyright (c) NoMercy Entertainment
#
#  Licensed under the Apache License, Version 2.0. See LICENSE for details.
#
#  SPDX-License-Identifier: Apache-2.0
# -----------------------------------------------------------------------------
#
# Apple is an XCFramework, not a library: iOS device, iOS simulator, tvOS device
# and tvOS simulator are four separate slices Xcode refuses to mix. Everything
# else in this repo builds one file per target; this one builds four and wraps
# them, which is why it is its own script rather than another cross file.
set -euo pipefail

if [[ $# -ne 0 && ( $# -ne 1 || "$1" != --macos-arm64-only ) ]]; then
    echo "usage: build-apple.sh [--macos-arm64-only]" >&2
    exit 2
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$ROOT/build/prefix/apple"
mkdir -p "$OUT/lib"

slice() {
    local name="$1" sdk="$2" arch="$3" minflag="$4"
    local sysroot
    sysroot="$(xcrun --sdk "$sdk" --show-sdk-path)"

    cat > "$ROOT/cross/apple-$name.ini" <<INI
[binaries]
c = 'clang'
cpp = 'clang++'
ar = 'ar'
strip = 'strip'
pkg-config = 'pkg-config'

# C++ as well as C, or harfbuzz is built for the wrong platform.
#
# harfbuzz is the only C++ dependency here, and with these flags on c_args
# alone clang++ compiled it for the host: "ld: building for 'iOS', but linking
# in object file (libharfbuzz.a[hb-aat-layout.cc.o]) built for 'macOS'". A
# Mach-O object carries the platform it was built for and the linker refuses
# the mix outright.
[built-in options]
# A fused multiply-add can round a rotated glyph to a different pixel
# on arm64. Match the separate operations used by the shared mask fixtures.
c_args = ['-ffp-contract=off', '-arch', '$arch', '-isysroot', '$sysroot', '$minflag']
c_link_args = ['-arch', '$arch', '-isysroot', '$sysroot', '$minflag']
cpp_args = ['-DHB_NO_PRAGMA_GCC_DIAGNOSTIC_ERROR', '-arch', '$arch', '-isysroot', '$sysroot', '$minflag']
cpp_link_args = ['-arch', '$arch', '-isysroot', '$sysroot', '$minflag']

[host_machine]
system = 'darwin'
cpu_family = '$( [ "$arch" = "arm64" ] && echo aarch64 || echo x86_64 )'
cpu = '$arch'
endian = 'little'
INI

    "$ROOT/scripts/build-target.sh" "apple-$name"
    local base="$ROOT/build/prefix/apple-$name"
    local lib="$base/lib"
    xcrun --sdk "$sdk" libtool -static -o "$base/libass.a" \
        "$lib/libass.a" "$lib/libfreetype.a" "$lib/libharfbuzz.a" "$lib/libfribidi.a"
    if [[ "$sdk" == macosx ]]; then
        local dest="$OUT/lib/desktop/darwin-$5"
        mkdir -p "$dest"
        xcrun --sdk macosx clang++ -dynamiclib -arch "$arch" -isysroot "$sysroot" "$minflag" \
            -Wl,-force_load,"$base/libass.a" -liconv -lz -lbz2 \
            -install_name '@rpath/libnomercy_ass.dylib' -o "$dest/libnomercy_ass.dylib"
        return
    fi
    printf 'module Libass { header "ass/ass.h" export * }\n' > "$base/include/module.modulemap"
}

slice macos-arm64      macosx            arm64  -mmacosx-version-min=11.0 aarch64
# The diagnostic job runs the same macOS binary and mask assertions
# before the other six slices and the full release matrix are ready.
if [[ "${1:-}" == --macos-arm64-only ]]; then exit 0; fi
slice macos-x64        macosx            x86_64 -mmacosx-version-min=11.0 x86-64
slice ios-arm64        iphoneos          arm64  -mios-version-min=15.0
slice ios-sim-arm64    iphonesimulator   arm64  -mios-simulator-version-min=15.0
slice ios-sim-x64      iphonesimulator   x86_64 -mios-simulator-version-min=15.0
slice tvos-arm64       appletvos         arm64  -mtvos-version-min=15.0
slice tvos-sim-arm64   appletvsimulator  arm64  -mtvos-simulator-version-min=15.0

prefix="$ROOT/build/prefix"
xcrun lipo -create "$prefix/apple-ios-sim-arm64/libass.a" "$prefix/apple-ios-sim-x64/libass.a" \
    -output "$prefix/ios-simulator.a"
mv "$prefix/ios-simulator.a" "$prefix/apple-ios-sim-arm64/libass.a"
args=()
for name in ios-arm64 ios-sim-arm64 tvos-arm64 tvos-sim-arm64; do
    args+=(-library "$prefix/apple-$name/libass.a" -headers "$prefix/apple-$name/include")
done
rm -rf "$OUT/lib/libass.xcframework"
xcodebuild -create-xcframework "${args[@]}" -output "$OUT/lib/libass.xcframework"
