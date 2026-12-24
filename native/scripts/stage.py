"""Stage local release archives for engine builds. Never fetch at playback time."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
NATIVE = ROOT / "native"
RUNTIME = NATIVE / "build/runtime"
WORKER = ROOT / "engine-web/dist/worker"


def destination(target: str, member: str) -> Path | None:
    if target == "wasm" and member in {
        "nomercy-libass-worker." + suffix for suffix in ("wasm", "data", "js")
    }:
        return WORKER / member
    if target.startswith("android-") and member in {"libass.so", "libnm_ass_surface.so"}:
        abi = target.removeprefix("android-")
        return ROOT / "engine-kmp/src/androidMain/jniLibs" / abi / member
    if target == "windows-x64" and member == "libass-9.dll":
        return RUNTIME / "desktop/win32-x86-64/nomercy_ass.dll"
    if target == "linux-x64" and member.startswith("libass.so."):
        return RUNTIME / "desktop/linux-x86-64/libnomercy_ass.so"
    if target == "apple" and member in {
        f"desktop/darwin-{arch}/libnomercy_ass.dylib" for arch in ("aarch64", "x86-64")
    }:
        return RUNTIME / member
    if target == "apple" and member.startswith("libass.xcframework/"):
        return RUNTIME / member
    return None


def inspect(archive: Path, target: str) -> dict[Path, tarfile.TarInfo]:
    entries = {}
    with tarfile.open(archive, "r:gz") as payload:
        for entry in payload:
            if not entry.isfile():
                continue
            name = entry.name.removeprefix("./")
            if ".." in name or "\\" in name or ":" in name or name.startswith("/"):
                raise ValueError(name)
            path = destination(target, name)
            if path is None:
                continue
            if entry.size == 0 or path in entries:
                raise ValueError(f"Empty or duplicate artifact: {entry.name}")
            entries[path] = entry
    if len(entries) < (3 if target == "wasm" else 1):
        raise ValueError(f"Incomplete {target} payload")
    return entries


def stage(archive: Path, target: str, entries: dict[Path, tarfile.TarInfo]) -> None:
    with tarfile.open(archive, "r:gz") as payload:
        for path, entry in entries.items():
            path.parent.mkdir(parents=True, exist_ok=True)
            data = payload.extractfile(entry)
            if data is None:
                raise ValueError(entry.name)
            with data, path.open("wb") as stream:
                shutil.copyfileobj(data, stream)
    print(f"{target} staged ({len(entries)} files)")


def verify_checksum(archive: Path) -> None:
    record = archive.with_name(archive.name + ".sha256").read_text(encoding="ascii").rstrip("\n")
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    if record not in (f"{digest}  {archive.name}", f"{digest} *{archive.name}"):
        raise ValueError(f"Digest or filename mismatch for {archive.name}")
    print(f"{archive.name} verified ({digest})")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archives", type=Path, default=NATIVE / "build/dist")
    parser.add_argument("--version", help="Use the current build's archives instead of the bootstrap release")
    parser.add_argument("--verify-checksums", action="store_true", help="Require a matching .sha256 per archive")
    parser.add_argument("--without-apple", action="store_true", help="Local Linux/Windows builds only")
    parser.add_argument("--wasm-only", action="store_true", help="Stage only the web worker, leaving native runtimes alone")
    args = parser.parse_args()
    pinned: dict[str, str] = json.loads((NATIVE / "bootstrap.json").read_text())
    archives = {}
    versions = set()
    for name, digest in pinned.items():
        match = re.fullmatch(r"libass-(\d+\.\d+\.\d+(?:-\d+)?)-(.+)\.tar\.gz", name)
        if not match:
            raise ValueError(name)
        bootstrap, target = match.groups()
        if args.wasm_only and target != "wasm":
            continue
        if target == "apple" and args.without_apple:
            continue
        version = args.version or bootstrap
        versions.add(version)
        archive = args.archives / name.replace(bootstrap, version)
        if not args.version and not archive.exists():
            subprocess.run([
                "gh", "release", "download", "v" + bootstrap, "--repo",
                "NoMercy-Entertainment/nomercy-libass", "-p", name, "-D", str(args.archives),
            ], check=True)
        if not args.version and hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
            raise ValueError(f"Digest mismatch for {name}")
        if args.verify_checksums:
            verify_checksum(archive)
        entries = inspect(archive, target)
        if target.startswith("android-"):
            required = {"libass.so"}
            if args.version:
                required.add("libnm_ass_surface.so")
            if not required.issubset(path.name for path in entries):
                raise ValueError(f"Incomplete {target} payload, expected {sorted(required)}")
        archives[target] = (archive, entries)

    version, = versions
    # The worker archive includes the fallback font and its licensing notice.
    # A font-only archive is byte-identical to default.ttf, so Vite merges
    # the two URLs. The bootstrap release has its own pinned archive digest.
    font = NATIVE / "fonts/default.ttf"
    web_archive, web_files = archives["wasm"]
    if args.version:
        entry = web_files[WORKER / "nomercy-libass-worker.data"]
        with tarfile.open(web_archive, "r:gz") as payload, payload.extractfile(entry) as stream:
            notice = (ROOT / "engine-kmp/NOTICE-fonts.md").read_bytes()
            face = font.read_bytes()
            if stream.read() not in (face + notice, notice + face):
                raise ValueError("Rebuild the Wasm worker with the current fallback font and notice")

    # Preflight the complete set before replacing an installed runtime.
    checksums = []
    for target, (archive, entries) in archives.items():
        if target.startswith("android-"):
            library = entries[destination(target, "libass.so")]
            with tarfile.open(archive, "r:gz") as payload, payload.extractfile(library) as stream:
                checksum = hashlib.sha256(stream.read()).hexdigest()
                checksums.append(f"{checksum}  {target.removeprefix('android-')}")
        stage(archive, target, entries)
    shutil.copyfile(font, WORKER / "default.ttf")
    metadata = {"version": version, "targets": sorted(archives)}
    worker_hashes = {path.name: hashlib.sha256(path.read_bytes()).hexdigest()
                     for path in [*web_files, WORKER / "default.ttf"]}
    (WORKER / "payload.json").write_text(json.dumps({**metadata, "sha256": worker_hashes}) + "\n")
    if args.wasm_only:
        return
    RUNTIME.mkdir(parents=True, exist_ok=True)
    (RUNTIME / "payload.json").write_text(json.dumps(metadata) + "\n")
    manifest = RUNTIME / "android.sha256"
    if args.version:
        manifest.write_text("\n".join(checksums) + "\n")
    else:
        shutil.copyfile(ROOT / "engine-kmp/libass-android.sha256", manifest)


if __name__ == "__main__":
    main()
