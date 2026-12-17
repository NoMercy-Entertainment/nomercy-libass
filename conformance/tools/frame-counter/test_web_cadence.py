"""Checks for the WebKit frame-delivery report."""
from pathlib import Path
import runpy
import unittest

cadence = runpy.run_path(str(Path(__file__).with_name("check-web.py")))["cadence"]


def trace(*frames, drops=0, skipped=0, received=None):
    return cadence(dict(measurements=[
        dict(presented=i, presentationTime=t, discontinuity=d) for i, t, d in frames
    ], received=len(frames) if received is None else received, skipped=skipped, droppedByBrowser=drops))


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

    def test_incomplete_measurements(self):
        normal = ((1, 0, 0), (2, 42, 0))
        for result in (trace(), trace((1, 0, 0)), trace((1, 0, 0), (1, 42, 0)),
                       trace((1, 0, 0), (2, None, 0)), trace((1, 50, 0), (2, 42, 0)),
                       trace(*normal, received=3), trace(*normal, drops=None)):
            self.assertEqual(result["status"], "INCOMPLETE")
