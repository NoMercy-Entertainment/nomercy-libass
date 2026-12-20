"""Synthetic strips exercise the window probe without opening a desktop."""
from pathlib import Path
import runpy
import unittest

import numpy as np


sample = runpy.run_path(str(Path(__file__).with_name('window-counters.py')))['sample']


def strip(video, overlay):
    gray = np.zeros((48, 1920), dtype=np.uint8)
    gray[:, 832:1088] = 255
    for start, code in ((30, video), (1122, overlay)):
        for i in range(16):
            if code & (0x8000 >> i):
                x = start + i * 48
                gray[:, x:x + 48] = 255
    return gray


class WindowCounterTest(unittest.TestCase):
    def test_decodes_both_counters_without_correcting_a_stale_pair(self):
        self.assertEqual(sample(strip(1079, 1078)), (255, 1079, 1078))
        self.assertEqual(sample(strip(0x8001, 0x7ffe)), (255, 0x8001, 0x7ffe))

    def test_unreadable_cells_and_missing_reference(self):
        gray = strip(1079, 1079)
        gray[:24, 1122:1170] = 255
        self.assertEqual(sample(gray), (255, 1079, -1))
        gray[:8, 864:888] = 56
        self.assertEqual(sample(gray), (56, 1079, -1))
        gray[:, 1122:] = 56
        self.assertEqual(sample(gray), (56, 1079, 0))


if __name__ == '__main__':
    unittest.main()
