"""Compare mpv 0.37 screenshot-raw subtitles with the KMP compositor at PTS zero."""
import ctypes as c
from contextlib import closing

import numpy as np

from mpv_yuv import blend_gray


class ByteArray(c.Structure):
    _fields_ = [("data", c.c_void_p), ("size", c.c_size_t)]


class NodeList(c.Structure):
    pass


class Value(c.Union):
    _fields_ = [("string", c.c_char_p), ("integer", c.c_int64),
                ("items", c.POINTER(NodeList)), ("bytes", c.POINTER(ByteArray))]


class Node(c.Structure):
    _fields_ = [("value", Value), ("format", c.c_int)]


NodeList._fields_ = [("count", c.c_int), ("values", c.POINTER(Node)), ("keys", c.POINTER(c.c_char_p))]


def fields(result):
    # mpv_node_list is unordered. Check the format before accessing a union member.
    if result.format != 8:
        raise ValueError("screenshot-raw did not return MPV_FORMAT_NODE_MAP")
    items = result.value.items.contents
    values = {items.keys[i]: items.values[i] for i in range(items.count)}
    for key, kind in [(b"w", 4), (b"h", 4), (b"stride", 4), (b"format", 1), (b"data", 9)]:
        if values[key].format != kind:
            raise ValueError(f"Unexpected mpv node type for {key}")
    return {key: value.value for key, value in values.items()}


def rgb(result, width, height):
    values = fields(result)
    if (values[b"w"].integer, values[b"h"].integer, values[b"format"].string) != (width, height, b"bgr0"):
        raise ValueError("Unexpected capture size or format")
    stride = values[b"stride"].integer
    data = values[b"data"].bytes.contents
    if stride < width * 4 or data.size != stride * height or not data.data:
        raise ValueError("Invalid BGR0 image")
    rows = np.frombuffer(c.string_at(data.data, data.size), np.uint8).reshape(height, stride)
    return rows[:, :width * 4].reshape(height, width, 4)[:, :, 2::-1].astype(np.int32)


class Capture:
    def __init__(self, bind, check, width, height):
        self.command = bind("command_ret", c.c_int, c.c_void_p, c.POINTER(c.c_char_p), c.POINTER(Node))
        self.release = bind("free_node_contents", None, c.POINTER(Node))
        self.prop = bind("get_property_string", c.c_void_p, c.c_void_p, c.c_char_p)
        self.free = bind("free", None, c.c_void_p)
        self.check = check
        self.width = width
        self.height = height

    def verify_matrix(self, player, matrix):
        for key, required in [(b"colormatrix", matrix), (b"colorlevels", b"limited")]:
            value = self.prop(player, b"video-params/" + key)
            if not value:
                raise ValueError(f"Missing {key}")
            try:
                if c.string_at(value) != required:
                    raise ValueError(f"Unexpected {key}: {c.string_at(value)}")
            finally:
                self.free(value)

    def read(self, player, mode):
        result = Node()
        args = (c.c_char_p * 3)(b"screenshot-raw", mode, None)
        self.check(self.command(player, args, c.byref(result)), mode)
        try:
            return rgb(result, self.width, self.height)
        finally:
            self.release(c.byref(result))


def compare(ref, capture, overlay, background, yuv):
    plain = capture.read(ref.player, b"video")
    composite = capture.read(ref.player, b"subtitles")
    if np.max(np.abs(plain - background)) > 1:
        raise ValueError(f"Unexpected background for {background}: {plain[0, 0]}")
    if np.array_equal(plain, composite):
        raise ValueError("No visible subtitles in screenshot-raw")
    # KMP writes premultiplied A,R,G,B. mpv floors the surviving background term.
    expected = overlay[:, :, 1:] + background * (255 - overlay[:, :, :1]) // 255
    rendered = np.frombuffer(ref.initial, np.uint8).reshape(overlay.shape)[:, :, :3]
    direct = np.max(np.abs(rendered - expected), axis=(0, 1))
    if yuv:
        capture.verify_matrix(ref.player, b"bt.709")
        expected = blend_gray(overlay, background)
    return np.max(np.abs(composite - expected), axis=(0, 1)), direct


def check_colors(root, reference, bind, check, width, height):
    capture = Capture(bind, check, width, height)
    failed = 0
    for name in ("white", "half", "border", "blur", "tv601"):
        path = root / f"conformance/cases/color/{name}.ass"
        raw = root / f"engine-kmp/build/conformance/color/{name}.argb"
        overlay = np.fromfile(raw, np.uint8).reshape(height, width, 4).astype(np.int32)
        filters = (",format=yuv444p,setparams=colorspace=bt709:range=tv"
                   if name == "tv601" else ",format=rgb0")
        for color, level in [("black", 0), ("white", 255), ("0x808080", 128)]:
            with closing(reference(path, color, 24, filters)) as ref:
                delta, direct = compare(ref, capture, overlay, level, name == "tv601")
            print(f"E10 {name} {level}: max RGB delta {delta.tolist()}, render {direct.tolist()}", flush=True)
            failed += int(max(delta.max(), direct.max()) > 1)
    print(f"E10 screenshot-raw: 15 comparisons, {failed} failed", flush=True)
    return failed
