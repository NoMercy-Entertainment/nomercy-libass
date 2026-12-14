"""Flatten versioned Maven publications for the NoMercy GitHub release mirror."""
from pathlib import Path
import hashlib
import shutil
import sys


def assemble(repo: Path, version: str, dest: Path, signed: bool) -> None:
    publications = list((repo / "tv/nomercy").glob(f"engine-*/{version}"))
    names = {path.parent.name for path in publications}
    if not {"engine-api", "engine-kmp", "engine-kmp-jvm", "engine-kmp-android"} <= names:
        raise ValueError(f"Missing publication, found {sorted(names)}")
    dest.mkdir(parents=True, exist_ok=True)
    total = 0
    for folder in publications:
        if not (folder / f"{folder.parent.name}-{version}.pom").is_file():
            raise ValueError(f"Missing POM in {folder}")
        for asset in folder.iterdir():
            if asset.suffix not in {".pom", ".aar", ".module", ".klib", ".jar"}:
                continue
            if f"-{version}" not in asset.name:
                raise ValueError(asset.name)
            sha = asset.with_name(asset.name + ".sha1")
            if hashlib.sha1(asset.read_bytes()).hexdigest() != sha.read_text().strip():
                raise ValueError(f"Bad checksum for {asset.name}")
            signature = asset.with_name(asset.name + ".asc")
            files = [asset, sha, signature] if signed else [asset, sha]
            for file in files:
                if not file.stat().st_size or (dest / file.name).exists():
                    raise ValueError(file.name)
                shutil.copyfile(file, dest / file.name)
                total += 1
    print(f"Prepared {total} files in {len(names)} publications")


if __name__ == "__main__":
    assemble(Path("build/maven"), sys.argv[1], Path("build/maven-assets"), "--signed" in sys.argv)
