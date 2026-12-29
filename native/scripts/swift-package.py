"""Package the merged Apple runtime as a self-contained SwiftPM dependency."""
import argparse
import hashlib
import json
from pathlib import Path
import plistlib
import shutil
import tempfile

import stage

native = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("version")
parser.add_argument("--from-archive", action="store_true", help="Use the Apple tarball in native/build/dist")
args = parser.parse_args()
version = args.version
dist = native / "build/dist"


def load_framework(temp: Path) -> Path:
    if args.from_archive:
        # Keep a partial build separate from the staged multi-platform runtime.
        archive = dist / f"libass-{version}-apple.tar.gz"
        files = stage.inspect(archive, "apple")
        stage.stage(archive, "apple", {temp / p.relative_to(stage.RUNTIME): e for p, e in files.items()})
        return temp / "libass.xcframework"
    metadata = json.loads((stage.RUNTIME / "payload.json").read_text())
    if metadata["version"] != version or "apple" not in metadata["targets"]:
        raise ValueError("Stage the matching Apple runtime first")
    return stage.RUNTIME / "libass.xcframework"


def validate(framework: Path) -> None:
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

dist.mkdir(exist_ok=True)
with tempfile.TemporaryDirectory() as runtime, tempfile.TemporaryDirectory() as temp:
    framework = load_framework(Path(runtime))
    validate(framework)
    package = Path(temp) / "NoMercyLibass"
    shutil.copytree(native / "swift", package)
    shutil.copytree(framework, package / framework.name)
    shutil.copy(native / "fonts/default.ttf", package / "Sources/NoMercyLibass")
    shutil.copytree(native / "fonts/fallback", package / "Sources/NoMercyLibass/fallback")
    shutil.copy(native.parent / "engine-kmp/NOTICE-fonts.md", package)
    archive = Path(shutil.make_archive(str(dist / f"NoMercyLibass-{version}"), "zip", temp))
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    archive.with_suffix(".zip.sha256").write_text(f"{digest}  {archive.name}\n")
    print(archive)
