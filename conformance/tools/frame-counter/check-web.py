"""Run the web timing regression against the generated clip. Keep every capture, including repeated frames."""
import argparse
import json
from pathlib import Path
import subprocess
import sys

from common import FPS_NUM, FPS_DEN, LEFT_X, RIGHT_X, SQ, STRIP_W, STRIP_Y

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parents[2]
START, SECONDS = 5, 6


def strip(x):
    return f"{x},{STRIP_Y},{STRIP_W},{SQ}"


def measure(fixtures, output, browser, label, rate=1, track="counter", canvas="webgl2", expected=0, start=START, overlap=False, targets=()):
    dest = output / label
    dest.mkdir()
    capture = subprocess.run([
        "node", TOOLS / "web-screencast.mjs", "--kit", ROOT / "engine-web/dist",
        "--clip", fixtures / "fixture.mp4", "--ass", fixtures / (track + ".ass"),
        "--font", ROOT / "conformance/testdata/golden-ass/fonts/dejavu_sans.ttf",
        "--browser", browser, "--out", dest, "--from", str(start), "--seconds", str(SECONDS),
        "--rate", str(rate), "--canvas", canvas, "--overlap", "once" if overlap else "none",
        *(["--seeks", ",".join(map(str, targets))] if targets else []),
    ])
    if not (dest / "timing.json").exists():
        capture.check_returncode()
    stats = json.loads((dest / "timing.json").read_text())
    pairs = dest / "pairs.txt"
    subprocess.run([
        sys.executable, TOOLS / "read-offsets.py", dest / "shots/s%05d.png",
        "--crop-left", strip(LEFT_X), "--crop-right", strip(RIGHT_X),
        "--quiet", "--timing", dest / "timing.json", "--pairs", pairs,
    ], stdout=subprocess.DEVNULL, check=True)
    rows = [line.split() for line in pairs.read_text().splitlines()[1:]]
    video = {int(row[2]) for row in rows if row[2] != "-"}
    matched = sum(row[4] == str(expected) for row in rows)
    measurements = stats["measurements"]
    # A frozen pair gives a misleading perfect offset. Require actual motion
    # through the interval, allowing for capture startup and shutdown.
    frames = int(SECONDS * rate * FPS_NUM / FPS_DEN)
    progress = len(video) >= frames - 2
    if browser in ("firefox", "webkit"):
        # Page screenshots sample playback. Require the exact paused frame
        # and advancement over the whole interval at the requested rate.
        first = int(start * FPS_NUM / FPS_DEN + 1e-8)
        # Screenshot sampling is bounded by wall time, even at 2x.
        minimum = min(frames, int(SECONDS * FPS_NUM / FPS_DEN)) // 2
        progress = (bool(video) and rows[0][2] == str(first) and len(video) >= minimum
                    and max(video) >= first + frames - 2)
    if targets:
        # Keep every requested jump and require its picture to become visible
        # before the next jump. The capture process also verifies seeked events.
        pictures = iter(int(row[2]) for row in rows if row[2] != "-")
        progress = all(any(target - 1 / 20 <= frame * FPS_DEN / FPS_NUM < target + 0.5
                           for frame in pictures) for target in targets)
    complete = capture.returncode == 0 and len(rows) == stats["captured"] == matched and progress
    # Every notification must finish, including one that arrived during a
    # render. There is also one paused pair before the first notification.
    paired = stats["paired"] == len(measurements) + 1 == stats["received"] + 1
    if browser == "webkit":
        # The watchdog can present additional packets without a callback.
        # A seek can also invalidate a callback before it paints.
        paired = stats["paired"] >= len(video) and len(measurements) == stats["received"]
    passed = complete and paired and not stats["skipped"] and stats["canvas"] == canvas
    if targets:
        passed = passed and list(targets) == stats["targets"]
    if overlap:
        passed = passed and stats["queued"] > 0
    print(f"{label}  {matched}/{len(rows)} at {expected:+d}, {len(video)} distinct frames, pass={passed}", flush=True)
    return dict(case=label, startSeconds=start, rate=rate, track=track, canvas=stats["canvas"], browser=stats["browser"],
                expectedOffset=expected, captures=stats["captured"], matching=matched, distinctVideoFrames=len(video),
                renders=len(measurements), callbacks=stats["received"], queuedCallbacks=stats["queued"],
                busyCallbacks=stats["skipped"], browserDrops=stats["droppedByBrowser"],
                paired=stats["paired"], passed=passed)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path, help="New directory for screenshots, counters and report")
    parser.add_argument("--fixtures", type=Path, default=ROOT / "build/counter")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--quick", action="store_true", help="Single normal playback run")
    mode.add_argument("--speed", action="store_true", help="Fast playback and forced worker overlap")
    parser.add_argument("--browser", choices=("chrome", "firefox", "webkit"), default="chrome")
    args = parser.parse_args()
    if args.browser == "webkit" and args.speed:
        parser.error("WebKit supports playback and seeks only")
    args.out.mkdir(parents=True)
    cases = [(f"normal-{n + 1}",) for n in range(1 if args.quick else 4)]
    if args.browser == "webkit":
        cases = [("normal-1",)]
    elif args.speed:
        cases = [("one-half", 1.5), ("double-1", 2), ("double-2", 2),
                 ("double-overlap", 2, "counter", "webgl2", 0, START, True)]
    elif not args.quick:
        if args.browser == "chrome":
            cases += [("half", 0.5), ("one-half", 1.5), ("double", 2),
                      ("moving", 1, "counter-move"), ("canvas", 1, "counter", "2d")]
        else:
            cases += [("beginning", 1, "counter", "webgl2", 0, 0),
                      ("exact-frame", 1, "counter", "webgl2", 0, 10.01)]
        cases += [("late", 1, "planted-late1", "webgl2", -1),
                  ("early", 1, "planted-early1", "webgl2", 1)]
    runs = [measure(args.fixtures, args.out, args.browser, *case) for case in cases]
    if args.browser == "webkit" and not args.quick:
        runs.append(measure(args.fixtures, args.out, args.browser, "seeks",
                            targets=(8, 25, 11, 45, 19, 7, 30, 20, 45, 12)))
    normal = [r for r in runs if r["case"].startswith("normal-")]
    method = "Chrome via CDP" if args.browser == "chrome" else args.browser + " page screenshots"
    report = dict(source="Generated 1280x720 frame-counter, headless " + method,
                  startSeconds=START, durationSeconds=SECONDS,
                  criterion=("All captures aligned, all callbacks processed and forced overlap queued" if args.speed else
                             "Every screen capture must decode to the expected offset, including both planted defects"),
                  passed=all(r["passed"] for r in runs), normalCaptures=sum(r["captures"] for r in normal),
                  normalAligned=sum(r["matching"] for r in normal), runs=runs)
    if args.browser == "webkit":
        report.update(criterion="Every screenshot aligned and every requested target reached and visible")
    if args.speed:
        report.pop("normalCaptures")
        report.pop("normalAligned")
        report.update(speedCaptures=sum(r["captures"] for r in runs), speedAligned=sum(r["matching"] for r in runs))
    (args.out / "timing.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    if not report["passed"]:
        raise SystemExit("Timing check failed")


if __name__ == "__main__":
    main()
