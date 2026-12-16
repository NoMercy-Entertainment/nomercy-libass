"""Check the built target instead of relying on the requested Meson flags."""
import json
from pathlib import Path
import re
import subprocess
import sys

BUILD = Path(__file__).resolve().parents[1] / "build"


def verify(target: str) -> None:
    out = BUILD / "out" / target
    binary = BUILD / "prefix" / target
    required = {"fontconfig": "disabled", "require-system-font-provider": False}
    if target.startswith("windows-"):
        required["directwrite"] = "disabled"
    if target.startswith("apple-"):
        required["coretext"] = "disabled"
    for component in ("libass", "fribidi", "freetype", "harfbuzz"):
        path = out / component / "meson-info/intro-buildoptions.json"
        options = {row["name"]: row["value"] for row in json.loads(path.read_bytes())}
        expect = required if component == "libass" else {"default_library": "static"}
        if component == "libass" and target == "android-arm64-v8a":
            contracts = [flag for flag in options.get("c_args", []) if flag.startswith("-ffp-contract=")]
            if not contracts or contracts[-1] != "-ffp-contract=off":
                raise ValueError(f"{target}/libass needs -ffp-contract=off for desktop mask parity")
        if component == "freetype":
            expect["hvf"] = "disabled"
        for name, value in expect.items():
            if options.get(name) != value:
                raise ValueError(f"{target}/{component}: expected {name}={value}")
    if target.startswith("windows-"):
        dll, = (binary / "bin").glob("libass*.dll")
        report = subprocess.check_output(["x86_64-w64-mingw32-objdump", "-p", dll], text=True)
    elif target.startswith(("linux-", "android-")):
        report = subprocess.check_output(["readelf", "-d", binary / "lib/libass.so"], text=True)
    else:
        report = ""
    for line in report.splitlines():
        if ("NEEDED" in line or "DLL Name:" in line) and re.search(
            "fontconfig|freetype|fribidi|harfbuzz|dwrite|libstdc|libgcc", line, re.I
        ):
            raise ValueError(f"Unexpected dependency in {target}: {line}")
    print(f"{target} verified")


if __name__ == "__main__":
    for name in sys.argv[1:]:
        verify(name)
