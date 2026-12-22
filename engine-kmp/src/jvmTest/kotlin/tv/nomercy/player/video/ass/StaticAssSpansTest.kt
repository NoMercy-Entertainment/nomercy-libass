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
    fun blurredClipsUseOnlyTheStaticBoundariesInsideTheIdleWindow() {
        val clip = """{\an7\clip(1,1,80,80)\blur8\p1}m 0 0 l 10 0 10 10 0 10"""
        val preceding = "Dialogue: 1,0:00:01.80,0:00:02.00,Default,,0,0,0,,"
        fun schedule(text: String, ms: Long = 1100L, first: String = clip.replace("blur8", "blur2")) =
            assertNotNull(StaticAssSpans.index((track(text) + "\n" + preceding + first).encodeToByteArray()))
                .upcomingBlurredClip(ms)?.toList()
        assertEquals(listOf(1800L, 2000L), schedule(clip))
        assertEquals(listOf(1800L, 2000L), schedule(clip.replace("blur8", "blur16")))
        assertNull(schedule(clip.replace("blur8", "blur7.5")))
        assertNull(schedule(clip, 1401L))
        assertNull(schedule(clip, first = "text"))
        assertNull(schedule("""{\fad(100,0)}$clip"""))
        assertNull(schedule(clip, first = """{\move(0,0,10,10)}$clip"""))
    }

    @Test
    fun onlyAStillBeforeSustainedMovingDrawingsCanSupplyPreviewTime() {
        fun moving(start: String, end: String, count: Int) = buildString {
            repeat(count) {
                appendLine("Dialogue: 1,0:00:$start,0:00:$end,Default,,0,0,0,," +
                    """{\move(0,0,20,20)\p1}m 0 0 l 70 0 70 70 0 70""")
            }
        }
        fun index(text: String) = assertNotNull(StaticAssSpans.index("$script\n$text".encodeToByteArray()))
        val single = moving("02.00", "03.00", 8)
        val spans = index(single)
        assertEquals(2000L, spans.upcomingMotion(1250))
        assertEquals(2000L, spans.upcomingMotion(1500))
        for (ms in listOf(0L, 1249L, 1501L, 2000L, 2600L, 3200L)) assertNull(spans.upcomingMotion(ms))
        assertNull(index(moving("02.00", "03.00", 7)).upcomingMotion(1400))
        assertNull(index(moving("02.00", "02.50", 80)).upcomingMotion(1400))
        assertNull(index(single.replace(",,{", ",fx,{")).upcomingMotion(1400))
        assertEquals(3000L, index(single + moving("03.00", "04.00", 12)).upcomingMotion(1400))
        assertEquals(2000L, index(single + moving("03.50", "04.50", 12)).upcomingMotion(1400))
    }

    @Test
    fun thePeakAccountsForTextureMemoryAndRequiresHeadroomAndLargeMasks() {
        for (enabled in listOf(true, false)) for (spare in listOf(true, false)) {
            val cache = DirectMaskBudget(1920, 1080, spare, enabled)
            val small = if (spare) 15 else 8
            assertEquals(small, cache.limit(8, 0))
            cache.composed(1920 * 720 - 1)
            assertEquals(small, cache.limit(8, 10))
            cache.composed(1920 * 720)
            val peak = if (spare) 32 else 24
            assertEquals(if (enabled) peak else small, cache.limit(8, 20))
            assertEquals(16, cache.limit(16, 20))
            cache.composed(0)
            assertEquals(small, cache.limit(8, 30))
        }
        val small = DirectMaskBudget(1280, 720, true, true)
        small.composed(1280 * 720)
        assertEquals(11, small.limit(8, 42))
    }

    @Test
    fun shortIntegerWindowsDistinguishFilmRatesFromWholeFrames() {
        fun predict(times: List<Long>, target: Long): List<Long> {
            val cache = DirectMaskBudget(1920, 1080, true, true)
            for (t in times) cache.observe(t, true)
            return assertNotNull(cache.samples(times.last(), target)).toList()
        }
        val frames = (0..12).map { it * 1000L / 24 }
        val film = (0..12).map { it * 1001L / 24 }
        assertEquals(frames.last(), film.last())
        assertEquals(listOf(1041L, 1083L, 1125L, 1166L), predict(frames, 1010))
        assertEquals(listOf(1042L, 1084L, 1126L, 1167L), predict(film, 1010))
        // Do not preview the frame immediately before an event.
        assertEquals(1084L, predict(film, 1084).first())
        assertEquals(1126L, predict(film, 1085).first())
    }

    @Test
    fun filmPhaseSurvivesRingWrapAndDuplicateDrawsAtAnOffset() {
        val cache = DirectMaskBudget(1920, 1080, true, true)
        val times = listOf(116409L, 116451L, 116492L, 116534L, 116576L, 116618L, 116659L,
            116701L, 116743L, 116784L, 116826L, 116868L, 116909L)
        cache.observe(times.first() - 42, true)
        for (t in times) repeat(2) { cache.observe(t, true) }
        assertEquals(listOf(119495L, 119537L, 119579L, 119621L),
            assertNotNull(cache.samples(times.last(), 119470)).toList())
        cache.observe(116000, true)
        assertNull(cache.samples(116000, 118000))
        for (i in 1..12) cache.observe(116000L + i * 45, true)
        assertEquals(listOf(117080L, 117125L, 117170L, 117215L),
            assertNotNull(cache.samples(116540, 117050)).toList())
    }

    @Test
    fun predictionsRequireAStableCadenceAndExpireOnDeparture() {
        val cache = DirectMaskBudget(1920, 1080, true, true)
        fun advance(t: Long) {
            cache.observe(t, true)
            cache.observe(t, true)
        }
        for (i in 0..11) advance(i * 1001L / 24)
        assertNull(cache.samples(458, 1050))
        advance(500)
        val pts = assertNotNull(cache.samples(500, 1010))
        assertEquals(listOf(1042L, 1084L, 1126L, 1167L), pts.toList())
        assertNull(cache.samples(499, 1010))
        cache.retain(1167)
        advance(800)
        assertEquals(32, cache.limit(8, 800))
        advance(1168)
        assertEquals(15, cache.limit(8, 1168))
        cache.retain(2300)
        advance(300)
        assertEquals(15, cache.limit(8, 300))
        assertNull(cache.samples(300, 1000))
        for (i in 1..13) advance(300 + i * 40L + (i % 2) * 5)
        assertNull(cache.samples(825, 1400))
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
