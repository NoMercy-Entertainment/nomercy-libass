"""Combine independent GPU and libmpv comparison logs and verify repeated payloads."""
import argparse
import hashlib
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[2]


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def chunk_names(lines: list[str]) -> list[str]:
    rates: dict[str, set[str]] = {}
    for line in lines:
        name, fps = line.split()
        group = rates.setdefault(name, set())
        if fps in group:
            raise ValueError(f"Duplicate chunk {line}")
        group.add(fps)
    static = sum(group == {"1"} for group in rates.values())
    moving = sum(group == {"24", "30", "60"} for group in rates.values())
    if static < 6 or moving < 6 or static + moving != len(rates):
        raise ValueError("Incomplete static or moving chunk set")
    return list(rates)


def comparison_cases(root: Path) -> dict[str, str]:
    folder = root / "conformance/cases"
    chunks = (folder / "chunks.txt").read_text().splitlines()
    names = chunk_names(chunks) + ["fallback-size"]
    sizes = dict(row.split() for row in (folder / "surfaces.txt").read_text().splitlines())
    if set(sizes) != {"640x360", "1280x720", "1920x1080"}:
        raise ValueError("Missing or unexpected comparison size")
    extra = [f"{name} {size}" for size in sizes for name in names]
    rows = (folder / "surfaces.sha256").read_text().splitlines()
    if [row.rsplit(" ", 1)[0] for row in rows] != extra:
        raise ValueError("Incomplete surface matrix")
    return {line: sizes.get(line.split()[1], "bt601") for line in chunks + extra}


def frame_results(gpu: str, mpv: str) -> list[dict]:
    color = [line for line in mpv.splitlines() if line.startswith("E10 screenshot-raw:")]
    if color != ["E10 screenshot-raw: 15 comparisons, 0 failed"]:
        raise ValueError("Missing or unsuccessful colour check")
    rows = []
    for line, matrix in comparison_cases(ROOT).items():
        case, rate = line.split()
        size = list(map(int, rate.split("x"))) if "x" in rate else [320, 180]
        fps = 1 if "x" in rate else int(rate)
        name = re.escape(line)
        web_line, = re.findall(r"^" + name + r" .*", gpu, re.MULTILINE)
        ref_line, = re.findall(r"^" + name + r": .*", mpv, re.MULTILINE)
        web = re.fullmatch(name + r" (\d+) frames, mismatches 0 +GPU failures 0 max delta (\d+)", web_line)
        ref = re.fullmatch(name + r": (\d+) frames, 0 failed, maximum delta (\d+)", ref_line)
        count = 10 * fps + 1
        if not web or not ref or int(web[1]) != count or int(ref[1]) != count or max(int(web[2]), int(ref[2])) > 1:
            raise ValueError(f"Bad comparison in {line}")
        rows.append(dict(name=case, size=size, matrix=matrix, fps=fps, frames=count,
                         webGlMaxDelta=int(web[2]), mpvMaxDelta=int(ref[2])))
    total = sum(row["frames"] for row in rows)
    if [line for line in gpu.splitlines() if " frames checked," in line] != [f"{total} frames checked, 0 differences"]:
        raise ValueError("Incomplete GPU test")
    return rows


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
    rows = frame_results(gpu, mpv)
    total = sum(row["frames"] for row in rows)
    return dict(version=version, frames=total, archiveSha256=archives,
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
