# Fonts carried by this module

## Roboto — shipped

`../native/fonts/default.ttf`
is Roboto Regular (Debian `fonts-roboto-unhinted` package) merged with Noto Sans
Arabic, Noto Sans Hebrew and Noto Sans Thai Regular, and with the characters of
Noto Sans JP Bold that the others lack: punctuation, kana and the kanji of code
page 932. Noto Sans JP is copyright 2014-2021 Adobe, with Reserved Font Name
'Source'. Its base is version 2.004, SHA-256
`9e4e354e728cfc32e04bbc0bf686c7285a1cf47f64ce2ac27c1d813ad1dc9d63`. Roboto is licensed under
the Apache License 2.0, the same licence this library ships under. The Noto
faces are licensed under the SIL Open Font License 1.1. The merge uses the
fontTools merger, with the Noto faces scaled to 2048 units per em;
`tools/build-fallback-font.py` preserves the primary Roboto face's vertical
metrics after merging. libass uses these metrics to scale glyphs to the ASS
font size. The added scripts retain their own outlines and shaping tables.
The base is Roboto Regular 2.138 from `fonts-roboto-unhinted` (20170802),
SHA-256 `797e35f7f5d6020a5c6ea13b42ecd668bcfb3bbc4baa0e74773527e5b6cb3174`.

It is here because libass resolves a cue's font through a system provider, and a
machine whose provider answers nothing renders every cue as no glyphs at all:
the layout is done, the timing is right, the screen is empty and nothing in the
stack says so. `ass_set_fonts` takes a fallback as a path, so the face is
unpacked once at runtime and handed over as the default. A viewer on a container
image with no fonts installed gets subtitles instead of silence.

## Noto script fonts — shipped

`../native/fonts/fallback/` holds Noto Sans CJK (`sc.otf`, `tc.otf`, `kr.otf`),
Noto Sans (`devanagari.ttf`, `bengali.ttf`, `tamil.ttf`, `symbols.ttf`,
`symbols2.ttf`) and Noto Emoji (`emoji.ttf`), each cut down to its own script
and renamed to "NoMercy Fallback". All are under the SIL Open Font License 1.1;
the license texts are the `LICENSE-*` files in that folder.
`tools/build-fallback-fonts.py` pins the source files and rebuilds them.

`base.ttf` there is the built-in `default.ttf` under the same family name, so
libass can search it before or after a Chinese font by the track's language.

A font is handed to libass only after libass reports a letter it cannot draw.
On Android and desktop the files are read from the library's resources. The
Kotlin Apple klib has them linked in as data, and the Swift package copies the
folder as resources.

## DejaVu Sans and DejaVu Serif — tests only

`src/jvmTest/resources/tv/nomercy/libass/TestFaceSans.ttf` and
`TestFaceSerif.ttf` are DejaVu Sans and DejaVu Serif, unmodified, from the
Debian `fonts-dejavu-core` package, under the Bitstream Vera licence.

They are on the test classpath and in no published artifact. The render gate
needs two faces with visibly different shapes to prove a cue's font request
reaches libass rather than being answered by whatever the host happens to have
installed, and asking the machine for a second font is what made that gate pass
on a developer's laptop and fail in CI.
