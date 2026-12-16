#!/usr/bin/env python3
"""Swap every font a public fixture may not ship for a freely licensed one.

Reads the ASS file, finds every family it names (styles and \\fn tags), and keeps a family only
when FONTS_DIR has a file for it whose name table says SIL OFL, Apache or public domain.
Every other family is replaced by a free family from the same folder, picked by a stable hash,
so the event count, tags, sizes and layers stay the same and only the glyph shapes change.
Arial and other plain sans families go to Arimo. The free files are copied to OUT_FONTS.

Usage: ep-fonts.py IN.ass FONTS_DIR EXTRA_FREE_DIR OUT.ass OUT_FONTS
  EXTRA_FREE_DIR: more free fonts (testdata/golden-ass/fonts has Arimo, DejaVu Sans, Gelasio, Cousine).
"""
import hashlib
import os
import re
import shutil
import sys

from fontTools.ttLib import TTFont

FREE_MARKS = ('open font license', 'scripts.sil.org/ofl', 'apache license', 'public domain', 'cc0')
SANS_FAMILIES = {'arial', 'gadugi', 'nyala', 'vag rounded', 'rotis sansserif std', 'full dece sans'}


def font_info(path):
    f = TTFont(path, fontNumber=0, lazy=True)
    n = f['name']
    family = (n.getDebugName(1) or '').strip()
    text = ' '.join(filter(None, (n.getDebugName(0), n.getDebugName(13), n.getDebugName(14)))).lower()
    return family, any(m in text for m in FREE_MARKS)


def scan(folder):
    out = {}
    for fn in sorted(os.listdir(folder)):
        if fn.lower().endswith(('.ttf', '.otf', '.ttc')):
            family, free = font_info(os.path.join(folder, fn))
            out.setdefault(family.lower(), []).append((family, free, os.path.join(folder, fn)))
    return out


src_ass, fonts_dir, extra_dir, out_ass, out_fonts = sys.argv[1:6]
text = open(src_ass, encoding='utf-8').read()
have = scan(fonts_dir)
for k, v in scan(extra_dir).items():
    have.setdefault(k, []).extend(v)

free = {k: v for k, v in have.items() if all(item[1] for item in v)}
pool = sorted(v[0][0] for k, v in free.items() if k not in ('arimo', 'cousine'))
named = set(re.findall(r'^Style: [^,]*,([^,]+),', text, re.M)) | set(re.findall(r'\\fn([^\\}]+)', text))
swap = {}
for fam in sorted(named, key=str.lower):
    key = fam.strip().lstrip('@').lower()
    if key in free:
        continue
    if key in SANS_FAMILIES:
        swap[fam] = 'Arimo'
    else:
        swap[fam] = pool[int(hashlib.sha1(key.encode()).hexdigest(), 16) % len(pool)]


def style_line(m):
    fam = m.group(2)
    return m.group(1) + swap.get(fam, fam) + ','


text = re.sub(r'^(Style: [^,]*,)([^,]+),', style_line, text, flags=re.M)
text = re.sub(r'\\fn([^\\}]+)', lambda m: '\\fn' + swap.get(m.group(1), m.group(1)), text)
with open(out_ass, 'w', encoding='utf-8', newline='\n') as f:
    f.write(text)

os.makedirs(out_fonts, exist_ok=True)
used = {swap.get(f, f).strip().lstrip('@').lower() for f in named}
for key in sorted(used):
    for family, ok, path in free.get(key, []):
        shutil.copy(path, os.path.join(out_fonts, os.path.basename(path)))
missing = sorted(k for k in used if k not in free)
for fam, new in sorted(swap.items(), key=lambda kv: kv[0].lower()):
    print('swap %s -> %s' % (fam, new))
print('families named %d, kept free %d, swapped %d, files copied %d, missing %s'
      % (len(named), len(named) - len(swap), len(swap), len(os.listdir(out_fonts)), missing or 'none'))
sys.exit(1 if missing else 0)
