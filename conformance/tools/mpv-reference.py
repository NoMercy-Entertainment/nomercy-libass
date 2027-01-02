"""Headless libmpv reference via its software render API, on two opaque backgrounds."""
import ctypes as c
import zlib
from contextlib import ExitStack
import numpy as np
from pathlib import Path
import os
import sys
import time

from mpv_screenshot import Capture, check_colors
from results import comparison_cases

ROOT = Path(__file__).resolve().parents[2]
WIDTH, HEIGHT = 320, 180
mpv = c.CDLL(os.environ.get("LIBMPV_REFERENCE", "libmpv.so.2"))
ptr = c.c_void_p
string = c.c_char_p


class Param(c.Structure):
    _fields_ = [("kind", c.c_int), ("data", ptr)]


def bind(name, result, *args):
    func = getattr(mpv, "mpv_" + name)
    func.argtypes = args
    func.restype = result
    return func


create = bind("create", ptr)
init = bind("initialize", c.c_int, ptr)
destroy = bind("terminate_destroy", None, ptr)
option = bind("set_option_string", c.c_int, ptr, string, string)
command = bind("command", c.c_int, ptr, c.POINTER(string))
prop = bind("get_property", c.c_int, ptr, string, c.c_int, ptr)
error_text = bind("error_string", string, c.c_int)
setup = bind("render_context_create", c.c_int, ptr, ptr, ptr)
render = bind("render_context_render", c.c_int, ptr, ptr)
release = bind("render_context_free", None, ptr)
update = bind("render_context_update", c.c_uint64, ptr)


get_info = bind("render_context_get_info", c.c_int, ptr, Param)

def check(status, operation):
    if status < 0:
        raise RuntimeError(operation, error_text(status).decode())


def run(handle, *args):
    data = (string * (len(args) + 1))(*(arg.encode() for arg in args), None)
    check(command(handle, data), args)


class Reference:
    def __init__(self, path, background, fps, filters='', size=(WIDTH, HEIGHT)):
        width, height = size
        self.player = create()
        self.ctx = ptr()
        self.buffer = c.create_string_buffer(width * height * 4)
        self.params = (Param * 6)(
            Param(12, c.cast(c.pointer(c.c_int(0)), ptr)),
            Param(17, c.cast((c.c_int * 2)(width, height), ptr)),
            Param(18, c.cast(string(b"rgb0"), ptr)),
            Param(19, c.cast(c.pointer(c.c_size_t(width * 4)), ptr)),
            Param(20, c.cast(self.buffer, ptr)),
            Param(0, None),
        )
        opts = {
            "untimed": "yes", "vo": "libmpv", "audio": "no", "pause": "yes", "keep-open": "yes",
            "osd-level": "0", "sub-ass-override": "no", "sub-ass-hinting": "none",
            "sub-ass-vsfilter-color-compat": "basic", "screenshot-sw": "yes",
            "sub-ass-shaper": "complex", "sub-ass-vsfilter-aspect-compat": "yes",
            "sub-auto": "no", "sub-font": "Roboto", "sub-fonts-dir": str(ROOT / "native/fonts"),
            "sub-files": str(path), "config": "no", "idle": "yes",
        }
        if "format=yuv444p" in filters:
            # E10 models this conversion with libswscale. Some distro builds
            # otherwise select zimg, which is absent from the pinned build.
            opts["sws-allow-zimg"] = "no"
            opts["vf"] = "format=chroma-location=mpeg1/jpeg"
        try:
            for key, value in opts.items():
                check(option(self.player, key.encode(), value.encode()), key)
            check(init(self.player), "initialize")
            params = (Param * 2)(Param(1, c.cast(string(b"sw"), ptr)), Param(0, None))
            check(setup(c.byref(self.ctx), self.player, params), "software context")
            run(self.player, "loadfile", f"av://lavfi:color=c={background}:s={width}x{height}:r={fps}:d=11{filters}")
            self.initial = self.frame(0, initial=True)
        except BaseException:
            self.close()
            raise

    def frame(self, at, initial=False):
        if not initial:
            run(self.player, "frame-step")
        end = time.monotonic() + 5
        position = c.c_double(-1)
        while time.monotonic() < end:
            if update(self.ctx) & 1:
                info = (c.c_uint64 * 2)()
                check(get_info(self.ctx, Param(11, c.cast(info, ptr))), "next")
                check(render(self.ctx, self.params), "frame")
                if not info[0] & 1 or info[0] & 6:
                    continue
                if prop(self.player, b"time-pos", 5, c.byref(position)) == 0 and abs(position.value - at) < .001:
                    return self.buffer.raw
            time.sleep(.001)
        raise TimeoutError(f"wanted {at}, last PTS {position.value}")

    def close(self):
        if self.ctx:
            release(self.ctx)
        destroy(self.player)


def pixels(data, width, height):
    return np.frombuffer(data, np.uint8).reshape((height, width, 4)).astype(np.int16)


def compare(name, rate, matrix):
    width, height = map(int, rate.split("x")) if "x" in rate else (WIDTH, HEIGHT)
    fps = 1 if "x" in rate else int(rate)
    path = ROOT / f"conformance/cases/{name}.ass"
    actual = ROOT / f"engine-kmp/build/conformance/{name}-{rate}.argb.z"
    frames = zlib.decompress(actual.read_bytes())
    frame_bytes = width * height * 4
    count = fps * 10 + 1
    if len(frames) != frame_bytes * count:
        raise ValueError(f"{name}: wrong frame count")
    failed = maximum = 0
    moving = False
    # libmpv's own frames, so the browser can be compared with them directly.
    packer, packed = zlib.compressobj(), []
    with ExitStack() as stack:
        capture = Capture(bind, check, width, height)
        refs = []
        for colour in ["black", "white"]:
            ref = Reference(path, colour, fps, size=(width, height))
            stack.callback(ref.close)
            capture.verify_matrix(ref.player, matrix.replace("bt", "bt.").encode())
            refs.append(ref)
        for index in range(count):
            at = index / fps
            black, white = [pixels(r.frame(at) if index else r.initial, width, height)[:, :, :3] for r in refs]
            alpha = 255 - np.median(white - black, axis=2)
            # Ignore the unused RGB0 padding and the final clear at ten seconds.
            if "x" not in rate and index < count - 1 and not moving:
                if index == 0:
                    first_rgb, first_alpha = black, alpha
                else:
                    moving = not (np.array_equal(first_rgb, black) and np.array_equal(first_alpha, alpha))
            packed.append(packer.compress(np.dstack((alpha, black)).astype(np.uint8).tobytes()))
            start = index * frame_bytes
            engine = pixels(frames[start:start + frame_bytes], width, height)
            diff_rgb = np.abs(black - engine[:, :, 1:]).max()
            diff_a = np.abs(alpha - engine[:, :, 0]).max()
            peak = int(max(diff_rgb, diff_a))
            if peak > 1:
                if not failed:
                    print(f"first diff at {at}s: RGB {diff_rgb}, alpha {diff_a}", flush=True)
                failed += 1
            maximum = max(maximum, peak)
    reference = ROOT / f"engine-kmp/build/conformance-mpv/{name}-{rate}.argb.z"
    reference.parent.mkdir(parents=True, exist_ok=True)
    reference.write_bytes(b"".join(packed) + packer.flush())
    if "x" not in rate and moving != (fps > 1):
        raise ValueError(f"{name} {rate}: unexpected motion in reference (moving={moving})")
    print(f"{name} {rate}: {count} frames, {failed} failed, maximum delta {maximum}", flush=True)
    return failed


if __name__ == "__main__":
    upstream = ROOT / "native/build/upstream/libass.so.9"
    expected = Path(os.environ.get("LIBASS_REFERENCE", upstream)).resolve(strict=True)
    mapped = {Path(line.split(maxsplit=5)[5]) for line in Path("/proc/self/maps").read_text().splitlines()
              if "/" in line}
    libraries = {path for path in mapped if path.name.startswith(("libass.so", "libnomercy_ass.so"))}
    if expected not in mapped or libraries - {expected}:
        raise RuntimeError(f"Expected libass at {expected}, found {libraries}")
    print(f"libmpv reference uses {expected}", flush=True)
    chunks = comparison_cases(ROOT)
    selected = set(sys.argv[1:])
    unknown = selected - {"color"} - {chunk.split()[0] for chunk in chunks}
    if unknown:
        sys.exit(f"Unknown comparison cases: {sorted(unknown)}")
    failures = 0
    if not selected or "color" in selected:
        failures += check_colors(ROOT, Reference, bind, check, WIDTH, HEIGHT)
    for chunk, matrix in chunks.items():
        name, rate = chunk.split()
        if not selected or name in selected:
            failures += compare(name, rate, matrix)
    sys.exit(1 if failures else 0)
