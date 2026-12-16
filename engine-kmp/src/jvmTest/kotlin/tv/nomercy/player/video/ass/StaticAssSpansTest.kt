// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import tv.nomercy.player.video.subtitles.compositeAssFrame

class StaticAssSpansTest {
    private val format = "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"
    private val script = """
        [Script Info]
        ScriptType: v4.00+
        PlayResX: 320
        PlayResY: 180
        [V4+ Styles]
        Style: Default,Arial,24
        [Events]
        $format
        Dialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,{\an7\pos(0,0)\iclip(0,0,10,10)\p1}m 0 0 l 70 0 70 70 0 70
    """.trimIndent()

    private fun track(text: String, effect: String = ""): String =
        "$script\nDialogue: 1,0:00:02.00,0:00:03.00,Default,,0,0,0,$effect,$text"

    @Test
    fun staticFramesNeverCrossACueBoundaryEvenOnAReverseSeek() {
        val spans = assertNotNull(StaticAssSpans.index(track("B, C").encodeToByteArray()))
        assertTrue(spans.sameStill(1999, 1000))
        assertTrue(spans.sameStill(2000, 2999))
        assertFalse(spans.sameStill(999, 1000))
        assertFalse(spans.sameStill(1999, 2000))
        assertFalse(spans.sameStill(3000, 2999))
        assertFalse(spans.sameStill(3000, 4000))
        assertFalse(spans.sameStill(4000, 4100))
    }

    @Test
    fun onlyWarmClipsBetweenTwoProvenStillsWithEnoughLead() {
        fun index(text: String) = assertNotNull(StaticAssSpans.index(text.encodeToByteArray()))
        val clip = """{\clip(0,0,20,20)}B"""
        val spans = index(track(clip))
        assertEquals(2000L, spans.upcomingStill(1500))
        assertEquals(2000L, spans.upcomingStill(1750))
        for (ms in listOf(0L, 1499L, 1751L, 2000L, 2600L, 3600L, 4000L)) {
            assertNull(spans.upcomingStill(ms))
        }
        assertNull(index(track("B")).upcomingStill(1500))
        assertNull(index(track(clip, "Scroll up;0;10;20")).upcomingStill(1500))
        assertNull(index(track("""{\move(0,0,20,20)}$clip""")).upcomingStill(1500))
        assertNull(index(track(clip).replace("""\an7""", """\fad(200,100)\an7""")).upcomingStill(1500))
    }

    @Test
    fun overlappingAnimationsKeepRendering() {
        for (tag in listOf("move", "t", "fad", "fade", "k", "K", "ko", "kf", "kt")) {
            val text = "{\\$tag(1,2,3,4)}A"
            val spans = assertNotNull(StaticAssSpans.index(track(text).encodeToByteArray()))
            assertFalse(spans.sameStill(2100, 2200), tag)
            assertTrue(spans.sameStill(3100, 3200), tag)
        }
        val scroll = assertNotNull(StaticAssSpans.index(track("B", "Banner;5").encodeToByteArray()))
        assertFalse(scroll.sameStill(2500, 2600))
    }

    @Test
    fun unknownLayoutsTimingOrEncodingsBypassReuse() {
        for (unsupported in listOf(
            script.replace("Start, End", "End, Start"),
            script.replace("0:00:04.00", "0:00:04.001"),
            script.replace("PlayResX: 320", "Timer: 200.0"),
            script + "\n[Events]\n" + format,
            script + "\nDialogue: incomplete",
            script + "\u0000",
        )) assertNull(StaticAssSpans.index(unsupported.encodeToByteArray()))
        assertNull(StaticAssSpans.index(track("x".repeat(65537)).encodeToByteArray()))
        assertNull(StaticAssSpans.index(ByteArray(4194305)))
    }

    @Test
    fun reusedMasksMatchFreshNativeRenderingAcrossSeeksGeometryAndReplacement() {
        val renderer = LibassRequirement.rendererOrSkip() ?: return
        val control = LibassRequirement.rendererOrSkip() ?: return
        try {
            val source = track("""{\an7\move(10,30,210,30)\p1}m 0 0 l 24 0 24 24 0 24""")
            renderer.loadTrack(source)
            control.loadTrack(source)
            for (w in listOf(320, 640)) {
                val h = w * 9 / 16
                renderer.frameSize(w, h)
                for (ms in listOf(1000L, 1040L, 1999L, 2000L, 2200L, 2999L, 3000L, 3900L, 4000L, 1120L)) {
                    control.frameSize(w, h)
                    val actual = assertNotNull(renderer.render(ms))
                    val expected = assertNotNull(control.render(ms))
                    if (ms == 1040L) assertFalse(actual.changed)
                    assertTrue(compositeAssFrame(expected.images, w, h).contentEquals(
                        compositeAssFrame(actual.images, w, h)), "$ms at $w")
                }
            }
            renderer.loadTrack("")
            assertEquals(null, renderer.render(1140))
        } finally {
            renderer.release()
            control.release()
        }
    }
}
