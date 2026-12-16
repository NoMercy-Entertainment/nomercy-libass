#!/usr/bin/env bash
# Rebuild and re-prove the episode fixture. Usage: ep-recipe.sh EPISODE_FOLDER OUT_DIR [SECONDS]
# Silent test pattern: ep-recipe.sh --pattern INPUTS NEW_OUT_DIR [SECONDS]
# SECONDS = 0 means the whole episode. The folder holds video_1920x1080_SDR, audio_eng_opus, fonts, subtitles, chapters.vtt.
set -euo pipefail
S="$(cd "$(dirname "$0")" && pwd)"
if [[ "$1" == --pattern ]]; then
    # Use only the renderer inputs. OUT must be new to avoid stale assets.
    python "$S/ep-pattern.py" "$2" "$3" --seconds "${4:-0}"
    cd "$3"
    ASS=unstamped.ass
    FONTS=fonts
    DIGITS=Arimo
    READER=(--pattern)
else
    EP="$(cd "$1" && pwd)"; OUT="$2"; SECS="${3:-300}"
    mkdir -p "$OUT/src" && cd "$OUT"
    for d in video_1920x1080_SDR audio_eng_opus fonts subtitles; do [ -d "src/$d" ] || cp -r "$EP/$d" src/; done
    cp -n "$EP/chapters.vtt" src/
    V=src/video_1920x1080_SDR/video_1920x1080_SDR.m3u8
    tracks=(src/subtitles/*.eng.full.ass)
    ASS="${tracks[0]}"
    python "$S/ep-encode.py" --src "$V" --audio src/audio_eng_opus/audio_eng_opus.m3u8 --chapters src/chapters.vtt --font src/fonts/arial.ttf --out fixture.mp4 --seconds "$SECS" --zero-based
    python "$S/ep-pts-compare.py" fixture.mp4 "$V" --zero-based
    FONTS=src/fonts
    DIGITS=Arial
    READER=()
    python "$S/ep-ass.py" "$ASS" fixture.mp4 fixture.ass
fi
python "$S/ep-verify-decode.py" fixture.mp4 --count 20 --png frame.png
python "$S/ep-ass.py" "$ASS" fixture.mp4 planted-late1.ass --shift -1 --digit-font "$DIGITS"
python "$S/ep-ass.py" "$ASS" fixture.mp4 planted-early1.ass --shift 1 --digit-font "$DIGITS"
python "$S/ep-rounding.py" fixture.mp4 fixture.ass
python "$S/ep-render.py" fixture.mp4 "$ASS" "$FONTS" burnin-orig.mp4 work-orig
python "$S/ep-render.py" fixture.mp4 fixture.ass "$FONTS" burnin-new.mp4 work-new
python "$S/ep-read.py" burnin-new.mp4 pairs-new.txt --clean fixture.mp4 --orig burnin-orig.mp4 "${READER[@]}"
python "$S/ep-render.py" fixture.mp4 planted-late1.ass "$FONTS" burnin-late1.mp4 work-late1
python "$S/ep-read.py" burnin-late1.mp4 pairs-late1.txt --clean fixture.mp4 --orig burnin-orig.mp4 "${READER[@]}" --expect-offset -1
python "$S/ep-render.py" fixture.mp4 planted-early1.ass "$FONTS" burnin-early1.mp4 work-early1
python "$S/ep-read.py" burnin-early1.mp4 pairs-early1.txt --clean fixture.mp4 --orig burnin-orig.mp4 "${READER[@]}" --expect-offset 1
python "$S/ep-pixel-diff.py" fixture.mp4 "$ASS" fixture.ass "$FONTS" work-pd
