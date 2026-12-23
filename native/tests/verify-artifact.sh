#!/usr/bin/env bash
# Exercise the packaged import tables, independently of the Meson options.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
mkdir stage

compile() {
    printf 'extern void %s(void); void render(void) { %s(); }\n' "$1" "$1" |
        cc -shared -fPIC -x c - -o "stage/$2"
}

reject() {
    tar -czf fixture.tar.gz -C stage .
    if bash "$root/scripts/verify-artifact.sh" "$1" fixture.tar.gz >log 2>&1; then
        echo "Accepted forbidden import $2 on $1" >&2
        exit 1
    fi
    grep -F 'native/no-system-provider-built-in' log | grep -F "$2" >/dev/null
    test ! -e fixture.tar.gz.sha256
    echo "PASS $1 rejected $2 before hashing"
}

for symbol in FcConfigGetCurrent CTFontCreateWithName DWriteCreateFactory; do
    compile "$symbol" libass.so.1.0.0
    reject linux-x64 "$symbol"
done

# A dependency can survive even without a named provider function.
cc -shared -x c /dev/null -o libfontconfig.so
cc -shared -x c /dev/null -Wl,--no-as-needed -L. -lfontconfig -o stage/libass.so.1.0.0
reject linux-x64 libfontconfig.so
rm stage/libass.so.1.0.0

compile FT_Init_FreeType libass.so
compile FcInit libnm_ass_surface.so
reject android-x86_64 FcInit
compile fcntl libnm_ass_surface.so
tar -czf fixture.tar.gz -C stage .
bash "$root/scripts/verify-artifact.sh" android-x86_64 fixture.tar.gz
sha256sum -c fixture.tar.gz.sha256
