"""Combine independent GPU and libmpv comparison logs and verify repeated payloads."""
import argparse
import hashlib
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[2]


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def summary(gpu: str, mpv: str) -> dict:
    native = ROOT / "native/build"
    metadata = json.loads((native / "runtime/payload.json").read_bytes())
    version = metadata["version"]
    archives = {}
    for target in metadata["targets"]:
        name = f"libass-{version}-{target}.tar.gz"
        first = digest(native / "dist" / name)
        if digest(native / "repeat" / name) != first:
            raise ValueError(f"{target}: repeated archive differs")
        archives[name] = first
    rows = []
    for line in (ROOT / "conformance/cases/chunks.txt").read_text().splitlines():
        case, rate = line.split()
        name = re.escape(f"{case} {rate}")
        web, = re.findall(name + r" (\d+) frames, mismatches 0 +GPU failures 0 max delta (\d+)", gpu)
        ref, = re.findall(name + r": (\d+) frames, 0 failed, maximum delta (\d+)", mpv)
        count = int(web[0])
        if count != int(ref[0]) or count != 10 * int(rate) + 1 or max(int(web[1]), int(ref[1])) > 1:
            raise ValueError(f"Bad comparison in {line}")
        rows.append(dict(name=case, fps=int(rate), frames=count,
                         webGlMaxDelta=int(web[1]), mpvMaxDelta=int(ref[1])))
    total = sum(row["frames"] for row in rows)
    if f"{total} frames checked, 0 differences" not in gpu:
        raise ValueError("Incomplete GPU test")
    return dict(version=version, size=[320, 180], frames=total, archiveSha256=archives,
                unit="per-channel absolute delta on premultiplied RGBA",
                cases=rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gpu", type=Path)
    parser.add_argument("mpv", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    result = summary(args.gpu.read_text(encoding="utf-8"), args.mpv.read_text(encoding="utf-8"))
    args.output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"{result['frames']} frames, {len(result['cases'])} comparisons")
