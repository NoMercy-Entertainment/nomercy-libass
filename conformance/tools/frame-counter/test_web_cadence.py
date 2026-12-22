"""Checks for the WebKit frame-delivery report."""
from pathlib import Path
import runpy
import unittest

web = runpy.run_path(str(Path(__file__).with_name("check-web.py")))
cadence = web["cadence"]


class ScreenCoverageTest(unittest.TestCase):
    def coverage(self, frames):
        return web["screen_coverage"]([[index, None, str(frame)] for index, frame in enumerate(frames)], 5, 6)

    def test_duplicates_cannot_replace_missing_frames(self):
        frames = [n for n in range(119, 264) if n not in (149, 167, 185)]
        result = self.coverage([n for n in frames for _ in range(2)])
        self.assertEqual(result["expected"], 145)
        self.assertEqual(result["observed"], 142)
        self.assertEqual(result["missing"], [149, 167, 185])
        self.assertFalse(result["complete"])

    def test_paused_start_end_and_frame_order(self):
        frames = list(range(119, 264))
        self.assertTrue(self.coverage([119, *frames, 263])["complete"])
        for sample in ([], frames[1:], frames[:-1], [*frames, "-"], [*frames, 262], [118, *frames]):
            self.assertFalse(self.coverage(sample)["complete"])


class SeekCoverageTest(unittest.TestCase):
    def coverage(self, frames, targets=(11, 45)):
        return web["seek_coverage"]([[index, None, str(frame)] for index, frame in enumerate(frames)], 5, targets)

    def test_only_requested_jumps_break_the_sequence(self):
        complete = [119, 119, 120, 263, 264, 264, 265, 1078, 1079, 1080]
        self.assertTrue(self.coverage(complete)["complete"])
        for missing in (264, 1079):
            report = self.coverage([frame for frame in complete if frame != missing])
            self.assertFalse(report["complete"])
            self.assertEqual(report["gaps"][0]["previous"], missing - 1)
            self.assertEqual(report["gaps"][0]["current"], missing + 1)
        for frames in ([], complete[2:], complete[:-3], complete[:-2], [*complete, 1079], [*complete, "-"]):
            self.assertFalse(self.coverage(frames)["complete"])

    def test_repeated_and_backward_targets_are_independent_segments(self):
        frames = [119, 120, 1080, 1081, 265, 266, 1078, 1079]
        self.assertTrue(self.coverage(frames, (45, 11, 45))["complete"])
        self.assertFalse(self.coverage(frames, (11, 45, 11))["complete"])


def trace(*frames, drops=0, skipped=0, received=None):
    return cadence(dict(measurements=[
        dict(presented=i, presentationTime=t, discontinuity=d, mediaTimeMs=i * 42, clockMs=i * 42) for i, t, d in frames
    ], received=len(frames) if received is None else received, skipped=skipped, droppedByBrowser=drops))


class PaintCadenceTest(unittest.TestCase):
    def test_only_the_paused_preview_and_seek_boundary_are_excluded(self):
        packets = [dict(paintedMs=t, discontinuity=d, playing=i > 0) for i, (t, d) in enumerate(
            [(0, 0), (200, 0), (242, 0), (400, 1), (460, 1)])]
        stats = dict(packetTimes=packets, paired=len(packets))
        paint = web["paint_cadence"]
        self.assertEqual(paint(stats)["maxIntervalMs"], 60)
        self.assertEqual(paint(stats)["status"], "OBSERVED")
        packets[-1]["paintedMs"] += 1
        self.assertEqual(paint(stats)["gapsOver60ms"], 1)
        self.assertEqual(paint(stats)["status"], "FAIL")
        packets.pop()
        self.assertEqual(paint(stats)["status"], "INCOMPLETE")


class WebCadenceTest(unittest.TestCase):
    def test_completion_order_and_seek_do_not_create_gaps(self):
        result = trace((2, 60, 0), (1, 0, 0), (7, 1000, 1), (8, 1042, 1))
        self.assertEqual(result["status"], "OBSERVED")
        self.assertEqual(result["missedCallbacks"], 0)
        self.assertEqual(result["maxIntervalMs"], 60)

    def test_delay_without_missed_callback(self):
        result = trace((1, 0, 0), (2, 61, 0))
        self.assertEqual(result["status"], "FAIL")
        self.assertEqual(result["gapsOver60ms"], 1)
        self.assertEqual(result["missedCallbacks"], 0)

    def test_missing_callbacks_after_seek(self):
        result = trace((1, 0, 0), (4, 500, 1), (7, 542, 1))
        self.assertEqual(result["status"], "FAIL")
        self.assertEqual(result["missedCallbacks"], 2)
        self.assertEqual(result["gapsOver60ms"], 0)

    def test_dropped_or_skipped_work(self):
        for drops, skipped in ((1, 0), (0, 1)):
            self.assertEqual(trace((1, 0, 0), (2, 42, 0), drops=drops, skipped=skipped)["status"], "FAIL")

    def test_stale_seek_callback_fails_without_adding_33_seconds_of_playback(self):
        frames = [
            dict(presented=50, presentationTime=-31224, discontinuity=5, mediaTimeMs=11469.792, clockMs=45025),
            dict(presented=52, presentationTime=2358, discontinuity=5, mediaTimeMs=45045, clockMs=45056),
            dict(presented=53, presentationTime=2400, discontinuity=5, mediaTimeMs=45086.7, clockMs=45118),
        ]
        for count in (50, 51):
            frames[0]["presented"] = count
            result = cadence(dict(measurements=frames, received=3, droppedByBrowser=0, skipped=0))
            self.assertEqual(result["status"], "FAIL")
            self.assertEqual(result["clockOutliers"], 1)
            self.assertEqual(result["missedCallbacks"], 51 - count)
            self.assertEqual(result["maxIntervalMs"], 42)
            self.assertEqual(result["gapsOver60ms"], 0)

    def test_incomplete_measurements(self):
        normal = ((1, 0, 0), (2, 42, 0))
        for result in (trace(), trace((1, 0, 0)), trace((1, 0, 0), (1, 42, 0)),
                       trace((1, 0, 0), (2, None, 0)), trace((1, 50, 0), (2, 42, 0)),
                       trace(*normal, received=3), trace(*normal, drops=None)):
            self.assertEqual(result["status"], "INCOMPLETE")
