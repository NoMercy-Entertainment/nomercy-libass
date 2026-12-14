"""Produce deterministic gzip and tar metadata on Linux and macOS."""
import gzip
from pathlib import Path
import sys
import tarfile


def normalize(entry: tarfile.TarInfo) -> tarfile.TarInfo:
    entry.mtime = entry.uid = entry.gid = 0
    entry.uname = entry.gname = ""
    entry.mode = 0o755 if entry.isdir() else 0o644
    entry.pax_headers = {}
    return entry


if __name__ == "__main__":
    with Path(sys.argv[2]).open("wb") as file:
        with gzip.GzipFile(filename="", mode="wb", fileobj=file, mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode="w") as archive:
                archive.add(sys.argv[1], arcname=".", filter=normalize)
