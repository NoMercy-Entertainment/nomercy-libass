#!/usr/bin/env python3
"""Re-encode the episode with the frame index burned into the top-left corner.

The index is the decoder frame number: 16 binary squares (what the reader decodes) and 5 digits.
By default timestamps stay as in the source. --zero-based shifts both streams
by the same video origin for the ASS test. Chapter times are episode-relative.

Usage: ep-encode.py --src VIDEO.m3u8 --audio AUDIO.m3u8 --chapters chapters.vtt --font arial.ttf
         --out OUT.mp4 [--seconds N] [--bitrate 2200k]
"""
import argparse
import os
import re
import shutil
import subprocess
import sys

from epcommon import *

ap = argparse.ArgumentParser()
ap.add_argument('--src', required=True)
ap.add_argument('--audio', required=True)
ap.add_argument('--chapters', required=True)
ap.add_argument('--font', required=True)
ap.add_argument('--out', required=True)
ap.add_argument('--seconds', type=float, default=0)
ap.add_argument('--bitrate', default='2200k')
ap.add_argument('--zero-based', action='store_true', help='Start the first decoded picture at zero for the ASS fixture')
a = ap.parse_args()

out = os.path.abspath(a.out)
work = os.path.dirname(out)
shutil.copy(a.font, os.path.join(work, 'font.ttf'))


def vtt_seconds(t):
    h, m, s = t.split(':')
    return int(h) * 3600 + int(m) * 60 + float(s)


meta = [';FFMETADATA1']
for m in re.finditer(r'(\d+:\d+:[\d.]+) --> (\d+:\d+:[\d.]+)\n(.+)', open(a.chapters, encoding='utf-8').read()):
    meta += ['[CHAPTER]', 'TIMEBASE=1/1000', 'START=%d' % round(vtt_seconds(m.group(1)) * 1000),
             'END=%d' % round(vtt_seconds(m.group(2)) * 1000), 'title=' + m.group(3).strip()]
with open(os.path.join(work, 'chapters.ffmeta'), 'w', encoding='utf-8', newline='\n') as f:
    f.write('\n'.join(meta) + '\n')

offset = []
timescale = '16000'
if a.zero_based:
    # A playlist may include decode-only packets. Use the first displayed
    # picture for the origin, and keep the original offset of audio to video.
    frames = frame_pts(a.src, first_only=True)
    if not frames:
        sys.exit('no decoded video frames')
    num, den = video_time_base(a.src)
    timescale = str(den)
    offset = ['-itsoffset', '%.9f' % (-frames[0] * num / den)]
filters = ('setpts=PTS-STARTPTS,' if a.zero_based else '') + stamp_filter()

cmd = ['ffmpeg', '-hide_banner', '-y', '-copyts', '-i', os.path.abspath(a.src), *offset, '-i', os.path.abspath(a.audio),
       '-i', 'chapters.ffmeta', '-vf', filters, '-map', '0:v:0', '-map', '1:a:0', '-map_chapters', '2',
       '-c:v', 'libx265', '-b:v', a.bitrate, '-preset', 'medium', '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1',
       '-x265-params', 'open-gop=0', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
       '-color_range', 'tv', '-c:a', 'copy', '-fps_mode', 'passthrough', '-enc_time_base', '1/' + timescale,
       '-video_track_timescale', timescale]
if a.zero_based:
    cmd += ['-avoid_negative_ts', 'disabled']
if a.seconds:
    cmd += ['-t', str(a.seconds)]
cmd += [out]
subprocess.run(cmd, cwd=work, check=True)
if a.zero_based:
    require_zero_start(*packet_pts(out))
