#!/usr/bin/env python3
"""Replay a trusted, unpacked renderer-input bundle on an Android test APK.

The device receives the selected ASS, its fonts and a zero-based list of frame
times. Only numeric results come back. No video, server or app login needed.
"""
import argparse
import base64
import csv
import hashlib
import io
import json
import re
import secrets
import statistics
import subprocess
import tarfile
from pathlib import Path

PACKAGE = 'tv.nomercy.libass.test'
TEST = 'tv.nomercy.player.video.ass.EpisodeProfileTest'
# Opening, moving sign and quiet scene, including the reported trace positions.
SPANS = ((52000, 95200), (118400, 121270), (200000, 235000))
SCENE = ((118409, 155781),)


def times_for(path, scene=False):
    with path.open(encoding='utf-8-sig', newline='') as stream:
        pts = []
        for i, row in enumerate(csv.DictReader(stream)):
            us = round(float(row['pts']) * 1_000_000)
            if int(row['frame']) != i or (pts and us <= pts[-1]):
                raise ValueError(f'Invalid frame sequence at row {i}')
            pts.append(us)
    times = {(us - pts[0]) // 1000: i for i, us in enumerate(pts)}
    selected = {}
    for lo, hi in (SCENE if scene else SPANS):
        span = [ms for ms in times if lo <= ms < hi]
        if not span or span[-1] < hi - 100:
            raise ValueError(f'Incomplete frame list at {lo} ms')
        selected.update((ms, times[ms]) for ms in span)
    if scene and selected != {i * 1001 // 24: i for i in range(2839, 3736)}:
        raise ValueError('Expected all 897 scene timestamps on the zero-based 24000/1001 grid')
    return selected


def packed_hits(rows):
    if not rows or any(r.get('verified_pixels') != '2073600' or
                       r.get('replayed') not in ('true', 'false') for r in rows):
        raise ValueError('Missing packed pixel comparison, check the installed test APK')
    return sum(r['replayed'] == 'true' for r in rows)


def scene_counter(original, stamped, times):
    """Keep the original track and only the extra stamps active in the sampled window."""
    source = original.splitlines(keepends=True)
    lines = stamped.splitlines(keepends=True)
    first = next((i for i, pair in enumerate(zip(source, lines)) if pair[0] != pair[1]), len(source))
    end = first + len(lines) - len(source)
    if end <= first or lines[end:] != source[first:]:
        raise ValueError('Expected a single counter block added to the original ASS')

    def millis(value):
        if not re.fullmatch(rb'[0-9]:[0-5][0-9]:[0-5][0-9]\.[0-9]{2}', value):
            raise ValueError('Invalid counter timestamp')
        return (int(value[:1]) * 3600000 + int(value[2:4]) * 60000 +
                int(value[5:7]) * 1000 + int(value[8:]) * 10)

    kept = []
    lo, hi = min(times), max(times)
    for line in lines[first:end]:
        fields = line.split(b',', 9)
        if len(fields) != 10 or fields[0] not in (b'Dialogue: 1001', b'Dialogue: 1002', b'Dialogue: 1003'):
            raise ValueError('Unexpected event in the counter block')
        start, stop = map(millis, fields[1:3])
        if stop <= start:
            raise ValueError('Invalid counter interval')
        if start <= hi and stop > lo:
            kept.append(line)
    track = b''.join(source[:first] + kept + source[first:])
    if not kept or len(track) > 4 * 1024 * 1024:
        raise ValueError('Missing scene counters or track too large for the read-ahead index')
    return track


def check_transition(rows):
    queued = {int(row['time_ms']) for row in rows if row['replayed'] == 'true'}
    if not {120995, 121037}.issubset(queued):
        raise ValueError('Read-ahead did not cover both pictures at 120995 and 121037 ms')


def inputs(root, track, times, script=None):
    fonts = root / 'fonts-used'
    names = [Path(item['file']).name for item in json.loads((fonts / 'fonts.json').read_text(encoding='utf-8'))]
    if not names or any(Path(n).suffix.lower() not in ('.ttf', '.otf', '.ttc') for n in names):
        raise ValueError('Invalid font manifest')
    yield 'times.txt', '\n'.join(map(str, times)).encode()
    yield 'fonts.txt', '\n'.join(names).encode()
    yield 'track.ass', script if script is not None else (root / f'{track}-full.ass').read_bytes()
    for name in names:
        yield name, (fonts / name).read_bytes()


def replay(args, track, times, script=None):
    stamped = track in ('counter', 'scene-counter')

    def adb(*cmd, data=None):
        return subprocess.run([args.adb, '-s', args.serial, 'shell', '-T', *cmd],
                              input=data, stdout=subprocess.PIPE, check=True).stdout

    run = 'episode-' + secrets.token_hex(8)
    folder = 'files/' + run
    adb('run-as', PACKAGE, 'mkdir', '-p', folder)
    try:
        bundle = io.BytesIO()
        with tarfile.open(fileobj=bundle, mode='w') as archive:
            for name, data in inputs(args.inputs, track, times, script):
                entry = tarfile.TarInfo(name)
                entry.size = len(data)
                archive.addfile(entry, io.BytesIO(data))
        # Some Windows adb builds treat 0x1a as EOF even with shell -T.
        adb('run-as', PACKAGE, 'sh', '-c', f"'base64 -d | tar -C {folder} -xf -'",
            data=base64.b64encode(bundle.getbuffer()))
        result = adb('am', 'instrument', '-w', '-e', 'class', TEST, '-e', 'episodeRun', run,
                     '-e', 'counter', str(stamped).lower(),
                     '-e', 'surface', args.surface,
                     PACKAGE + '/androidx.test.runner.AndroidJUnitRunner').decode()
        if 'OK (1 test)' not in result:
            raise RuntimeError(result)
        raw = adb('run-as', PACKAGE, 'cat', folder + '/profile.csv')
    finally:
        adb('run-as', PACKAGE, 'rm', '-r', folder)
    rows = list(csv.DictReader(io.StringIO(raw.decode())))
    if [int(r['time_ms']) for r in rows] != list(times):
        raise ValueError('Incomplete device results')
    (args.out / f'{track}.csv').write_bytes(raw)
    if args.surface == 'compare-packed':
        print(f'Verified packed frames {len(rows)}, replayed {packed_hits(rows)}')
    if stamped:
        hits = sum(int(r['stamp']) == times[int(r['time_ms'])] for r in rows)
        print(f'Correct rasterized stamps: {hits}/{len(rows)}')
        if hits != len(rows):
            raise ValueError(f'{len(rows) - hits} incorrect or unreadable stamps, see {track}.csv')
    for lo, hi in (SCENE if args.scene else SPANS):
        span = [r for r in rows if lo <= int(r['time_ms']) < hi]
        costs = sorted((int(r['render_ns']) + int(r['blend_ns'])) / 1e6 for r in span)
        changed = sum(r['changed'] == 'true' for r in span)
        print(f'{track} {lo}..{hi} ms: {changed}/{len(span)} changed, '
              f'render + blend median {statistics.median(costs):.3f} ms, '
              f'p90 {costs[(9 * len(span) - 1) // 10]:.3f} ms', flush=True)
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('inputs', type=Path)
    parser.add_argument('out', type=Path)
    parser.add_argument('--serial', required=True)
    parser.add_argument('--adb', default='adb')
    parser.add_argument('--scene', action='store_true', help='check the 897 film frames in the Nokia scene')
    parser.add_argument('--surface', choices=['default', 'direct', 'compare', 'compare-packed'], default='default',
                        help='compare and compare-packed check every pixel against the Kotlin compositor')
    parser.add_argument('--scene-counters', action='store_true',
                        help='also verify the marked transition with read-ahead on the original scene')
    args = parser.parse_args()
    if args.scene_counters and (not args.scene or args.surface != 'compare-packed'):
        parser.error('--scene-counters requires --scene --surface compare-packed')
    times = times_for(args.inputs / 'frames.csv', args.scene)
    args.out.mkdir(parents=True, exist_ok=False)
    apk = subprocess.check_output([args.adb, '-s', args.serial, 'shell', 'pm', 'path', PACKAGE],
                                  text=True).strip().split('package:')[-1]
    if not apk.startswith('/') or not apk.endswith('/base.apk'):
        raise ValueError(f'Install the Android device test APK for {PACKAGE} first')
    apk_hash = subprocess.check_output([args.adb, '-s', args.serial, 'shell', 'sha256sum', apk],
                                       text=True).split()[0]
    files = ['frames.csv', 'counter-full.ass', 'unstamped-full.ass', 'fonts-used/fonts.json']
    metadata = {p: hashlib.sha256((args.inputs / p).read_bytes()).hexdigest() for p in files}
    scoped = None
    if args.scene_counters:
        scoped = scene_counter((args.inputs / 'unstamped-full.ass').read_bytes(),
                               (args.inputs / 'counter-full.ass').read_bytes(), times)
        metadata['scene-counter'] = hashlib.sha256(scoped).hexdigest()
    metadata['test_apk'] = apk_hash
    metadata['surface'] = args.surface
    metadata['scene'] = args.scene
    (args.out / 'sha256.json').write_text(json.dumps(metadata, indent=2) + '\n', encoding='utf-8')
    original = replay(args, 'unstamped', times)
    replay(args, 'counter', times)
    if scoped is not None:
        limited = replay(args, 'scene-counter', times, scoped)
        check_transition(original)
        check_transition(limited)


if __name__ == '__main__':
    main()
