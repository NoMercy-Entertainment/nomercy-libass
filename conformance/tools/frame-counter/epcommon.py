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


def packet_pts(path):
    """Sorted video packet pts of a file or playlist, and its time base (num, den)."""
    def probe(entries):
        r = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', entries,
                            '-of', 'csv=p=0', path], capture_output=True, text=True)
        if r.returncode:
            sys.exit('ffprobe failed: ' + r.stderr[-400:])
        return r.stdout.split()

    num, den = [int(v) for v in probe('stream=time_base')[0].split('/')]
    return sorted(int(v.strip(',')) for v in probe('packet=pts') if v.strip(',')), (num, den)


def frame_pts(path):
    """Sorted pts of the frames the decoder outputs (a packet may produce none), and the time base."""
    r = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=pts', '-of', 'csv=p=0', path],
                       capture_output=True, text=True)
    if r.returncode:
        sys.exit('ffprobe failed: ' + r.stderr[-400:])
    return sorted(int(v.strip(',')) for v in r.stdout.split() if v.strip(','))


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
