"""Model the extra conversion of mpv's software screenshot on limited BT.709.

This module is used only by the E10 test. Both the KMP output and the separate
RGB render comparison stay in RGB. Only the screenshot traverses YUVA444P.
"""
import ctypes as c

import numpy as np


sws = c.CDLL("libswscale.so")
ptr = c.c_void_p
integer = c.c_int
# SWS_LANCZOS | FULL_CHR_H_INT | FULL_CHR_H_INP | ACCURATE_RND
FLAGS = 0x200 | 0x2000 | 0x4000 | 0x40000
BT709 = 1


def bind(name, result, *args):
    func = getattr(sws, name)
    func.restype = result
    func.argtypes = args
    return func


allocate = bind("sws_alloc_context", ptr)
release = bind("sws_freeContext", None, ptr)
option = bind("av_opt_set_int", integer, ptr, c.c_char_p, c.c_int64, integer)
pixel_format = bind("av_get_pix_fmt", integer, c.c_char_p)
coefficients = bind("sws_getCoefficients", ptr, integer)
configure = bind("sws_setColorspaceDetails", integer, ptr, ptr, integer, ptr, integer,
                 integer, integer, integer)
initialize = bind("sws_init_context", integer, ptr, ptr, ptr)
scale = bind("sws_scale", integer, ptr, ptr, ptr, integer, integer, ptr, ptr)


def overlay_planes(argb):
    height, width, _ = argb.shape
    # Match the centred samples in the YUV444P fixture. Each plane is full size.
    params = dict(sws_flags=FLAGS, srcw=width, srch=height, dstw=width, dsth=height,
                  src_format=pixel_format(b"bgra"), dst_format=pixel_format(b"yuva444p"),
                  src_h_chr_pos=128, src_v_chr_pos=128, dst_h_chr_pos=128, dst_v_chr_pos=128)
    ctx = allocate()
    if not ctx:
        raise MemoryError("sws_alloc_context")
    try:
        for name, value in params.items():
            if option(ctx, name.encode(), value, 0) < 0:
                raise RuntimeError(f"Could not configure {name}")
        table = coefficients(BT709)
        if configure(ctx, table, 1, table, 0, 0, 65536, 65536) < 0 or initialize(ctx, None, None) < 0:
            raise RuntimeError("Could not configure BT.709 overlay")
        bgra = np.ascontiguousarray(argb[:, :, ::-1], np.uint8)
        out = np.empty((4, height, width), np.uint8)
        planes = (ptr * 4)(*[x.ctypes.data for x in out])
        strides = (integer * 4)(width, width, width, width)
        rows = scale(ctx, (ptr * 4)(bgra.ctypes.data), (integer * 4)(width * 4),
                     0, height, planes, strides)
        if rows != height:
            raise RuntimeError(f"Expected {height} rows, got {rows}")
        return out.astype(np.int32)
    finally:
        release(ctx)


def blend_gray(argb, level):
    # Source-over on the three planes. Neutral grey contributes no chroma.
    luma, cb, cr, alpha = overlay_planes(argb)
    gray = round(level * 219 / 255)
    y = (luma - 16 + np.rint(gray * (255 - alpha) / 255)) * 255 / 219
    red = y + (cr - 128) * 255 * (1 - 0.2126) / 112
    blue = y + (cb - 128) * 255 * (1 - 0.0722) / 112
    green = (y - 0.2126 * red - 0.0722 * blue) / 0.7152
    return np.clip(np.rint(np.stack((red, green, blue), axis=2)), 0, 255)
