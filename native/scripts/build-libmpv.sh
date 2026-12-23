#!/usr/bin/env bash
# Build the software reference against the separate upstream libass.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=../versions.env
. "${root}/versions.env"
ref="${root}/build/reference"
mkdir -p "${ref}"/{downloads,lib/pkgconfig,include/ass,mpv}
cd "${ref}"
fetch_source() {
    local name="$1" digest="$2" url="$3"
    if [[ ! -s "downloads/${name}" ]]; then
        curl --retry 3 -fsSL "${url}" -o "downloads/${name}"
    fi
    echo "${digest}  downloads/${name}" | sha256sum --check
}
fetch_source mpv.tar.gz "${MPV_SHA256}" \
    "https://github.com/mpv-player/mpv/archive/refs/tags/v${MPV_VERSION}.tar.gz"
fetch_source libass.tar.gz "${LIBASS_SHA256}" \
    "https://github.com/libass/libass/releases/download/${LIBASS_VERSION}/libass-${LIBASS_VERSION}.tar.gz"
tar -xzf downloads/mpv.tar.gz -C mpv --strip-components=1
tar -xzf downloads/libass.tar.gz -C include/ass --strip-components=2 \
    "libass-${LIBASS_VERSION}/libass/ass.h" "libass-${LIBASS_VERSION}/libass/ass_types.h"
if [[ -z "${LIBASS_REFERENCE:-}" ]]; then
    (cd "${root}/build/upstream" && sha256sum --check libass.so.9.sha256)
fi
library="${LIBASS_REFERENCE:-${root}/build/upstream/libass.so.9}"
test -s "${library}"
library=$(realpath "${library}")
ln -sf "${library}" lib/libass.so.9
ln -sf libass.so.9 lib/libass.so
cat >lib/pkgconfig/libass.pc <<PC
Name: libass
Description: NoMercy reference runtime
Version: ${LIBASS_VERSION}
Libs: -L${ref}/lib -lass
Cflags: -I${ref}/include
PC
export PKG_CONFIG_PATH="${ref}/lib/pkgconfig:${PKG_CONFIG_PATH:-}"
export LD_LIBRARY_PATH="${ref}/lib:${LD_LIBRARY_PATH:-}"
meson setup --wipe out mpv --buildtype=release -Dauto_features=disabled \
    -Dlibmpv=true -Dlibavdevice=enabled -Dcplayer=false -Dbuild-date=false -Dgl=disabled -Dvulkan=disabled
meson compile -C out -j "${BUILD_JOBS:-3}"
test -s out/libmpv.so.2
resolved="$(ldd out/libmpv.so.2 | awk '/libass.so.9 =>/ {print $3}')"
resolved=$(realpath "${resolved}")
[[ "${resolved}" == "${library}" ]]
echo "libmpv ${MPV_VERSION} linked to ${resolved}"
