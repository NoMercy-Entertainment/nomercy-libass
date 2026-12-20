"""Sample the two clear 1080p counters in a dedicated Firefox test window.

Only numeric readings leave the process. Never capture the desktop, a
fallback window, or pixels from a protected playback test.
"""
import ctypes as c
from ctypes import wintypes as w
from pathlib import Path
import sys
import time

import numpy as np


def decode(cells):
    code = 0
    for level in cells:
        if 64 <= level <= 192:
            return -1
        code = 2 * code + int(level > 128)
    return code


def sample(gray):
    marker = gray[:, 864:1056].reshape(6, 8, 8, 24).mean(axis=(1, 3))

    def counter(left):
        squares = gray[:, left:left + 768].reshape(48, 16, 48)
        return decode(np.rint(squares.mean(axis=(0, 2))))

    # A blank white window also passes a white-only marker check.
    dark = gray[:, 1056:1088].reshape(6, 8, 4, 8).mean(axis=(1, 3))
    return int(min(marker.min(), 255 - dark.max())), counter(30), counter(1122)


def refresh_code(gray):
    cells = gray[:, 832:864].reshape(4, 12, 4, 8).mean(axis=(1, 3))
    return decode(cells.ravel())


def windows_api():
    user, gdi = c.WinDLL("user32"), c.WinDLL("gdi32")
    for dll, name, result, *args in [
        (user, "GetWindowTextW", c.c_int, w.HWND, w.LPWSTR, c.c_int),
        (user, "GetClassNameW", c.c_int, w.HWND, w.LPWSTR, c.c_int),
        (user, "GetClientRect", w.BOOL, w.HWND, c.POINTER(w.RECT)),
        (user, "GetDC", w.HDC, w.HWND),
        (user, "ReleaseDC", c.c_int, w.HWND, w.HDC),
        (gdi, "CreateCompatibleDC", w.HDC, w.HDC),
        (gdi, "CreateDIBSection", w.HBITMAP, w.HDC, c.c_void_p, w.UINT,
         c.POINTER(c.c_void_p), w.HANDLE, w.DWORD),
        (gdi, "SelectObject", w.HANDLE, w.HDC, w.HANDLE),
        (gdi, "BitBlt", w.BOOL, w.HDC, c.c_int, c.c_int, c.c_int, c.c_int, w.HDC, c.c_int, c.c_int, w.DWORD),
        (gdi, "DeleteObject", w.BOOL, w.HANDLE),
        (gdi, "DeleteDC", w.BOOL, w.HDC),
    ]:
        fn = getattr(dll, name)
        fn.restype, fn.argtypes = result, args
    user.SetProcessDPIAware()
    return user, gdi


def episode_video(top):
    # epcommon.BACKUP_CROPS at 1080p. Never infer the picture from
    # the ASS counter or the playback clock when either copy is damaged.
    def code(x):
        squares = top[:, x:x + 384].reshape(12, 16, 24)
        return decode(np.rint(squares.mean(axis=(0, 2))))

    first, second = code(30), code(450)
    return first if first >= 0 and second == (first ^ 0xffff) else -1


def gray_strip(pixels):
    gray = pixels[:, :, 1].astype(np.uint16) * 2 + pixels[:, :, 0] + pixels[:, :, 2]
    return gray // 4


def capture(token, stop, refresh=False, episode=False):
    user, gdi = windows_api()
    windows = []
    title, name = c.create_unicode_buffer(512), c.create_unicode_buffer(128)

    def matches(hwnd):
        return (user.GetClassNameW(hwnd, name, len(name)) and name.value == "MozillaWindowClass"
                and user.GetWindowTextW(hwnd, title, len(title)) and token in title.value)

    @c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    def visit(hwnd, _):
        if matches(hwnd):
            windows.append(hwnd)
        return True

    if not user.EnumWindows(visit, 0) or len(windows) != 1:
        raise RuntimeError("Expected one dedicated Firefox test window")
    hwnd = windows[0]
    rect = w.RECT()
    if not user.GetClientRect(hwnd, c.byref(rect)) or rect.right != 1920 or rect.bottom < 1080:
        raise RuntimeError("Expected a 1920x1080 viewport at 100% scaling")
    # Browser chrome is above the viewport. The two-tone reference block
    # confirms this position on every read, including the first one.
    # Read both rows in a single BitBlt so a refresh cannot split the pair.
    height = 243 if episode else 48
    y = rect.bottom - 1080 + 243 - height
    memory = gdi.CreateCompatibleDC(None)
    if not memory:
        raise RuntimeError("Cannot create counter surface")
    bitmap = previous = None
    try:
        # BITMAPINFOHEADER with a top-down 32-bit RGB strip.
        header = (c.c_int32 * 10)(40, 1920, -height, 1 | (32 << 16))
        bits = c.c_void_p()
        bitmap = gdi.CreateDIBSection(memory, header, 0, c.byref(bits), None, 0)
        if not bitmap or not bits.value:
            raise RuntimeError("Cannot create counter strip")
        previous = gdi.SelectObject(memory, bitmap)
        if not previous:
            raise RuntimeError("Cannot select counter strip")
        buf = (c.c_uint8 * (height * 1920 * 4)).from_address(bits.value)
        pixels = np.ctypeslib.as_array(buf).reshape(height, 1920, 4)
        start = time.perf_counter()
        while not stop.exists():
            before = time.perf_counter()
            if before - start > 120 or not matches(hwnd):
                raise RuntimeError("Window changed or capture timed out")
            source = user.GetDC(hwnd)
            if not source:
                raise RuntimeError("Cannot open Firefox window surface")
            try:
                if not gdi.BitBlt(memory, 0, 0, 1920, height, source, 0, y, 0x00CC0020) or not gdi.GdiFlush():
                    raise RuntimeError("Cannot copy counter strip")
            finally:
                user.ReleaseDC(hwnd, source)
            at = time.perf_counter()
            gray = gray_strip(pixels[-48:])
            marker, video, overlay = sample(gray)
            if episode:
                video = episode_video(gray_strip(pixels[:12]))
            suffix = f",{refresh_code(gray)},{(before - start) * 1000:.3f}" if refresh else ""
            print(f"{(at - start) * 1000:.3f},{marker},{video},{overlay}{suffix}", flush=True)
            time.sleep(max(0, .005 - (time.perf_counter() - before)))
    finally:
        if previous:
            gdi.SelectObject(memory, previous)
        if bitmap:
            gdi.DeleteObject(bitmap)
        gdi.DeleteDC(memory)


if __name__ == "__main__":
    capture(sys.argv[1], Path(sys.argv[2]), "--refresh" in sys.argv[3:], "--episode" in sys.argv[3:])
