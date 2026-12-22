"""Compile the SDR TV compositor for an Android archive or a local test checkout."""
import argparse
import os
from pathlib import Path
import platform
import subprocess

ROOT = Path(__file__).resolve().parents[2]
ABIS = {"arm64-v8a": "aarch64-linux-android", "armeabi-v7a": "armv7a-linux-androideabi",
        "x86_64": "x86_64-linux-android"}


def build():
    parser = argparse.ArgumentParser()
    parser.add_argument("--release-abi", choices=ABIS)
    abi_target = parser.parse_args().release_abi
    sdk = Path(os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT") or ".")
    ndk = Path(os.environ.get("ANDROID_NDK_HOME") or sdk / "ndk/27.0.12077973")
    host = {"Windows": "windows", "Darwin": "darwin", "Linux": "linux"}[platform.system()]
    toolchain = ndk / "toolchains/llvm/prebuilt" / (host + "-x86_64") / "bin"
    if abi_target:
        toolchain = Path(os.environ["NDK_BIN"])
    clang = toolchain / ("clang.exe" if host == "windows" else "clang")
    if not clang.is_file():
        raise SystemExit("Install Android NDK 27.0.12077973 or set ANDROID_NDK_HOME")
    src = ROOT / "engine-kmp/src/androidMain"
    for abi, triple in ABIS.items():
        if abi_target and abi != abi_target:
            continue
        folder = ROOT / "native/build/prefix" / ("android-" + abi) / "lib" if abi_target else src / "jniLibs" / abi
        dest = folder / "libnm_ass_surface.so"
        dest.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run([clang, "--target=" + triple + "29", "-std=c11", "-O3", "-Wall", "-Wextra",
                        "-Werror", "-fPIC", "-shared", "-fvisibility=hidden", "-Wl,-z,defs",
                        "-Wl,-z,max-page-size=16384", "-Wl,-soname," + dest.name, "-Wl,-s",
                        src / "c/ass_surface.c", "-o", dest], check=True)


if __name__ == "__main__":
    build()
