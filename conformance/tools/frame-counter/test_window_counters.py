"""Synthetic strips exercise the window probe without opening a desktop."""
from pathlib import Path
import runpy
import unittest

import numpy as np


probe = runpy.run_path(str(Path(__file__).with_name('window-counters.py')))
sample = probe['sample']
refresh_code = probe['refresh_code']


def strip(video, overlay):
    gray = np.zeros((48, 1920), dtype=np.uint8)
    gray[:, 832:1056] = 255
    for start, code in ((30, video), (1122, overlay)):
        for i in range(16):
            if code & (0x8000 >> i):
                x = start + i * 48
                gray[:, x:x + 48] = 255
    return gray


class WindowCounterTest(unittest.TestCase):
    def test_episode_requires_two_independent_complementary_copies(self):
        top = np.zeros((12, 1920), dtype=np.uint8)
        for i in range(16):
            left = (30 if 2868 & (0x8000 >> i) else 450) + i * 24
            top[:, left:left + 24] = 255
        self.assertEqual(probe['episode_video'](top), 2868)
        top[:, 450:474] = 0
        self.assertEqual(probe['episode_video'](top), -1)
        top[:, 450:474] = 255
        top[:, 30:54] = 128
        self.assertEqual(probe['episode_video'](top), -1)

    def test_decodes_both_counters_without_correcting_a_stale_pair(self):
        self.assertEqual(sample(strip(1079, 1078)), (255, 1079, 1078))
        self.assertEqual(sample(strip(0x8001, 0x7ffe)), (255, 0x8001, 0x7ffe))

    def test_blank_or_obscured_window_fails_the_reference_check(self):
        gray = strip(1079, 1079)
        gray[:8, 1080:1088] = 16
        self.assertEqual(sample(gray), (239, 1079, 1079))
        gray.fill(255)
        self.assertEqual(sample(gray)[0], 0)
        gray.fill(0)
        self.assertEqual(sample(gray)[0], 0)

    def test_refresh_is_independent_of_both_counters_and_reference(self):
        gray = strip(120, 119)
        gray[:, 832:864] = 0
        gray[:12, 832:840] = gray[36:, 856:864] = 255
        self.assertEqual(refresh_code(gray), 0x8001)
        gray[12:24, 840:848] = 120
        self.assertEqual(refresh_code(gray), -1)
        self.assertEqual(sample(gray), (255, 120, 119))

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
