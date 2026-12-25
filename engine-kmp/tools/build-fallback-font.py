"""Merge the characters a subtitle fallback font lacks from other TrueType fonts, then report cmap coverage.

usage: python build-fallback-font.py BASE.ttf OUT.ttf ADD.ttf [ADD.ttf ...]
"""
import os
import sys
import tempfile

from fontTools.merge import Merger
from fontTools.subset import Options, Subsetter
from fontTools.ttLib import TTFont
from fontTools.ttLib.scaleUpem import scale_upem

RANGES = {
    'Latin': (0x20, 0x7E), 'Cyrillic': (0x400, 0x4FF), 'Hebrew': (0x5D0, 0x5EA),
    'Arabic': (0x621, 0x64A), 'Thai': (0xE01, 0xE3A), 'Devanagari': (0x905, 0x939),
    'CJK punctuation': (0x3001, 0x3011), 'Kana': (0x3041, 0x3096), 'Kanji': (0x4E00, 0x9FFF),
}
# Vertical metrics exist in the Japanese face only, and the merger needs a table in every font.
VERTICAL = ['vhea', 'vmtx', 'VORG', 'BASE', 'STAT']


def coverage(path):
    cmap = TTFont(path).getBestCmap()
    return {name: f'{sum(c in cmap for c in range(lo, hi + 1))}/{hi - lo + 1}' for name, (lo, hi) in RANGES.items()}


def preserve_text_metrics(merged, base):
    # FontTools takes the largest ascents and descents across scripts. libass
    # fits this combined height into the ASS Fontsize, shrinking even ordinary
    # Latin text. Keep the primary face's scale while retaining every outline,
    # glyph extent, shaping table and Unicode range from the merged font.
    for table, fields in (
        ('OS/2', ('usWinAscent', 'usWinDescent', 'sTypoAscender', 'sTypoDescender',
                  'sTypoLineGap', 'sxHeight', 'sCapHeight')),
        ('hhea', ('ascent', 'descent', 'lineGap')),
    ):
        for field in fields:
            setattr(merged[table], field, getattr(base[table], field))


def common(character):
    # The rare half of the kanji doubles the file, and the web player downloads it.
    if not 0x3400 <= character <= 0x9FFF:
        return True
    try:
        chr(character).encode('cp932')
    except UnicodeEncodeError:
        return False
    return True


def line_height(font):
    return (font['OS/2'].usWinAscent + font['OS/2'].usWinDescent) / font['head'].unitsPerEm


def missing_characters(path, present, primary, out):
    # Only what the fallback lacks: a second Latin alphabet would never be drawn.
    add = TTFont(path)
    # libass sizes a font by its line height, so a face with taller lines is drawn smaller.
    # Its glyphs keep that size here, where they get the lines of the primary face.
    upm = primary['head'].unitsPerEm
    scaled = round(upm * line_height(primary) / line_height(add))
    options = Options(drop_tables=[*Options().drop_tables, *VERTICAL], hinting=False, notdef_outline=True)
    subsetter = Subsetter(options)
    subsetter.populate(unicodes=sorted(filter(common, set(add.getBestCmap()) - present)))
    subsetter.subset(add)
    if add['head'].unitsPerEm != scaled:
        scale_upem(add, scaled)
    add['head'].unitsPerEm = upm
    add.save(out)


def main(base, out, adds):
    primary = TTFont(base, recalcTimestamp=False)
    present = set(primary.getBestCmap())
    with tempfile.TemporaryDirectory() as folder:
        fonts = [base]
        for index, path in enumerate(adds):
            part = os.path.join(folder, f'{index}.ttf')
            missing_characters(path, present, primary, part)
            present |= set(TTFont(part).getBestCmap())
            fonts.append(part)
        merged = Merger().merge(fonts)
    preserve_text_metrics(merged, primary)
    # The same input gives the same bytes: keep the date of the base font.
    merged.recalcTimestamp = False
    merged['head'].created = primary['head'].created
    merged['head'].modified = primary['head'].modified
    merged.save(out)
    print('before', coverage(base))
    print('after ', coverage(out), os.path.getsize(out), 'bytes')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2], sys.argv[3:])
