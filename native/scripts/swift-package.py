"""Package the merged Apple runtime as a self-contained SwiftPM dependency."""
import hashlib
import json
from pathlib import Path
import plistlib
import shutil
import sys
import tempfile

native = Path(__file__).resolve().parents[1]
metadata = json.loads((native / "build/runtime/payload.json").read_text())
if metadata["version"] != sys.argv[1] or "apple" not in metadata["targets"]:
    raise ValueError("Stage the matching Apple runtime first")
framework = native / "build/runtime/libass.xcframework"
slices = plistlib.loads((framework / "Info.plist").read_bytes())["AvailableLibraries"]
targets = set()
for item in slices:
    root = framework / item["LibraryIdentifier"]
    headers = root / item["HeadersPath"]
    for file in [root / item["LibraryPath"], headers / "ass/ass.h", headers / "module.modulemap"]:
        if not file.is_file():
            raise ValueError(f"{file} missing. Rebuild the Apple payload with build-apple.sh")
    for arch in item["SupportedArchitectures"]:
        targets.add((item["SupportedPlatform"], item.get("SupportedPlatformVariant"), arch))
required = {
    ("ios", None, "arm64"), ("ios", "simulator", "arm64"), ("ios", "simulator", "x86_64"),
    ("tvos", None, "arm64"), ("tvos", "simulator", "arm64"),
}
if required - targets:
    raise ValueError(f"Missing Apple slices {required - targets}")

version = sys.argv[1]
dist = native / "build/dist"
dist.mkdir(exist_ok=True)
with tempfile.TemporaryDirectory() as temp:
    package = Path(temp) / "NoMercyLibass"
    shutil.copytree(native / "swift", package)
    shutil.copytree(framework, package / framework.name)
    shutil.copy(native / "fonts/default.ttf", package / "Sources/NoMercyLibass")
    shutil.copy(native.parent / "engine-kmp/NOTICE-fonts.md", package)
    archive = Path(shutil.make_archive(str(dist / f"NoMercyLibass-{version}"), "zip", temp))
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    archive.with_suffix(".zip.sha256").write_text(f"{digest}  {archive.name}\n")
    print(archive)
