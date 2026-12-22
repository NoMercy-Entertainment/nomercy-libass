// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
package tv.nomercy.player.video.ass

import com.sun.jna.Native
import org.junit.Test
import tv.nomercy.player.video.subtitles.AssFrameCompositor
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

private const val WIDTH = 1920
private const val HEIGHT = 1080

// An unavailable family forces fallback. Compare a style with an inline
// size override and keep partial uploads on the previous texture.
private val sampleTrack = """
    [Script Info]
    ScriptType: v4.00+
    PlayResX: 1920
    PlayResY: 1080
    [V4+ Styles]
    Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
    Style: Large,MissingTestFace,80,&H00FFFFFF,&H000020F0,&H00101010,&H40000000,0,0,0,0,100,100,0,0,1,1,0,5,0,0,0,1
    Style: Small,MissingTestFace,40,&H00FFFFFF,&H000020F0,&H00101010,&H40000000,0,0,0,0,100,100,0,0,1,1,0,5,0,0,0,1
    [Events]
    Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
    Dialogue: 0,0:00:00.00,0:00:00.25,Large,,0,0,0,,{\move(300,120,1600,320)\blur2\kf25}Moving
    Dialogue: 0,0:00:00.25,0:00:00.42,Large,,0,0,0,,{\pos(960,840)}Sample
    Dialogue: 0,0:00:00.54,0:00:00.75,Small,,0,0,0,,{\pos(960,840)}Sample
    Dialogue: 0,0:00:00.75,0:00:00.90,Large,,0,0,0,,{\pos(960,840)\fs40}Sample
""".trimIndent() + "\n"

class RasterPressurePixelsTest {
    @Test
    fun exactMasksSurviveSeekAndTrackReplacementWithThreeTextures() {
        assertTrue(DirectAssSurface.available)
        val lib = Native.load("ass", LibAss::class.java)
        // Simulate expensive draws without sleeping. All masks come from native libass.
        var clock = 0L
        val direct = NativeAssRenderer(lib, assertNotNull(lib.ass_library_init()), 1000, 8) {
            clock += 25_000_000L
            clock
        }
        try {
            val control = directTestRenderer()
            try {
                val comparison = Comparison(direct, control)
                comparison.checkMotionAndFallback()
                comparison.checkTrackChange()
            } finally {
                control.release()
            }
        } finally {
            direct.release()
        }
    }

    private class Comparison(
        val direct: NativeAssRenderer,
        val reference: NativeAssRenderer,
    ) {
        private val surface = DirectAssSurface(WIDTH, HEIGHT, spareTexture = false, allowMotionCache = true)
        private val times = AssInputTimes()
        private val texture = IntArray(WIDTH * HEIGHT) { -1 }
        private val referencePixels = AssFrameCompositor()

        init {
            surface.enableReadAhead(times)
            direct.frameSize(WIDTH, HEIGHT)
            reference.frameSize(WIDTH, HEIGHT)
            load(sampleTrack)
        }

        private fun load(script: String) {
            direct.loadTrack(script)
            reference.loadTrack(script)
            assertTrue(direct.hasTrack() && reference.hasTrack())
            assertTrue(!surface.validPreview(direct))
        }

        private fun compare(ms: Long, replay: Boolean = false): Int {
            assertTrue(surface.prepare(direct, ms))
            assertEquals(replay, surface.replayed, "Unexpected replay at $ms")
            surface.preparePackedUpload()
            surface.uploadPacked { x, y, w, h, bytes -> bytes.copyPacked1080(texture, x, y, w, h) }
            val expected = referencePixels.referencePixels(reference, ms, WIDTH, HEIGHT)
            assertTrue(expected.contentEquals(texture), "Different pixels at $ms")
            val top = texture.indexOfFirst { it != 0 }
            if (top < 0) return 0
            return texture.indexOfLast { it != 0 } / WIDTH - top / WIDTH + 1
        }

        private fun prime() {
            for (i in 0L..20L) times.offer(i * 1_001_000 / 24)
            for (i in 0L..3L) compare(i * 1001 / 24)
            assertEquals(24, direct.appliedMiB)
            assertNotNull(surface.cachePreview(125L)).invoke()
            assertTrue(surface.hasPreparedMasks())
        }

        fun checkMotionAndFallback() {
            prime()
            val heights = (4L..20L).associate { i ->
                val ms = i * 1001 / 24
                ms to compare(ms, replay = true)
            }
            assertTrue(!surface.hasPreparedMasks())
            compare(875L)
            assertEquals(24, direct.appliedMiB)
            assertEquals(0, compare(917L))
            val small = heights.getValue(583L)
            assertTrue(small > 0 && heights.getValue(250L) > small * 1.7)
            assertEquals(small, heights.getValue(750L))
            surface.cancelReadAhead()
            times.reset()
            compare(250L)
            assertEquals(8, direct.appliedMiB)
            assertEquals(0, compare(500L))
            compare(83L)
            assertEquals(0, compare(1_100L))
        }

        fun checkTrackChange() {
            prime()
            // Discard the pending upload and replace the track at that exact timestamp.
            assertTrue(surface.prepare(direct, 166L) && surface.replayed)
            surface.preparePackedUpload()
            load(sampleTrack.replace("Moving", "Another").replace("Sample", "Replacement"))
            compare(166L)
            assertEquals(8, direct.appliedMiB)
            compare(208L)
            compare(250L)
            load(sampleTrack.replace("Sample", ""))
            assertEquals(0, compare(250L))
            load(sampleTrack)
            assertTrue(compare(250L) > 0)
            assertEquals(0, compare(500L))
        }
    }
}
