"""Measure shared-engine clones and legacy dependencies in sibling applications."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
BASELINE = ROOT / "contract/debt.json"
LEGACY = re.compile(r"OctopusPlugin|nomercy-subtitle-octopus|SubtitlePlugin|subtitles-ass|"
                    r"subtitles-libass|ass-kt|js/octopus|libass-build/build-ios")
SCOPES = {
    "nomercy-libass": ["native/scripts", "native/swift", "contract", "engine-web/src",
                       "engine-web/test", "engine-api/src", "engine-kmp/src", "conformance/tools"],
    "nomercy-player-web": ["packages/video-player/src/plugins/ass-subtitles"],
    "nomercy-player-kmp": ["packages/video-player/ass-subtitles/src"],
}


def copies(root: Path, paths: list[str]) -> int:
    # Renamed modules can leave empty source directories in existing checkouts.
    extensions = {".ts", ".mts", ".kt", ".py", ".sh", ".swift"}
    missing = [path for path in paths if not any(
        file.suffix in extensions and file.is_file() for file in (root / path).rglob("*")
    )]
    if missing:
        raise SystemExit(f"No sources for duplicate check in {root.name}: {', '.join(missing)}")
    tool = ROOT / "engine-web/node_modules/.bin" / ("jscpd.cmd" if os.name == "nt" else "jscpd")
    report = ROOT / "build/copies" / root.name
    (report / "jscpd-report.json").unlink(missing_ok=True)
    subprocess.run([str(tool), "--min-tokens", "40", "--min-lines", "1",
                    "--reporters", "json", "--format", "typescript,kotlin,python,bash,swift",
                    "--output", str(report), *paths], cwd=root, check=True, stdout=subprocess.DEVNULL)
    return len(json.loads((report / "jscpd-report.json").read_text())["duplicates"])


def old_names(repo: Path) -> int:
    paths = subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard",
                                     "--", "*.ts", "*.vue", "*.kt", "*.kts", "*.swift", "*/package.json",
                                     "package.json", "*.toml"], cwd=repo).decode().split("\0")
    count = 0
    for name in set(paths):
        file = repo / name
        if file.is_file():
            count += len(LEGACY.findall(file.read_text(encoding="utf-8", errors="replace")))
    return count


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", action="store_true", help="Require the two player and two app checkouts")
    parser.add_argument("--record", action="store_true", help="Record initial or reduced counts")
    args = parser.parse_args()
    baseline = json.loads(BASELINE.read_text()) if BASELINE.exists() else {}
    names = list(SCOPES) + ["nomercy-app-web", "nomercy-app-kmp"] if args.workspace else ["nomercy-libass"]
    increased = False
    for name in names:
        repo = ROOT if name == "nomercy-libass" else ROOT.parent / name
        counts = {"legacyNames": old_names(repo)}
        if name in SCOPES:
            counts["duplicateBlocks"] = copies(repo, SCOPES[name])
        print(name, counts)
        for key, value in counts.items():
            previous = baseline.get(name, {}).get(key)
            if (previous is None and not args.record) or (previous is not None and value > previous):
                increased = True
        baseline[name] = counts
    if increased:
        raise SystemExit("Debt increased or has no baseline")
    if args.record:
        BASELINE.write_text(json.dumps(baseline, indent=2) + "\n", encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
