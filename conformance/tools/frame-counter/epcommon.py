import subprocess
import sys

# Geometry of the episode fixture: K13's 1280x720 layout scaled by 1.5 to 1920x1080.
SCALE = 1.5
W, H = 1920, 1080
SQ, NBITS = 48, 16
STRIP_W = SQ * NBITS
MARGIN, STRIP_Y = 30, 195
LEFT_X = MARGIN
RIGHT_X = W - MARGIN - STRIP_W
DIGIT_Y, FONT_SIZE = 18, 144
CROP_LEFT = '20,130,512,32'
CROP_RIGHT = '748,130,512,32'
OVERLAY_LAYER = 1000


def probe(path, entries, *options):
    r = subprocess.run(['ffprobe', '-v', 'error', *options, '-select_streams', 'v:0', '-show_entries', entries,
                        '-of', 'csv=p=0', path], capture_output=True, text=True)
    if r.returncode:
        sys.exit('ffprobe failed: ' + r.stderr[-400:])
    return r.stdout.split()


def video_time_base(path):
    num, den = probe(path, 'stream=time_base')[0].split('/')
    return int(num), int(den)


def packet_pts(path):
    """Sorted video packet pts of a file or playlist, and its time base (num, den)."""
    pts = probe(path, 'packet=pts')
    return sorted(int(v.strip(',')) for v in pts if v.strip(',')), video_time_base(path)


def frame_pts(path, *, first_only=False):
    """Sorted PTS of decoded pictures. Some packets produce no output."""
    interval = ['-read_intervals', '%+2'] if first_only else []
    pts = probe(path, 'frame=pts', *interval)
    return sorted(int(v.strip(',')) for v in pts if v.strip(','))


def require_zero_start(pts, tb):
    """The stamped ASS clock begins at frame zero. Check the actual served media."""
    if not pts:
        sys.exit('no video frames')
    if pts[0] != 0:
        start = pts[0] * tb[0] / tb[1]
        sys.exit(f'first video PTS {start:+.6f} s, expected zero. Use the zero-based fixture and check the served stream.')


def start_cs(pts, tb):
    """Floor of (exact pts minus 1 ms) in centiseconds: ffmpeg reads 30.03 s as 30029 ms."""
    num, den = tb
    return max(0, (pts * num * 1000000 - 1000 * den) // (den * 10000))


# The sign crosses the large video stamp near 119 s.
# Each copy uses 24x12 cells at 1080p and 8x4 cells at 360p.
# Geometry here is in 720p units, as used by the capture reader.
BACKUP_CROPS = ('20,0,256,8', '300,0,256,8')


def stamp_filter(redundant=False):
    parts = ['drawbox=x=%d:y=%d:w=%d:h=%d:color=black:t=fill' % (LEFT_X, STRIP_Y, STRIP_W, SQ)]
    for k in range(NBITS):
        parts.append("drawbox=x=%d:y=%d:w=%d:h=%d:color=white:t=fill:enable='bitand(n,%d)'"
                     % (LEFT_X + k * SQ, STRIP_Y, SQ, SQ, 1 << (NBITS - 1 - k)))
    parts.append("drawtext=fontfile=font.ttf:text='%%{eif\\:n\\:d\\:5}':x=%d:y=%d:fontsize=%d:fontcolor=white:box=1:boxcolor=black:boxborderw=6"
                 % (LEFT_X, DIGIT_Y, FONT_SIZE))
    if redundant:
        for i, crop in enumerate(BACKUP_CROPS):
            x, y, width, height = (int(int(v) * SCALE) for v in crop.split(','))
            size = width // NBITS
            off, on = ('black', 'white') if i == 0 else ('white', 'black')
            parts.append(f'drawbox=x={x}:y={y}:w={width}:h={height}:color={off}:t=fill')
            for k in range(NBITS):
                parts.append(f"drawbox=x={x + k * size}:y={y}:w={size}:h={height}:color={on}:t=fill:"
                             f"enable='bitand(n,{1 << (NBITS - 1 - k)})'")
    return ','.join(parts)
