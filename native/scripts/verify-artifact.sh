#!/usr/bin/env bash
# Verify the bytes selected for distribution, independently of the build prefix.
set -euo pipefail
export LC_ALL=C
scripts="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
platform="${1:?usage: verify-artifact.sh <platform> <archive>}"
archive="${2:?missing archive}"
# GNU tar interprets the colon in a Windows drive letter as a remote host.
cd "$(dirname "$archive")"
archive=$(basename "$archive")
binary=$(mktemp)
trap 'rm -f "$binary"' EXIT

read_member() {
    tar -xOf "$archive" "./$1" > "$binary"
    if [[ ! -s "$binary" ]]; then
        echo "Empty $platform member: $1" >&2
        exit 1
    fi
}

check_format() {
    local format imports
    read_member "$1"
    format=$(file -b "$binary")
    if [[ ! "$format" =~ $2 ]]; then
        echo "Unexpected binary for $platform/$1: $format" >&2
        exit 1
    fi
    echo "$platform/$1: $format"
    case "$platform" in
        windows-x64)
            imports=$(objdump -p "$binary" | awk '/The Export Tables/ { done = 1 } !done')
            ;;
        *)
            # readelf understands both Android ARM variants on the x86 runner.
            imports=$(readelf --wide --dynamic --dyn-syms "$binary" | awk '/NEEDED| UND /')
            ;;
    esac
    bash "$scripts/check-imports.sh" "$platform/$1" <<< "$imports"
}

apple_slice() {
    local member="$1" arch imports
    read_member "$member"
    shift
    xcrun lipo "$binary" -verify_arch "$@"
    for arch in "$@"; do
        imports=$(xcrun nm -arch "$arch" -u -j "$binary")
        if [[ "$member" == *.dylib ]]; then
            imports+=$'\n'$(xcrun otool -arch "$arch" -L "$binary")
        fi
        bash "$scripts/check-imports.sh" "$platform/$member/$arch" <<< "$imports"
    done
}

x64='^ELF 64-bit LSB shared object, x86-64,'
case "$platform" in
    android-*)
        case "$platform" in
            android-arm64-v8a) format='^ELF 64-bit LSB shared object, ARM aarch64,' ;;
            android-armeabi-v7a) format='^ELF 32-bit LSB shared object, ARM,' ;;
            android-x86_64) format="$x64" ;;
            *) echo "Unknown Android ABI: $platform" >&2; exit 1 ;;
        esac
        check_format libass.so "$format"
        check_format libnm_ass_surface.so "$format"
        ;;
    linux-x64)
        library=$(tar -tzf "$archive" | grep -E '^\./libass\.so\.[0-9]+\.[0-9]+\.[0-9]+$')
        check_format "${library#./}" "$x64"
        ;;
    windows-x64)
        check_format libass-9.dll '^PE32\+ .*\(DLL\).*x86-64'
        ;;
    wasm)
        read_member nomercy-libass-worker.js
        read_member nomercy-libass-worker.data
        read_member nomercy-libass-worker.wasm
        imports=$(node -e '
            const wasm = new WebAssembly.Module(require("node:fs").readFileSync(process.argv[1]))
            for (const entry of WebAssembly.Module.imports(wasm)) console.log(entry.module, entry.name)
        ' "$binary")
        bash "$scripts/check-imports.sh" "$platform/nomercy-libass-worker.wasm" <<< "$imports"
        ;;
    apple)
        apple_slice desktop/darwin-aarch64/libnomercy_ass.dylib arm64
        apple_slice desktop/darwin-x86-64/libnomercy_ass.dylib x86_64
        for slice in ios-arm64 tvos-arm64 tvos-arm64-simulator; do
            apple_slice "libass.xcframework/$slice/libass.a" arm64
        done
        apple_slice libass.xcframework/ios-arm64_x86_64-simulator/libass.a arm64 x86_64
        ;;
    *) echo "Unknown platform: $platform" >&2; exit 1 ;;
esac

if command -v sha256sum >/dev/null; then
    sha256sum "$archive" > "$archive.sha256"
else
    shasum -a 256 "$archive" > "$archive.sha256"
fi
cat "$archive.sha256"
