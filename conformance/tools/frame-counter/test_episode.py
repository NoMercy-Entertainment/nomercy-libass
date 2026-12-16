"""Run with python -m unittest discover -s conformance/tools/frame-counter."""
import runpy
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).parent
read = runpy.run_path(str(HERE / 'read-offsets.py'))
pattern = runpy.run_path(str(HERE / 'ep-pattern.py'))


def cells(index):
    return [255 if index & (1 << bit) else 0 for bit in reversed(range(16))]


class EpisodeCounterTest(unittest.TestCase):
    def test_overlapping_sign_cannot_invent_a_large_offset(self):
        for frame in (0, 2885, 34079, 65535):
            direct, inverse = cells(frame), cells(frame ^ 65535)
            for broken in ([128] * 16, cells(frame ^ 4096)):
                self.assertEqual(read['consensus'](broken, direct, inverse), frame)
                self.assertEqual(read['consensus'](direct, broken, inverse), frame)
                self.assertEqual(read['consensus'](direct, direct, broken), frame)

    def test_blank_display_is_not_a_valid_zero_or_white_frame(self):
        for frame in (0, 65535):
            direct, inverse = cells(frame), cells(frame ^ 65535)
            self.assertIsNone(read['consensus'](direct, direct, direct))
            self.assertEqual(read['consensus'](direct, direct, inverse), frame)

    def test_coverage_separates_dropped_codes_from_correct_pairs(self):
        rows = [(i, 0, v, v, 0) for i, v in enumerate([None, 42, 42, 43, None, 46, 8, 9])]
        self.assertEqual(read['coverage'](rows), (5, 1, 1, 2))
        self.assertEqual(read['coverage']([]), (0, 0, 0, 0))

    def test_no_agreement_stays_unreadable(self):
        for primary in ([128] * 16, cells(12)):
            self.assertIsNone(read['consensus'](primary, cells(11), cells(13 ^ 65535)))

    def test_only_the_encoder_start_delay_is_removed(self):
        with tempfile.TemporaryDirectory() as folder:
            manifest = Path(folder) / 'frames.csv'
            start = 'frame,pts\n0,0.083000\n1,0.124708\n'
            manifest.write_text(start + '2,0.166417\n', encoding='utf-8')
            self.assertEqual(pattern['frame_count'](manifest), 3)
            for bad in ('3,0.166417', '2,0.208125'):
                manifest.write_text(start + bad + '\n', encoding='utf-8')
                with self.assertRaises(ValueError):
                    pattern['frame_count'](manifest)
