#!/usr/bin/env python3
# -----------------------------------------------------------------------------
#  Copyright (c) NoMercy Entertainment
#
#  Licensed under the Apache License, Version 2.0. See LICENSE for details.
#
#  SPDX-License-Identifier: Apache-2.0
# -----------------------------------------------------------------------------
"""Builds the shipped script fonts from pinned Noto files. Needs fontTools.

Each font keeps only its own script, minus what default.ttf already draws, and takes the
one family name the players hand libass as its default, so libass searches all of them.
"""

import hashlib
import sys
import urllib.parse
import urllib.request
from pathlib import Path

from fontTools.subset import Options, Subsetter
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

ROOT = Path(__file__).resolve().parent.parent
OUTPUT = ROOT / "native/fonts/fallback"
FAMILY = "NoMercy Fallback"
CJK = "https://raw.githubusercontent.com/notofonts/noto-cjk/523d033d6cb47f4a80c58a35753646f5c3608a78"
NOTO = "https://raw.githubusercontent.com/notofonts/notofonts.github.io/08a5a5754f1c3f50860e46818dcc46c8f0878099"
GOOGLE = "https://raw.githubusercontent.com/google/fonts/d50d12f162efc7bde4ce60f64b03949c56c9f317"

HAN = [
    (0x2E80, 0x303F), (0x3100, 0x312F), (0x31A0, 0x31EF), (0x3200, 0x4DBF), (0x4E00, 0x9FFF),
    (0xF900, 0xFAFF), (0xFE10, 0xFE1F), (0xFE30, 0xFE4F), (0xFF00, 0xFF60), (0xFFE0, 0xFFEF),
    (0x20000, 0x3FFFF),
]
HANGUL = [(0x1100, 0x11FF), (0x3130, 0x318F), (0xA960, 0xA97F), (0xAC00, 0xD7FF), (0xFFA0, 0xFFDC)]
SYMBOLS = [(0x2000, 0x2BFF), (0x4DC0, 0x4DFF), (0x1D000, 0x1D7FF), (0x1F000, 0x1F2FF)]
EMOJI = [(0x2000, 0x2BFF), (0x1F000, 0x1FAFF), (0xE0000, 0xE007F)]
DANDA = [(0x0964, 0x0965)]

# Name, source, SHA-256, script ranges. The order is the order libass searches in.
# Han keeps every character, also those default.ttf draws: it has the Japanese forms.
FONTS = [
    ("sc", f"{CJK}/Sans/SubsetOTF/SC/NotoSansSC-Regular.otf",
     "faa6c9df652116dde789d351359f3d7e5d2285a2b2a1f04a2d7244df706d5ea9", HAN),
    ("tc", f"{CJK}/Sans/SubsetOTF/TC/NotoSansTC-Regular.otf",
     "5bab0cb3c1cf89dde07c4a95a4054b195afbcfe784d69d75c340780712237537", HAN),
    ("kr", f"{CJK}/Sans/SubsetOTF/KR/NotoSansKR-Regular.otf",
     "69975a0ac8472717870aefeab0a4d52739308d90856b9955313b2ad5e0148d68", HANGUL),
    ("devanagari", f"{NOTO}/fonts/NotoSansDevanagari/unhinted/ttf/NotoSansDevanagari-Regular.ttf",
     "9c7d935139ea6a1e6ad9dbac4f6d27ece1e04bca8123c8888d00a0f9df4724cd",
     [(0x0900, 0x097F), (0x1CD0, 0x1CFF), (0xA8E0, 0xA8FF)]),
    ("bengali", f"{NOTO}/fonts/NotoSansBengali/unhinted/ttf/NotoSansBengali-Regular.ttf",
     "5dceda02816fece18ea6796f474f5d3170f1d862f21b1e809cdc94b1caa4b6ec", [(0x0980, 0x09FF), *DANDA]),
    ("tamil", f"{NOTO}/fonts/NotoSansTamil/unhinted/ttf/NotoSansTamil-Regular.ttf",
     "6634d9cc97a726e670df41281dd32b167a6b9b71f2036e19671ff08fdde0c292",
     [(0x0B80, 0x0BFF), (0x11FC0, 0x11FFF), *DANDA]),
    ("symbols", f"{NOTO}/fonts/NotoSansSymbols/unhinted/ttf/NotoSansSymbols-Regular.ttf",
     "6eea9cb4cd39269ea9f95ba5c2735f80ae74049dfc9e1a7c932a5cfc8f0c3030", SYMBOLS),
    ("symbols2", f"{NOTO}/fonts/NotoSansSymbols2/unhinted/ttf/NotoSansSymbols2-Regular.ttf",
     "c4a0a80f0041ce4be81e2478faad22776d23edb98ae3f0d19bd37044820ecf9d", SYMBOLS),
    ("emoji", f"{GOOGLE}/ofl/notoemoji/NotoEmoji[wght].ttf",
     "de6c18832938afc99caf132b39d6a30a19bac7f2e812e28db2535b4608d27551", EMOJI),
]


def download(address: str, digest: str, folder: Path) -> Path:
    path = folder / Path(address).name
    if not path.exists():
        urllib.request.urlretrieve(urllib.parse.quote(address, safe=":/"), path)
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Digest mismatch for {path.name}")
    return path


def rename(font: TTFont, name: str) -> None:
    names = font["name"]
    values = {1: FAMILY, 2: "Regular", 3: f"{FAMILY} {name}", 4: f"{FAMILY} {name}",
              6: f"NoMercyFallback-{name}"}
    names.names = [record for record in names.names if record.nameID in (0, 7, 13, 14)]
    for name_id, value in values.items():
        names.setName(value, name_id, 3, 1, 0x409)
    if "CFF " in font:
        font["CFF "].cff.fontNames = [f"NoMercyFallback-{name}"]


def size_like(font: TTFont, built_in: TTFont) -> None:
    """libass sizes a letter by its font's Windows ascent and descent. A script font with a
    taller pair than the built-in face draws visibly smaller at the same subtitle size."""
    scale = font["head"].unitsPerEm / built_in["head"].unitsPerEm
    ascent = round(built_in["OS/2"].usWinAscent * scale)
    descent = round(built_in["OS/2"].usWinDescent * scale)
    font["OS/2"].usWinAscent, font["OS/2"].usWinDescent = ascent, descent
    font["hhea"].ascent, font["hhea"].descent, font["hhea"].lineGap = ascent, -descent, 0


def build(name: str, source: Path, script: list, built_in: TTFont) -> tuple:
    font = TTFont(source, recalcTimestamp=False)
    if "fvar" in font:
        font = instantiateVariableFont(font, {"wght": 400})
    keep = {point for point in font.getBestCmap()
            if any(first <= point <= last for first, last in script)}
    if script is not HAN:
        keep -= set(built_in.getBestCmap())
    options = Options(layout_features="*", notdef_outline=True, recalc_timestamp=False)
    subsetter = Subsetter(options)
    subsetter.populate(unicodes=keep)
    subsetter.subset(font)
    rename(font, name)
    size_like(font, built_in)
    extension = "otf" if "CFF " in font else "ttf"
    path = OUTPUT / f"{name}.{extension}"
    font.save(path)
    return path, len(keep)


def build_base() -> Path:
    """The built-in face again, under the shipped family name. libass searches a family in the
    order its fonts went in, so the players add this one ahead of the script fonts."""
    font = TTFont(ROOT / "native/fonts/default.ttf", recalcTimestamp=False)
    rename(font, "base")
    path = OUTPUT / "base.ttf"
    font.save(path)
    return path


def main() -> None:
    cache = Path(sys.argv[1])
    cache.mkdir(parents=True, exist_ok=True)
    OUTPUT.mkdir(parents=True, exist_ok=True)
    built_in = TTFont(ROOT / "native/fonts/default.ttf")
    print(build_base().name)
    for name, address, digest, script in FONTS:
        path, characters = build(name, download(address, digest, cache), script, built_in)
        print(path.name, characters, path.stat().st_size)


if __name__ == "__main__":
    main()
