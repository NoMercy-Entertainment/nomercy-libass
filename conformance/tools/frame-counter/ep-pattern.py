#!/usr/bin/env python3
"""Build a silent frame-stamped test pattern from the episode renderer inputs.

Only frames.csv, unstamped-full.ass and fonts-free/ are used. The output
still contains subtitle text. Keep it local unless cleared for distribution.
"""
import argparse
import csv
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from epcommon import H, W, NBITS, packet_pts, stamp_filter

HERE = Path(__file__).resolve().parent


def frame_count(path):
    # This fixture is CFR with packet timestamps rounded to microseconds in
    # the manifest. Refuse a different cadence instead of approximating it.
    with path.open(encoding='utf-8-sig', newline='') as stream:
        count = 0
        for row in csv.DictReader(stream):
            us = round(float(row['pts']) * 1_000_000)
            if count == 0:
                first = us
            error = (us - first) * 24000 - count * 1001 * 1_000_000
            if int(row['frame']) != count or abs(error) > 24000:
                raise ValueError(f'Expected continuous 24000/1001 fps at frame {count}')
            count += 1
    if not 1 <= count <= 1 << NBITS:
        raise ValueError(f'Cannot stamp {count} frames')
    return count


SCENE_SECONDS = 180


def video_command(count, video, scene=None, scene_start=0, tone=False):
    """The FFmpeg call: test pattern, an optional permitted scene over it, optional tone."""
    inputs = ['-f', 'lavfi', '-i', f'testsrc2=size={W}x{H}:rate=24000/1001']
    chain = '[0:v]'
    if scene:
        inputs += ['-itsoffset', str(scene_start), '-t', str(SCENE_SECONDS), '-i', str(Path(scene).resolve())]
        chain = (f'[1:v]scale={W}:{H}[scene];[0:v][scene]overlay=eof_action=pass:'
                 f"enable='between(t,{scene_start},{scene_start + SCENE_SECONDS})',")
    sound = ['-an']
    if tone:
        inputs += ['-f', 'lavfi', '-i', 'sine=frequency=440:beep_factor=4:sample_rate=48000']
        sound = ['-map', f'{2 if scene else 1}:a', '-c:a', 'aac', '-shortest']
    return ['ffmpeg', '-v', 'error', *inputs,
            '-filter_complex', chain + stamp_filter(redundant=True) + '[out]', '-map', '[out]', *sound,
            '-frames:v', str(count), '-c:v', 'libx264', '-preset', 'veryfast',
            '-crf', '25', '-bf', '0', '-pix_fmt', 'yuv420p', '-fps_mode', 'passthrough',
            '-video_track_timescale', '24000', video]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('inputs', type=Path)
    parser.add_argument('out', type=Path)
    parser.add_argument('--seconds', type=int, default=0, help='0 = whole fixture')
    parser.add_argument('--scene', type=Path, help=f'a clip you may use; at most {SCENE_SECONDS} seconds are shown')
    parser.add_argument('--scene-start', type=int, default=0, help='second of the timeline the clip starts at')
    parser.add_argument('--tone', action='store_true', help='add a simulated sound track')
    args = parser.parse_args()
    count = frame_count(args.inputs / 'frames.csv')
    if args.seconds < 0:
        parser.error('seconds must be non-negative')
    if args.seconds:
        count = min(count, (args.seconds * 24000 + 1000) // 1001)
    source = args.inputs / 'unstamped-full.ass'
    if any(line.strip().lower() in ('[fonts]', '[graphics]') for line in source.read_text(encoding='utf-8-sig').splitlines()):
        parser.error('Embedded attachments are not supported')
    free = args.inputs / 'fonts-free'
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=False)
    with tempfile.TemporaryDirectory() as work:
        subprocess.run([sys.executable, HERE / 'ep-fonts.py', source, free, work,
                        out / 'unstamped.ass', out / 'fonts'], check=True)
        shutil.copyfile(free / 'arimo_regular.ttf', Path(work) / 'font.ttf')
        video = out / 'fixture.mp4'
        command = video_command(count, video, args.scene, args.scene_start, args.tone)
        subprocess.run(command, cwd=work, check=True)
    pts, (num, den) = packet_pts(video)
    if len(pts) != count or any(p * num * 24000 != i * 1001 * den for i, p in enumerate(pts)):
        sys.exit('Encoded timestamps differ from the zero-based manifest')
    subprocess.run([sys.executable, HERE / 'ep-ass.py', out / 'unstamped.ass', video, out / 'fixture.ass',
                    '--digit-font', 'Arimo'], check=True)


if __name__ == '__main__':
    main()
