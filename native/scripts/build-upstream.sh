#!/usr/bin/env bash
# Build the independent libass used by libmpv for the pixel comparisons.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=../versions.env
. "${root}/versions.env"
archive="${root}/build/src/libass-${LIBASS_VERSION}.tar.gz"
echo "${LIBASS_SHA256}  ${archive}" | sha256sum --check

# Only reuse the pinned static dependencies of the Linux build. The engine's
# extracted libass tree can contain local patches and must never be the oracle.
prefix="${root}/build/prefix/linux-x86-64"
export PKG_CONFIG_LIBDIR="${prefix}/lib/pkgconfig"
unset PKG_CONFIG_PATH
for dep in freetype2 fribidi harfbuzz; do
    installed=$(pkg-config --variable=prefix "${dep}")
    test "${installed}" = "${prefix}"
done

out="${root}/build/upstream"
mkdir -p "${out}"
tmp="$(mktemp -d "${out}/build.XXXXXXXX")"
trap 'rm -rf -- "${tmp}"' EXIT
tar -xzf "${archive}" -C "${tmp}"
meson setup "${tmp}/out" "${tmp}/libass-${LIBASS_VERSION}" \
    --cross-file "${root}/cross/linux-x86-64.ini" --buildtype release --wrap-mode=nodownload \
    --prefix "${tmp}/install" --libdir lib -Ddefault_library=shared -Dasm=enabled \
    -Dfontconfig=disabled -Drequire-system-font-provider=false
meson compile -C "${tmp}/out" -j "${BUILD_JOBS:-3}"
meson install -C "${tmp}/out" --no-rebuild
cp -L "${tmp}/install/lib/libass.so.9" "${out}/libass.so.9"
cd "${out}"
sha256sum libass.so.9 > libass.so.9.sha256
echo "Upstream libass ${LIBASS_VERSION} built from ${LIBASS_SHA256}"
