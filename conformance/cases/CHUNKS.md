# Subtitle comparison sequences

The [test input](chunks.txt) lists the sequences in execution order at 320×180.
Time starts at 0 ms. Each sequence runs for 10 seconds and includes a final check
at 10,000 ms for a clear overlay. Static scripts contain one cue spanning the
full interval, so the one-second samples cover both event boundaries. Animated
scripts use every frame at each listed rate.

| File | Start (ms) | Frames per second | Content |
| --- | ---: | --- | --- |
| [static.ass](static.ass) | 0 | 1 | Roboto 14, bottom left, outline 1 |
| [static2.ass](static2.ass) | 0 | 1 | Roboto 16, bottom centre, outline 2 |
| [static3.ass](static3.ass) | 0 | 1 | Roboto 18, bottom right, no outline |
| [static4.ass](static4.ass) | 0 | 1 | Roboto 20, middle left, outline 1 |
| [static5.ass](static5.ass) | 0 | 1 | Roboto 22, centre, outline 2 |
| [static6.ass](static6.ass) | 0 | 1 | Roboto 24, middle right, no outline |
| [clip.ass](clip.ass) | 0 | 24, 30, 60 | Animated rectangular clip |
| [fade.ass](fade.ass) | 0 | 24, 30, 60 | Fade in and out |
| [karaoke.ass](karaoke.ass) | 0 | 24, 30, 60 | Syllable timing, fill and outline |
| [move.ass](move.ass) | 0 | 24, 30, 60 | Diagonal motion |
| [rotation.ass](rotation.ass) | 0 | 24, 30, 60 | Rotation around a fixed origin |
| [transform.ass](transform.ass) | 0 | 24, 30, 60 | Scale and shear |
| [handover.ass](handover.ass) | 0 | 24, 30, 60 | Adjacent cues, empty interval, overlapping motion and a 20 ms cue |

The [reference comparison](../tools/mpv-reference.py) checks for a change before
the final clear on either background in each animated sequence. The same check
requires identical samples before the clear for each static sequence.

The [additional sizes](surfaces.txt) use one-second samples for every script
above and [fallback-size.ass](fallback-size.ass). These samples check scaling
and colour. They do not measure motion at the display rate. The [mask digests](masks.sha256)
and [additional size digests](surfaces.sha256) pin the engine output. See the
[comparison instructions](../../README.md#compare-frames) for the separate
libmpv reference.
