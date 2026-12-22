"""Run the web timing regression against the generated clip. Keep every capture, including repeated frames."""
import argparse
import json
from math import isfinite
from pathlib import Path
import subprocess
import sys

from common import FPS_NUM, FPS_DEN, LEFT_X, RIGHT_X, SQ, STRIP_W, STRIP_Y, W

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parents[2]
START, SECONDS = 5, 6
JUMPS = (8, 25, 11, 45, 19, 7, 30, 20, 45, 12)


def strip(x, band=False):
    return f"{x},{0 if band else STRIP_Y},{STRIP_W},{SQ}"


def screen_coverage(rows, start, seconds):
    """Count decoded video IDs, including the paused start and the end frame."""
    first = int(start * FPS_NUM / FPS_DEN + 1e-8)
    last = int((start + seconds) * FPS_NUM / FPS_DEN + 1e-8)
    expected = set(range(first, last + 1))
    ids = [int(row[2]) for row in rows if row[2] != "-"]
    missing = sorted(expected.difference(ids))
    backwards = sum(b < a for a, b in zip(ids, ids[1:]))
    return dict(first=first, last=last, expected=len(expected), observed=len(expected) - len(missing),
                missing=missing, backwards=backwards, unreadable=len(rows) - len(ids),
                complete=bool(ids) and ids[0] == first and not missing and not backwards and len(ids) == len(rows))


def seek_coverage(rows, start, targets):
    """Require consecutive screen IDs inside each run between the fixture's widely separated jumps."""
    starts = [int(t * FPS_NUM / FPS_DEN) for t in (start, *targets)]
    segments = []
    gaps = []
    unreadable = 0
    for row in rows:
        if row[2] == "-":
            unreadable += 1
            continue
        frame = int(row[2])
        step = len(segments)
        if not segments or (step < len(starts) and starts[step] <= frame and
                            frame * FPS_DEN / FPS_NUM < targets[step - 1] + 0.5):
            segments.append(dict(first=frame, last=frame, expectedStart=starts[step]))
            continue
        previous = segments[-1]["last"]
        if frame not in (previous, previous + 1):
            gaps.append(dict(segment=step - 1, previous=previous, current=frame))
        segments[-1]["last"] = frame
    complete = (len(segments) == len(starts) and segments[0]["first"] == starts[0] and
                not gaps and not unreadable and all(s["last"] > s["first"] for s in segments))
    return dict(segments=segments, gaps=gaps, unreadable=unreadable, complete=complete)


def paint_cadence(stats):
    """Measure submitted canvas pairs. Browser callbacks can miss a pair recovered by the presenter."""
    packets = stats["packetTimes"]
    playing = [packet for packet in packets if packet["playing"]]
    intervals = [b["paintedMs"] - a["paintedMs"] for a, b in zip(playing, playing[1:])
                 if b["discontinuity"] == a["discontinuity"]]
    gaps = sum(delta > 60 for delta in intervals)
    valid = (len(packets) == stats["paired"] and intervals and
             all(isfinite(delta) and delta >= 0 for delta in intervals))
    return dict(status="INCOMPLETE" if not valid else "FAIL" if gaps else "OBSERVED",
                pairs=len(packets), gapsOver60ms=gaps, maxIntervalMs=max(intervals, default=None))


def cadence(stats):
    """Report browser counters independently of screenshot alignment."""
    frames = stats["measurements"]
    drops = stats.get("droppedByBrowser")

    def number(value):
        return isinstance(value, (int, float)) and isfinite(value)

    if any(not isinstance(frame.get("presented"), int) or
           not isinstance(frame.get("discontinuity"), int) or
           not all(number(frame.get(key)) for key in ("presentationTime", "mediaTimeMs", "clockMs"))
           for frame in frames):
        return dict(status="INCOMPLETE", browserDrops=drops, callbacks=len(frames),
                    missedCallbacks=None, clockOutliers=None, gapsOver60ms=None, maxIntervalMs=None)
    frames = sorted(frames, key=lambda frame: frame["presented"])
    adjacent = [(a, b) for a, b in zip(frames, frames[1:]) if a["discontinuity"] == b["discontinuity"]]
    # WebKit can deliver the previous segment's notification after seeked.
    # Its presentation time may even be negative. Keep the error and raw
    # callback counts, but do not report the seek distance as a freeze.
    outliers = {f["presented"] for f in frames if abs(f["mediaTimeMs"] - f["clockMs"]) >= 250}
    intervals = [b["presentationTime"] - a["presentationTime"] for a, b in adjacent
                 if a["presented"] not in outliers and b["presented"] not in outliers]
    missed = sum(max(0, b["presented"] - a["presented"] - 1) for a, b in adjacent)
    gaps = sum(ms > 60 for ms in intervals)
    valid = (frames and len(frames) == stats["received"] and intervals and
             all(b["presented"] > a["presented"] for a, b in zip(frames, frames[1:])) and
             all(ms >= 0 for ms in intervals) and number(drops) and drops >= 0)
    status = "FAIL" if outliers or missed or gaps or stats["skipped"] or (number(drops) and drops > 0) else (
        "OBSERVED" if valid else "INCOMPLETE")
    return dict(status=status, browserDrops=drops, callbacks=len(frames), missedCallbacks=missed,
                clockOutliers=len(outliers), gapsOver60ms=gaps, maxIntervalMs=max(intervals, default=None))


def measure(fixtures, output, browser, label, rate=1, track="counter", canvas="webgl2", expected=0,
            start=START, overlap=False, targets=(), control=None, band=False, native_only=False):
    dest = output / label
    dest.mkdir()
    capture = subprocess.run([
        "node", TOOLS / "web-screencast.mjs", "--kit", ROOT / "engine-web/dist",
        "--clip", fixtures / "fixture.mp4", "--ass", fixtures / (track + ".ass"),
        "--font", ROOT / "conformance/testdata/golden-ass/fonts/dejavu_sans.ttf",
        "--browser", browser, "--out", dest, "--from", str(start), "--seconds", str(SECONDS),
        "--rate", str(rate), "--canvas", canvas, "--overlap", "once" if overlap else "none",
        *(["--seeks", ",".join(map(str, targets))] if targets else []),
        *(["--trace-only", control] if control else []),
        *(["--native-decoder-only", "true"] if native_only else []),
        *(["--sample-band", f"{STRIP_Y},{SQ}"] if band else []),
    ])
    if not (dest / "timing.json").exists():
        capture.check_returncode()
    stats = json.loads((dest / "timing.json").read_text())
    if native_only and stats["avcDecoder"]["available"]:
        raise ValueError("Unexpected supplemental decoder in native-only control")
    if band and stats.get("sampleClip") != dict(x=0, y=STRIP_Y, width=W, height=SQ):
        raise ValueError("The screenshot strip does not cover both counters")
    if control:
        capture.check_returncode()
        if (stats["control"] != control or stats["captured"] or stats["targets"] != list(targets)
                or (control == "native" and (stats["paired"] or stats["canvas"] is not None))
                or (control == "stage" and (not stats["paired"] or stats["canvas"] != canvas))):
            raise ValueError(f"Unexpected playback path for {label}")
        return dict(case=label, control=control, cadence=cadence(stats),
                    **({"paint": paint_cadence(stats)} if control == "stage" else {}))
    pairs = dest / "pairs.txt"
    subprocess.run([
        sys.executable, TOOLS / "read-offsets.py", dest / "shots/s%05d.png",
        "--crop-left", strip(LEFT_X, band), "--crop-right", strip(RIGHT_X, band),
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
    coverage = screen_coverage(rows, start, SECONDS) if browser == "webkit" and not targets else None
    jumps = seek_coverage(rows, start, targets) if browser == "webkit" and targets else None
    if band:
        passed = passed and (jumps if targets else coverage)["complete"]
    if targets:
        passed = passed and list(targets) == stats["targets"]
    if overlap:
        passed = passed and stats["queued"] > 0
    print(f"{label}  {matched}/{len(rows)} at {expected:+d}, {len(video)} distinct frames, pass={passed}", flush=True)
    return dict(case=label, startSeconds=start, rate=rate, track=track, canvas=stats["canvas"], browser=stats["browser"],
                expectedOffset=expected, captures=stats["captured"], matching=matched, distinctVideoFrames=len(video),
                renders=len(measurements), callbacks=stats["received"], queuedCallbacks=stats["queued"],
                busyCallbacks=stats["skipped"], browserDrops=stats["droppedByBrowser"],
                paired=stats["paired"], passed=passed,
                indexedPackets=sum(bool(p["timestampUs"]) for p in stats["packetTimes"]),
                **({"coverage": coverage} if coverage else {}),
                **({"seekCoverage": jumps} if jumps else {}),
                **({"cadence": cadence(stats), "paint": paint_cadence(stats)} if browser == "webkit" else {}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path, help="New directory for screenshots, counters and report")
    parser.add_argument("--fixtures", type=Path, default=ROOT / "build/counter")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--quick", action="store_true", help="Single normal playback run")
    mode.add_argument("--speed", action="store_true", help="Fast playback and forced worker overlap")
    parser.add_argument("--controls", action="store_true",
                        help="Also compare WebKit playback with and without the presenter, without screenshots")
    parser.add_argument("--browser", choices=("chrome", "firefox", "webkit"), default="chrome")
    args = parser.parse_args()
    if args.controls and (args.browser != "webkit" or args.quick):
        parser.error("--controls requires the complete WebKit run")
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
        runs.append(measure(args.fixtures, args.out, args.browser, "seeks", targets=JUMPS))
        runs.append(measure(args.fixtures, args.out, args.browser, "counter-band", band=True))
        runs.append(measure(args.fixtures, args.out, args.browser, "seek-band", targets=JUMPS, band=True))
    normal = [r for r in runs if r["case"].startswith("normal-")]
    method = "Chrome via CDP" if args.browser == "chrome" else args.browser + " page screenshots"
    report = dict(source="Generated 1280x720 frame-counter, headless " + method,
                  startSeconds=START, durationSeconds=SECONDS,
                  criterion=("All captures aligned, all callbacks processed and forced overlap queued" if args.speed else
                             "Every screen capture must decode to the expected offset, including both planted defects"),
                  passed=all(r["passed"] for r in runs), normalCaptures=sum(r["captures"] for r in normal),
                  normalAligned=sum(r["matching"] for r in normal), runs=runs)
    if args.browser == "webkit":
        report.update(criterion="Every screenshot aligned and every requested target reached and visible"
                      + ("" if args.quick else ". Counter strips must include consecutive frames during playback and between jumps"))
    if args.controls:
        # Parallel evidence only. These negative controls must never contribute
        # captures to the player verdict or replace a missing production run.
        report["nativeOnly"] = [
            measure(args.fixtures, args.out, args.browser, label, targets=targets, band=True, native_only=True)
            for label, targets in (("native-band", ()), ("native-seek-band", JUMPS))
        ]
        # Keep the original screenshot verdict. Never count an observation
        # without screenshots as a visible match or a successful seek.
        report["controls"] = []
        for number, control in enumerate(("native", "stage", "stage", "native"), 1):
            for name, targets in (("normal", ()), ("seeks", JUMPS)):
                label = f"trace-{number}-{control}-{name}"
                report["controls"].append(measure(args.fixtures, args.out, args.browser, label,
                                                   targets=targets, control=control))
        for run in runs + report["nativeOnly"] + report["controls"]:
            print(run["case"], run["cadence"], run.get("paint", ""), flush=True)
    if args.speed:
        report.pop("normalCaptures")
        report.pop("normalAligned")
        report.update(speedCaptures=sum(r["captures"] for r in runs), speedAligned=sum(r["matching"] for r in runs))
    (args.out / "timing.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    if not report["passed"]:
        raise SystemExit("Timing check failed")


if __name__ == "__main__":
    main()
