"""Run both real players on a generated, fully encrypted ASS counter."""
import argparse
import hashlib
from itertools import product
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent
# Public test values shared with check-clearkey.py. Never use real keys.
KEY = "label=:key_id=00112233445566778899aabbccddeeff:key=ffeeddccbbaa99887766554433221100"


def generate(folder, packager):
    original = folder / "counter.mp4"
    source = folder / "pattern.mp4"
    clear = folder / "clear.mp4"
    protected = folder / "protected.mp4"
    subprocess.run([sys.executable, "-B", TOOLS / "gen-ass.py", folder], check=True)
    subprocess.run([sys.executable, "-B", TOOLS / "gen-clip.py", original], check=True)
    # Keep both versions on the same timeline starting at video PTS zero.
    subprocess.run(["ffmpeg", "-v", "error", "-i", original, "-an", "-frames:v", "600",
                    "-c:v", "libx264", "-profile:v", "high", "-level:v", "3.1",
                    "-bf", "0", "-g", "48", "-crf", "14", source], check=True)
    for path in (clear, protected):
        command = [packager, f"in={source},stream=video,output={path}"]
        if path == protected:
            command.extend(["--enable_raw_key_encryption", "--clear_lead", "0", "--keys", KEY,
                            "--protection_scheme", "cenc", "--protection_systems", "CommonSystem"])
        subprocess.run(command, check=True)
    return clear, protected, folder / "counter.ass"


def revision(root):
    def git(*args):
        return subprocess.check_output(["git", "-C", root, *args], text=True).strip()

    try:
        return {"commit": git("rev-parse", "HEAD"), "dirty": bool(git("status", "--porcelain"))}
    except (OSError, subprocess.CalledProcessError):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--packager", default="packager", help="Shaka Packager executable")
    parser.add_argument("--browser", choices=("chrome", "firefox"))
    parser.add_argument("--player-root", type=Path, default=TOOLS.parents[3] / "nomercy-player-web")
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    browsers = [args.browser] if args.browser else ["chrome", "firefox"]
    builds = {"libass": revision(TOOLS.parents[2]), "player": revision(args.player_root)}
    failed = False
    with tempfile.TemporaryDirectory(prefix="ass-counter-") as work:
        root = Path(work)
        clear, protected, ass = generate(root, args.packager)
        hashes = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in (clear, protected, ass)}
        (output / "inputs.json").write_text(json.dumps({"sha256": hashes, "builds": builds}, indent=2) + "\n", encoding="utf-8")
        for browser, continuous in product(browsers, (False, True)):
            label = f"{browser}-continuous" if continuous else browser
            folder = root / label
            result = subprocess.run([
                "node", TOOLS / "check-player-seeks.mjs", folder, "--browser", browser,
                "--clip", clear, "--clearkey-clip", protected, "--ass", ass,
                "--player-root", args.player_root.resolve(), *(["--continuous"] if continuous else []),
            ], env={**os.environ, "PYTHON": sys.executable, "PYTHONDONTWRITEBYTECODE": "1"})
            failed |= result.returncode != 0
            for name in ("timing.json", "pairs.txt"):
                src = folder / name
                if src.is_file():
                    (output / f"{label}-{name}").write_bytes(src.read_bytes())
                else:
                    failed = True
                    print(f"{label} did not produce {name}", file=sys.stderr)
    print(f"Results saved in {output}")
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
