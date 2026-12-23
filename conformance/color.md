# E10 subtitle colour comparison

Run the release workflow's checks job on Ubuntu 24.04. It runs `:engine-kmp:jvmTest`
with the packaged libass and links [libmpv](../native/scripts/build-libmpv.sh) against a
[clean upstream build](../native/scripts/build-upstream.sh) from the pinned source archive.
For a local comparison, follow the [build steps](../README.md#compare-frames).
With the same dependencies and environment, use the following command for E10 alone.

```sh
LD_LIBRARY_PATH="$PWD/native/build/reference/lib" \
LIBMPV_REFERENCE="$PWD/native/build/reference/out/libmpv.so.2" \
python3 conformance/tools/mpv-reference.py color
```

With no argument this runs E10 and the full animated sequence comparison. For each
[script](cases/color) the JVM renders premultiplied ARGB at 320 × 180 and PTS zero.
Each test checks every channel of every pixel against two libmpv 0.37.0 outputs on
black, white and mid-grey. The maximum absolute error must be ≤ 1 out of 255 for both.
The test rejects a missing cue, an incorrect background and a mismatched colour space.

## Colour and blending

- [Compatibility options](https://github.com/mpv-player/mpv/blob/v0.37.0/options/options.c#L305-L344)
  and [the subtitle rule](https://github.com/mpv-player/mpv/blob/v0.37.0/sub/sd_ass.c#L896-L996)
  select basic VSFilter compatibility. For TV.601 subtitles on limited BT.709,
  [the colour transform](https://github.com/mpv-player/mpv/blob/v0.37.0/video/csputils.c#L1010)
  first quantizes to limited 8-bit YCbCr (Y 16–235 and chroma centred at 128 with
  excursion 112). Decode those codes with BT.709 weights, round and clamp each
  RGB channel. A script colour of RGB (64, 128, 192) yields (57, 126, 197).
  Transparency stays unchanged.
- [The bitmap](https://github.com/mpv-player/mpv/blob/v0.37.0/sub/osd.h#L30)
  carries byte coverage and straight colour.
  [Software OSD](https://github.com/mpv-player/mpv/blob/v0.37.0/sub/osd.c#L420-L443)
  uses [draw_ass_rgba](https://github.com/mpv-player/mpv/blob/v0.37.0/sub/draw_bmp.c#L295-L324).
  For coverage v and transparency t, opacity is v × (255 − t) / 65025.
  mpv truncates the combined source-over product. Our CPU implementation uses the full
  coverage-opacity product when premultiplying each RGB channel. It truncates the
  surviving destination term separately and adds it to the source in drawing order. The test compares those implementations without rounding either output again.
- [mpv's GPU shader](https://github.com/mpv-player/mpv/blob/v0.37.0/video/out/gpu/osd.c#L219-L225)
  modulates opacity by coverage. Its [straight source blend](https://github.com/mpv-player/mpv/blob/v0.37.0/video/out/gpu/osd.c#L31-L35)
  corresponds to premultiplying once and blending over the destination with inverse
  source alpha. These tests target 8-bit gamma-encoded SDR values.

## Straight alpha readback (check 28)

The TypeScript and Kotlin tests each generate 256 rows of RGB (64, 128, 192).
Column x supplies coverage x. Row y supplies transparency y. Both compute the expected
opaque channel directly as round(ink × opacity + background × (1 − opacity)) for
black, mid-grey and white. Both reject any difference greater than 1. Quantizing the
alpha before multiplying the ink used to produce 94 for blue at (128, 2) over black.
The unquantized reference gives 96.

- `engine-web/test/font-playback.ts` reads Canvas 2D pixels. Run
  `GPU=1 node test/conformance.ts` from engine-web for WebGL readback.
- `:engine-kmp:jvmTest` includes `StraightAlphaTest` for the shared
  premultiplied buffer and the desktop compositor. Both use a Java2D destination.
- `AndroidStraightAlphaTest` uses Android Canvas and Bitmap in the device suite.
  This requires a device or emulator. CPU readback cannot establish TV performance.

## The two software outputs

1. The render API produces RGB directly. Compare the KMP channels plus
   `floor(background × (255 − alpha) / 255)` against that output in every case.
2. [screenshot-raw](https://github.com/mpv-player/mpv/blob/v0.37.0/player/screenshot.c#L342-L420)
   composites on the source format. Four scripts use RGB. The fifth uses limited
   BT.709 YUV444P with centred samples to avoid a chroma location shift at edges.
   For this screenshot alone the test converts the actual KMP overlay to YUVA444P
   with libswscale. It adds the grey background contribution to luma, retains the
   overlay chroma and converts the result back to RGB. This models the extra
   [plane blending](https://github.com/mpv-player/mpv/blob/v0.37.0/sub/draw_bmp.c#L109-L127).
   No reference subtitle pixels enter the expected image.

E10 covers these five cases on the software paths. It does not measure display timing,
hardware decoding, HDR output or a particular device's compositor.
