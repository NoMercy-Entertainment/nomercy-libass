"""Run with python -m unittest discover -s conformance/tools/frame-counter."""
import runpy
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from epcommon import require_zero_start

HERE = Path(__file__).parent
read = runpy.run_path(str(HERE / 'read-offsets.py'))
pattern = runpy.run_path(str(HERE / 'ep-pattern.py'))
profile = runpy.run_path(str(HERE / 'ep-profile.py'))


def cells(index):
    return [255 if index & (1 << bit) else 0 for bit in reversed(range(16))]


class EpisodeCounterTest(unittest.TestCase):
    def test_scene_stamps_keep_the_original_bytes_and_half_open_boundaries(self):
        def event(layer, start, end):
            return f'Dialogue: {layer},0:00:00.{start:02},0:00:00.{end:02},s,,0,0,0,,x\r\n'.encode()

        before = b'[Events]\r\n' + event(1, 0, 40)
        after = b'Comment: keep\r\n'
        original = before + after
        active = event(1001, 10, 15) + event(1002, 15, 20) + event(1003, 10, 30)
        stamped = before + event(1001, 0, 10) + active + event(1003, 16, 20) + after
        select = profile['scene_counter']
        self.assertEqual(select(original, stamped, [100, 150]), before + active + after)
        for bad in (original, stamped.replace(b'keep', b'lost'), stamped.replace(b'1002', b'10'),
                    stamped.replace(b'0:00:00.15', b'0:00:00.1x'), before + event(1001, 20, 10) + after):
            with self.assertRaises(ValueError):
                select(original, bad, [100, 150])
        with self.assertRaises(ValueError):
            select(original, stamped, [400])

    def test_pattern_shows_a_permitted_scene_for_three_minutes_with_sound(self):
        build = pattern['video_command']
        plain = build(10, 'out.mp4')
        self.assertIn('-an', plain)
        self.assertEqual(plain.count('-i'), 1)
        full = build(10, 'out.mp4', scene='scene.mp4', scene_start=60, tone=True)
        self.assertEqual(full.count('-i'), 3)
        self.assertNotIn('-an', full)
        self.assertIn('2:a', full)
        self.assertIn("between(t,60,240)", full[full.index('-filter_complex') + 1])

    def test_both_reported_pictures_must_actually_come_from_the_queue(self):
        check = profile['check_transition']
        a, b = [dict(time_ms=str(ms), replayed='true') for ms in (120995, 121037)]
        check([a, b])
        for rows in ([], [a], [b], [a, dict(b, replayed='false')], [b, dict(a, time_ms='120996')]):
            with self.assertRaises(ValueError):
                check(rows)

    def test_scene_includes_both_sides_of_the_reported_gap_and_rejects_one_wrong_time(self):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / 'frames.csv'
            frames = [f'{i},{0.083 + i * 1001 / 24000:.6f}\n' for i in range(3736)]
            path.write_text('frame,pts\n' + ''.join(frames), encoding='utf-8')
            times = profile['times_for'](path, scene=True)
            self.assertEqual(len(times), 897)
            self.assertEqual((times[120995], times[121037]), (2901, 2902))
            frames[2902] = '2902,121.121000\n'
            path.write_text('frame,pts\n' + ''.join(frames), encoding='utf-8')
            with self.assertRaisesRegex(ValueError, '897'):
                profile['times_for'](path, scene=True)

    def test_packed_comparison_requires_exact_evidence_even_from_old_apks(self):
        row = dict(verified_pixels='2073600', replayed='true')
        self.assertEqual(profile['packed_hits']([row, dict(row, replayed='false')]), 1)
        for rows in ([], [{}], [row, dict(row, verified_pixels='2073599')], [dict(row, replayed='')]):
            with self.assertRaises(ValueError):
                profile['packed_hits'](rows)

    def test_video_origin_must_match_the_ass_clock(self):
        require_zero_start([0, 1001, 2002], (1, 24000))
        for pts in ([], [1992, 2993], [-1992, -991]):
            with self.assertRaises(SystemExit):
                require_zero_start(pts, (1, 24000))

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'needs FFmpeg')
    def test_offset_fixture_is_rejected_even_when_relative_times_match(self):
        def command(script, *args):
            return subprocess.run([sys.executable, HERE / script, *args], capture_output=True, text=True)

        with tempfile.TemporaryDirectory() as work:
            path = Path(work)
            source, video = path / 'source.ass', path / 'pattern.mp4'
            source.write_bytes(b'[Events]\nDialogue: 0,test\n')
            shifted, track = path / 'shifted.mp4', path / 'pattern.ass'
            subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:r=24000/1001',
                            '-frames:v', '6', '-c:v', 'mpeg4', '-video_track_timescale', '24000', video], check=True)
            subprocess.run(['ffmpeg', '-v', 'error', '-itsoffset', '0.083', '-i', video,
                            '-c', 'copy', '-use_editlist', '1', shifted], check=True)
            self.assertEqual(command('ep-ass.py', source, video, track).returncode, 0)
            self.assertEqual(command('ep-rounding.py', video, track).returncode, 0)
            self.assertEqual(command('ep-pts-compare.py', video, shifted, '--zero-based').returncode, 0)
            self.assertNotEqual(command('ep-pts-compare.py', video, shifted).returncode, 0)
            for result in (command('ep-ass.py', source, shifted, path / 'bad.ass'),
                           command('ep-rounding.py', shifted, track),
                           command('ep-pts-compare.py', shifted, shifted, '--zero-based')):
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('+0.083000 s', result.stderr)
            self.assertFalse((path / 'bad.ass').exists())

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
