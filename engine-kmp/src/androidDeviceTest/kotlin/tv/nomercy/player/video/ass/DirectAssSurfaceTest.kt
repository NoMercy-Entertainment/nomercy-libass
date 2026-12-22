// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
package tv.nomercy.player.video.ass

import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import tv.nomercy.player.video.subtitles.AssFrameCompositor
import tv.nomercy.player.video.subtitles.AssRenderer
import java.nio.ByteOrder
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlin.test.assertFalse

class DirectAssSurfaceTest {
    @Before
    fun requireSurface() {
        assumeTrue(DirectAssSurface.available)
    }

    private fun platformRenderer(): AssRenderer {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        return assertNotNull(AssRenderers.create(AssPlatformContext(context)))
    }

    private fun AssRenderer.configureFrame(width: Int, height: Int) {
        frameSize(width, height)
        storageSize(width, height)
    }

    private fun AssRenderer.configureStorageFirst() {
        storageSize(1920, 1080)
        frameSize(1920, 1080)
    }

    private fun loadCandidates(renderers: List<NativeAssRenderer>, script: String) {
        for (renderer in renderers) {
            renderer.configureStorageFirst()
            renderer.loadTrack(script)
        }
    }

    private fun DirectAssSurface.drawRows(renderer: AssRenderer, ms: Long, out: IntArray, width: Int): IntArray {
        assertTrue(prepare(renderer, ms))
        readRows(out, width)
        return out
    }

    @Test
    fun fullyClippedMotionClearsBothEdgesAndReportsNoVisibleMask() {
        val renderer = directTestRenderer()
        try {
            renderer.configureStorageFirst()
            renderer.loadTrack(skeletonAss().substringBefore("Dialogue:") + buildString {
                repeat(8) { i ->
                    val x = if (i % 2 == 0) 2 else 1886
                    appendLine("Dialogue: 1,0:00:00.00,0:00:02.00,Skeleton,,0,0,0,," +
                        """{\an7\move($x,100,940,100,0,1000)\bord0\shad0\iclip(m 100 0 l 1800 0 1800 500 100 500)\p1}m 0 0 l 31 0 31 50 0 50""")
                }
            })
            val inputs = AssInputTimes()
            val surface = DirectAssSurface(1920, 1080, true, true).apply { enableReadAhead(inputs) }
            val image = IntArray(1920 * 1080)
            for (i in 0..6) inputs.offer(i * 1_001_000L / 24)
            for (i in 0..6) {
                val ms = i * 1001L / 24
                assertTrue(surface.prepare(renderer, ms))
                assertTrue(surface.replayed == (i > 0), "Expected replay after the first frame at $ms")
                surface.preparePackedUpload()
                surface.uploadPacked { x, y, columns, rows, buffer ->
                    buffer.copyPacked1080(image, x, y, columns, rows)
                }
                if (i == 0) {
                    assertTrue(image[120 * 1920 + 7] != 0 && image[120 * 1920 + 1910] != 0)
                }
                if (i >= 3) {
                    assertTrue(image.all { it == 0 }, "Stale image at $ms")
                    assertFalse(surface.visible, "Fully clipped frame marked visible at $ms")
                }
                surface.cachePreview(ms)?.invoke()
            }
            surface.cancelReadAhead()
            val direct = DirectAssSurface(1920, 1080)
            assertTrue(direct.prepare(renderer, 0))
            assertTrue(direct.visible)
            assertTrue(direct.prepare(renderer, 125))
            assertFalse(direct.visible)
        } finally {
            renderer.release()
        }
    }

    @Test
    fun packedRectanglesSplitAtTheLimitAndEraseBothEdgesAfterASkippedPreview() {
        val renderer = directTestRenderer()
        val control = directTestRenderer()
        try {
            val script = skeletonAss().substringBefore("Dialogue:") + buildString {
                for (i in 0..2) {
                    val start = i + 1
                    val end = start + 1
                    val x = listOf(-10, 420, 940)[i]
                    appendLine("Dialogue: 1,0:00:0$start.00,0:00:0$end.00,Skeleton,,0,0,0,," +
                        """{\an7\pos($x,70)\bord0\shad0\p1}m 0 0 l 880 0 880 720 0 720""")
                }
            }
            val width = 1919
            val height = 1079
            for (r in listOf(renderer, control)) {
                r.storageSize(width, height)
                r.frameSize(width, height)
                r.loadTrack(script)
            }
            val actual = IntArray(width * height) { -1 }
            val expected = IntArray(actual.size)
            // This rectangle exceeds the pixel history. The lower rows
            // must still erase correctly when the entire image moves.
            val candidate = DirectAssSurface(width, height, false, true)
            val reference = DirectAssSurface(width, height)
            var batches = 0
            for (ms in listOf(0L, 1000L, 2000L, 3000L, 4000L, 1000L)) {
                assertTrue(candidate.prepare(renderer, ms))
                candidate.preparePackedUpload()
                candidate.preparePackedUpload()
                if (ms == 2000L) continue
                assertTrue(reference.prepare(control, ms))
                reference.readRows(expected, width)
                candidate.uploadPacked { x, y, columns, count, buffer ->
                    assertTrue(buffer.remaining() == columns * count * 4)
                    if (columns != width) {
                        assertTrue(buffer.remaining() <= 256 * 1024)
                        batches++
                    }
                    val src = buffer.order(ByteOrder.nativeOrder()).asIntBuffer()
                    repeat(count) { row -> src.get(actual, (y + row) * width + x, columns) }
                }
                assertTrue(expected.contentEquals(actual), "Incorrect packed area at $ms")
                assertTrue(actual.any { it != 0 } == (ms == 1000L || ms == 3000L))
            }
            assertTrue(batches >= 4)
        } finally {
            renderer.release()
            control.release()
        }
    }

    @Test
    fun adaptiveBatchesUseFewerCallsWithIdenticalRgbaAndErasure() {
        val renderer = directTestRenderer()
        try {
            renderer.configureStorageFirst()
            renderer.loadTrack(skeletonAss().substringBefore("Dialogue:") +
                """Dialogue: 1,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(80,40)\bord0\shad0\p1}m 0 0 l 880 0 880 720 0 720""")
            val small = DirectAssSurface(1920, 1080, false, true)
            val large = DirectAssSurface(1920, 1080, true, true).apply { enableReadAhead() }
            val a = IntArray(1920 * 1080)
            val b = IntArray(a.size)
            fun upload(s: DirectAssSurface, ms: Long, image: IntArray): Int {
                assertTrue(s.prepare(if (ms == 0L) null else renderer, ms))
                s.preparePackedUpload()
                var calls = 0
                s.uploadPacked { x, y, w, h, bytes ->
                    calls++
                    if (w != 1920) {
                        val limit = if (s === large) 1024 * 1024 else 256 * 1024
                        assertTrue(bytes.remaining() == w * h * 4 && bytes.remaining() <= limit)
                    }
                    val src = bytes.order(ByteOrder.nativeOrder()).asIntBuffer()
                    repeat(h) { j -> src.get(image, (y + j) * 1920 + x, w) }
                }
                return calls
            }
            for (ms in listOf(0L, 1100L, 2400L, 1100L)) {
                val control = upload(small, ms, a)
                val batched = upload(large, ms, b)
                assertTrue(a.contentEquals(b))
                assertTrue(b.any { it != 0 } == (ms == 1100L))
                if (ms > 0) assertTrue(batched in 1 until control)
            }
        } finally {
            renderer.release()
        }
    }

    private fun withDrawing(script: String, check: (NativeAssRenderer, DirectAssSurface, IntArray) -> Unit) {
        val renderer = directTestRenderer()
        try {
            renderer.configureStorageFirst()
            renderer.loadTrack(skeletonAss().substringBefore("Dialogue:") + script)
            val surface = DirectAssSurface(1920, 1080, true, true).apply { enableReadAhead() }
            check(renderer, surface, IntArray(1920 * 1080))
        } finally {
            renderer.release()
        }
    }

    @Test
    fun aWideBaseBelowANarrowStemUsesTheSameBatchesForDrawAndErase() {
        withDrawing("""Dialogue: 1,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(80,40)\bord0\shad0\p1}m 0 0 l 80 0 80 450 1000 450 1000 600 0 600""") { renderer, surface, image ->
            for (ms in listOf(0L, 1100L, 2400L, 1100L, 2500L)) {
                assertTrue(surface.prepare(renderer, ms))
                if (ms < 2500L) surface.preparePackedUpload()
                var calls = 0
                var pixels = 0
                surface.uploadPacked { x, y, columns, rows, buffer ->
                    buffer.copyPacked1080(image, x, y, columns, rows)
                    pixels += columns * rows
                    calls++
                }
                if (ms == 0L) continue
                assertTrue(calls in 1..3 && pixels < 480000, "At $ms ms sent $pixels pixels in $calls calls")
                if (ms == 1100L) {
                    assertTrue(image[120 * 1920 + 100] != 0 && image[580 * 1920 + 980] != 0)
                    assertTrue(image[120 * 1920 + 980] == 0)
                } else assertTrue(image.all { it == 0 }, "Stale pixels after erase at $ms")
            }
        }
    }

    @Test
    fun previewFitsBothDisjointCopiesInOneBlock() {
        withDrawing("""Dialogue: 1,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(80,40)\bord0\shad0\p1}m 0 0 l 32 0 32 32 0 32
Dialogue: 1,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(280,680)\bord0\shad0\p1}m 0 0 l 500 0 500 150 0 150""") { renderer, surface, image ->
            for (ms in listOf(0L, 1100L, 2500L)) {
                assertTrue(surface.prepare(renderer, ms))
                surface.preparePackedUpload()
                var packed = 0
                surface.uploadPacked { x, y, columns, rows, buffer ->
                    buffer.copyPacked1080(image, x, y, columns, rows)
                    if (columns != 1920 && rows > 1) packed += columns * rows
                }
                if (ms == 0L) continue
                assertTrue(surface.stagedPixels >= 76024 && surface.drawCopyPixels == 0)
                assertTrue(surface.stagedPixels + surface.drawCopyPixels == packed)
                if (ms == 1100L) {
                    assertTrue(image[50 * 1920 + 90] != 0 && image[720 * 1920 + 330] != 0)
                } else assertTrue(image.all { it == 0 })
            }
        }
    }

    @Test
    fun previewSkipsAnOversizedSecondCopyButStagesTheThirdBeforeReusingTheBlock() {
        withDrawing("""Dialogue: 1,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(10,20)\bord0\shad0\p1}m 0 0 l 800 0 800 250 0 250
Dialogue: 1,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(250,360)\bord0\shad0\p1}m 0 0 l 500 0 500 200 0 200
Dialogue: 1,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(980,710)\bord0\shad0\p1}m 0 0 l 80 0 80 100 0 100""") { renderer, surface, image ->
            for (ms in listOf(0L, 1100L, 2500L)) {
                assertTrue(surface.prepare(renderer, ms))
                surface.preparePackedUpload()
                var packed = 0
                surface.uploadPacked { x, y, columns, rows, buffer ->
                    buffer.copyPacked1080(image, x, y, columns, rows)
                    if (columns != 1920 && rows > 1) packed += columns * rows
                    buffer.position(buffer.limit())
                }
                if (ms == 0L) continue
                assertTrue(surface.stagedPixels in 208000..262144, "staged at $ms = ${surface.stagedPixels}")
                assertTrue(surface.drawCopyPixels in 100000..104000, "draw at $ms = ${surface.drawCopyPixels}")
                assertTrue(surface.stagedPixels + surface.drawCopyPixels == packed)
                if (ms == 1100L) {
                    assertTrue(image[180 * 1920 + 100] != 0 && image[450 * 1920 + 550] != 0)
                    assertTrue(image[760 * 1920 + 1000] != 0 && image[760 * 1920 + 550] == 0)
                } else assertTrue(image.all { it == 0 })
            }
        }
    }

    @Test
    fun separatedDrawingsDoNotUploadTheEmptyMiddleWhenTheyDisappear() {
        val renderer = directTestRenderer()
        try {
            renderer.configureStorageFirst()
            renderer.loadTrack(skeletonAss().substringBefore("Dialogue:") + buildString {
                for (x in listOf(160, 1600)) {
                    appendLine("Dialogue: 1,0:00:01.00,0:00:03.00,Skeleton,,0,0,0,," +
                        """{\an7\pos($x,100)\bord0\shad0\p1}m 0 0 l 96 0 96 600 0 600""")
                }
            })
            val surface = DirectAssSurface(1920, 1080, false, true)
            assertTrue(surface.prepare(null, 0))
            surface.uploadPacked { _, _, _, _, _ -> }
            val image = IntArray(1920 * 1080)
            for (ms in listOf(1100L, 3100L)) {
                assertTrue(surface.prepare(renderer, ms))
                surface.preparePackedUpload()
                surface.uploadPacked { x, y, columns, rows, buffer ->
                    assertTrue(x + columns <= 480 || x >= 1440)
                    buffer.copyPacked1080(image, x, y, columns, rows)
                }
                if (ms == 1100L) {
                    assertTrue(image[300 * 1920 + 180] != 0 && image[300 * 1920 + 1620] != 0)
                } else {
                    assertTrue(image.all { it == 0 })
                }
            }
        } finally {
            renderer.release()
        }
    }

    @Test
    fun unchangedPixelsBetweenTwoRecolouredDrawingsNeedNoUpload() {
        val renderer = directTestRenderer()
        try {
            renderer.configureStorageFirst()
            renderer.loadTrack(skeletonAss().substringBefore("Dialogue:") + buildString {
                appendLine("Dialogue: 0,0:00:01.00,0:00:04.00,Skeleton,,0,0,0,," +
                    """{\an7\pos(100,880)\bord0\shad0\p1}m 0 0 l 1640 0 1640 100 0 100""")
                for (x in listOf(100, 1640)) {
                    appendLine("Dialogue: 1,0:00:02.00,0:00:03.00,Skeleton,,0,0,0,," +
                        """{\an7\pos($x,880)\bord0\shad0\1c&H00FF00&\p1}m 0 0 l 100 0 100 100 0 100""")
                }
            })
            val surface = DirectAssSurface(1920, 1080, false, true)
            val image = IntArray(1920 * 1080)
            var original = 0
            for (ms in listOf(1100L, 2100L, 3100L, 4100L)) {
                assertTrue(surface.prepare(renderer, ms))
                surface.preparePackedUpload()
                surface.uploadPacked { x, y, columns, rows, buffer ->
                    if (ms == 2100L || ms == 3100L) assertTrue(x + columns <= 320 || x >= 1536)
                    buffer.copyPacked1080(image, x, y, columns, rows)
                }
                val edge = image[930 * 1920 + 150]
                if (ms == 1100L) original = edge
                if (ms == 4100L) {
                    assertTrue(image.all { it == 0 })
                } else {
                    assertTrue(original != 0 && image[930 * 1920 + 870] == original)
                    assertTrue(edge == image[930 * 1920 + 1690])
                    assertTrue((edge != original) == (ms == 2100L))
                }
            }
        } finally {
            renderer.release()
        }
    }

    @Test
    fun rowBoundsFollowUploadsAcrossSkippedPreviewsAndBackwardSeeks() {
        val renderer = directTestRenderer()
        val reference = directTestRenderer()
        try {
            val width = 319
            val height = 179
            val script = skeletonAss().substringBefore("Dialogue:") + buildString {
                for ((i, y) in listOf(0, 510, 1050).withIndex()) {
                    appendLine("Dialogue: 1,0:00:0$i.00,0:00:0${i + 1}.00,Skeleton,,0,0,0,," +
                        """{\an7\pos(100,$y)\bord0\shad0\p1}m 0 0 l 72 0 72 48 0 48""")
                }
            }
            for (r in listOf(renderer, reference)) {
                r.configureFrame(width, height)
                r.loadTrack(script)
            }
            val compositor = AssFrameCompositor()
            val actual = IntArray(width * height) { -1 }
            val surface = DirectAssSurface(width, height, false, true)
            for ((i, ms) in listOf(3100L, 10L, 2010L, 1010L, 3100L, 2010L, 10L, 3100L).withIndex()) {
                // Abandon an intermediate preview without touching the simulated texture.
                if (i == 3 || i == 6) {
                    assertTrue(surface.prepare(renderer, 1050L))
                    surface.preparePackedUpload()
                }
                assertTrue(surface.prepare(renderer, ms))
                if (i % 3 == 0) {
                    surface.readRows(actual, width)
                } else {
                    if (i % 3 == 1) surface.preparePackedUpload()
                    surface.uploadPacked { x, y, w, h, buffer ->
                        val src = buffer.order(ByteOrder.nativeOrder()).asIntBuffer()
                        repeat(h) { row -> src.get(actual, (y + row) * width + x, w) }
                    }
                }
                val expected = compositor.referencePixels(reference, ms, width, height)
                assertTrue(expected.contentEquals(actual), "Incorrect pixels at $ms")
                assertTrue(surface.visible == (ms < 3000L))
                if (ms == 10L) assertTrue(actual.take(width).any { it != 0 })
                if (ms == 2010L) assertTrue(actual.takeLast(width).any { it != 0 })
            }
        } finally {
            renderer.release()
            reference.release()
        }
    }

    @Test
    fun packedHistoryTracksSubmissionsAcrossClearPreviewAndFailedWrite() {
        val surface = DirectAssSurface(320, 180, false, true)
        val renderer = directTestRenderer()
        try {
            renderer.storageSize(320, 180)
            renderer.frameSize(320, 180)
            val shape = skeletonAss().substringBefore("Dialogue:") +
                """Dialogue: 1,0:00:00.00,0:00:03.00,Skeleton,,0,0,0,,{\an7\pos(10,10)\p1\1c&HFF0000&}m 0 0 l 700 0 700 400 0 400"""
            renderer.loadTrack(shape)
            assertTrue(surface.prepare(renderer, 1000))
            var pixels = 0
            surface.uploadPacked { _, _, w, h, _ -> pixels += w * h }
            assertTrue(pixels == 320 * 180)
            assertTrue(surface.prepare(null, 1200))
            assertTrue(surface.prepare(renderer, 1400))
            surface.uploadPacked { _, _, _, _, _ -> error("Identical image uploaded again") }
            renderer.loadTrack(shape.replace("FF0000", "00FF00"))
            assertTrue(surface.prepare(renderer, 1500))
            surface.preparePackedUpload()
            var attempted = false
            kotlin.test.assertFailsWith<IllegalStateException> {
                surface.uploadPacked { _, _, _, _, _ ->
                    attempted = true
                    error("Interrupted colour update")
                }
            }
            assertTrue(attempted)
            assertTrue(surface.prepare(null, 1600))
            var erased = 0
            surface.uploadPacked { x, y, w, h, buffer ->
                assertTrue(x == 0 && y == 0)
                assertFalse(ByteArray(buffer.remaining()).also { buffer.get(it) }.any { it != 0.toByte() })
                erased += w * h
            }
            assertTrue(erased == 320 * 180)
            assertTrue(surface.prepare(null, 1700))
            surface.uploadPacked { _, _, _, _, _ -> error("Repeated clear") }
            assertTrue(surface.prepare(renderer, 1800))
            surface.preparePackedUpload()
            surface.upload { _, _, _ -> }
            assertTrue(surface.prepare(null, 1900))
            surface.preparePackedUpload()
            var changed = false
            surface.uploadPacked { _, _, _, _, _ -> changed = true }
            assertTrue(changed)
        } finally {
            renderer.release()
        }
    }

    @Test
    fun failedPartialUploadRequiresFullRetryEvenWhenTheNextImageIsClear() {
        val surface = DirectAssSurface(37, 19)
        assertTrue(surface.prepare(null, 0))
        var calls = 0
        surface.uploadRegions { _, _, _, _, _ -> calls++ }
        assertTrue(calls == 1)
        val renderer = directTestRenderer()
        try {
            renderer.storageSize(37, 19)
            renderer.frameSize(37, 19)
            renderer.loadTrack(skeletonAss().substringBefore("Dialogue:") +
                """Dialogue: 1,0:00:00.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(10,10)\p1}m 0 0 l 700 0 700 400 0 400""")
            assertTrue(surface.prepare(renderer, 1000))
            kotlin.test.assertFailsWith<IllegalStateException> {
                surface.uploadRegions { _, _, _, _, _ -> error("interrupted upload") }
            }
            assertTrue(surface.prepare(null, 1001))
            surface.uploadRegions { x, y, columns, count, buffer ->
                assertTrue(x == 0 && y == 0 && columns == 37 && count == 19)
                assertFalse(ByteArray(buffer.remaining()).also { buffer.get(it) }.any { it != 0.toByte() })
                calls++
            }
            assertTrue(calls == 2)
        } finally {
            renderer.release()
        }
    }

    @Test
    fun queuedMasksMatchEveryPixelAcrossMotionSeekFontTrackChangeAndClear() {
        val renderer = directTestRenderer()
        val control = directTestRenderer()
        try {
            val script = skeletonAss("DejaVu Serif").substringBefore("Dialogue:") + buildString {
                appendLine("""Dialogue: 3,0:00:00.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(40,40)\clip(0,0,1920,1080)}Text""")
                // Repeated intermediate coverage over non-empty pixels.
                // Cross 128-byte packet boundaries and leave an old region
                // behind when the narrow mask moves to the opposite edge.
                appendLine("""Dialogue: 0,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(7,50)\bord0\shad0\1c&HCD7208&\p1}m 0 0 l 531 0 531 24 0 24""")
                appendLine("""Dialogue: 2,0:00:01.00,0:00:02.20,Skeleton,,0,0,0,,{\an7\move(7,50,1899,50)\bord0\shad0\alpha&H76&\1c&H3793DC&\p1}m 0 0 l 389 0 389 21 0 21""")
                // A long solid span and a transparent centre cross the
                // packet boundary, including the final unpadded bitmap row.
                appendLine("""Dialogue: 1,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(7,50)\p1}m 0 0 l 560 0 560 16 0 16 m 70 3 l 70 13 490 13 490 3""")
                repeat(12) { i ->
                    val color = if (i % 2 == 0) "00FF00" else "0000FF"
                    appendLine("Dialogue: 2,0:00:01.00,0:00:02.50,Skeleton,,0,0,0,," +
                        """{\an7\move($i,10,75,400)\1c&H$color&\alpha&H80&\p1}m 0 0 l 0 100 80 20""")
                }
            }
            val candidates = listOf(renderer, control)
            val actual = IntArray(1920 * 1080)
            val expected = IntArray(actual.size)
            var surface = DirectAssSurface(1920, 1080, true, true).apply { enableReadAhead() }
            val reference = DirectAssSurface(1920, 1080, true, true)
            loadCandidates(candidates, script)
            var narrower = false
            fun compare(ms: Long, hit: Boolean) {
                assertTrue(surface.prepare(renderer, ms))
                surface.preparePackedUpload()
                surface.uploadPacked { x, y, columns, count, buffer ->
                    narrower = narrower || columns < 1920
                    buffer.copyPacked1080(actual, x, y, columns, count)
                }
                reference.drawRows(control, ms, expected, 1920)
                assertTrue(surface.replayed == hit, "Unexpected read-ahead result at $ms")
                assertTrue(actual.contentEquals(expected), "Wrong pixels at $ms")
                surface.cachePreview(ms)?.invoke()
            }
            fun pts(i: Int) = i * 1001L / 24
            for (i in 0..62) compare(pts(i), i > 24)
            assertFalse(actual.any { it != 0 })
            for (i in 0..29) compare(pts(i), i > 24)
            compare(pts(30) - 1, false)
            compare(pts(31), true)
            compare(pts(32), true)
            val face = assertNotNull(javaClass.getResourceAsStream("/tv/nomercy/player/video/ass/TestFaceSerif.ttf"))
                .use { it.readBytes() }
            for (r in candidates) r.addFont("DejaVu Serif", face)
            for (i in 33..58) compare(pts(i), i > 57)
            for (r in candidates) r.loadTrack(skeletonAss().substringBefore("Dialogue:"))
            compare(pts(59), false)
            assertFalse(actual.any { it != 0 })

            for (r in candidates) r.loadTrack(script)
            val inputs = AssInputTimes()
            surface.cancelReadAhead()
            surface = DirectAssSurface(1920, 1080, true, true).apply { enableReadAhead(inputs) }
            fun sample(i: Int) = if (i == 30) pts(i) - 1L else pts(i)
            for (i in 32 downTo 24) inputs.offer(sample(i) * 1000L + 999L)
            for (i in 24..32) compare(sample(i), i > 24)
            inputs.reset()
            surface.cancelReadAhead()

            // Resume with only a paused decoder output. A different rate
            // must not enable prediction, even when the script is moving.
            val origin = pts(24) * 1000L
            inputs.offer(origin)
            compare(pts(24), false)
            assertTrue(surface.pausedPreview(origin, 25f) == null)
            assertTrue(surface.pausedPreview(origin, Float.NaN) == null)
            assertNotNull(surface.pausedPreview(origin, 24000f / 1001f)).invoke()
            for (i in 25..48) compare(pts(i), true)
            inputs.reset()
            surface.cancelReadAhead()
            assertTrue(narrower)
        } finally {
            renderer.release()
            control.release()
        }
    }

    @Test
    fun drawingGroupsPreserveLayerOrderAndTheExactHandoffAtBothEdges() {
        val renderer = directTestRenderer(parallelMasks = true)
        val control = directTestRenderer()
        try {
            val script = skeletonAss("DejaVu Serif") + buildString {
                appendLine("""Dialogue: 3,0:00:01.00,0:00:05.00,Skeleton,,0,0,0,,{\an7\pos(40,40)\clip(0,0,1920,1080)}Top""")
                repeat(30) { i ->
                    val color = if (i % 2 == 0) "00FF00" else "0000FF"
                    appendLine("Dialogue: 2,0:00:02.00,0:00:02.50,Skeleton,,0,0,0,fx," +
                        """{\an7\move($i,10,70,100)\1c&H$color&\alpha&H80&\p1}m 0 0 l 0 100 80 20""")
                }
            }
            val candidates = listOf(renderer, control)
            val actual = IntArray(1920 * 1080)
            val expected = IntArray(actual.size)
            val surface = DirectAssSurface(1920, 1080, true, true)
            val reference = DirectAssSurface(1920, 1080, true, true)
            loadCandidates(candidates, script)
            var narrower = false
            fun compare(ms: Long, grouped: Boolean) {
                assertTrue(surface.prepare(renderer, ms))
                surface.uploadRegions { x, y, columns, count, buffer ->
                    narrower = narrower || columns < 1920
                    assertTrue(x >= 0 && columns > 0 && x + columns <= 1920)
                    assertTrue(buffer.remaining() == ((count - 1) * 1920 + columns) * 4)
                    val view = buffer.order(ByteOrder.nativeOrder()).asIntBuffer()
                    repeat(count) { row ->
                        view.position(row * 1920)
                        view.get(actual, (y + row) * 1920 + x, columns)
                    }
                }
                reference.drawRows(control, ms, expected, 1920)
                assertTrue(renderer.lastGrouped == grouped)
                assertTrue(actual.contentEquals(expected), "Changed pixels at $ms")
            }
            compare(1999L, false)
            compare(2000L, true)
            compare(2499L, true)
            compare(2500L, false)
            compare(2240L, true)
            val face = assertNotNull(javaClass.getResourceAsStream("/tv/nomercy/player/video/ass/TestFaceSerif.ttf"))
                .use { it.readBytes() }
            for (r in candidates) r.addFont("DejaVu Serif", face)
            compare(2240L, true)
            for (r in candidates) {
                r.fontScale(1.3)
                r.storageSize(1280, 720)
            }
            compare(2240L, true)
            for (r in candidates) r.loadTrack(skeletonAss())
            compare(2240L, false)
            compare(5000L, false)
            assertFalse(actual.any { it != 0 })
            assertTrue(narrower)
        } finally {
            renderer.release()
            control.release()
        }
    }

    @Test
    fun aLateFaceInvalidatesThePausedStaticSurface() {
        val width = 640
        val height = 360
        val renderer = platformRenderer()
        try {
            renderer.configureFrame(width, height)
            val track = skeletonAss("DejaVu Serif").replace("Hello", """{\clip(0,0,1920,1080)}Hello""")
            assertTrue(assertNotNull(StaticAssSpans.index(track.encodeToByteArray())).sameStill(2000L, 2000L))
            renderer.loadTrack(track)
            val surface = DirectAssSurface(width, height)
            val actual = IntArray(width * height)
            fun picture(): IntArray {
                surface.drawRows(renderer, 2000L, actual, width)
                assertTrue(actual.any { it != 0 })
                return actual.copyOf()
            }
            val fallback = picture()
            val face = assertNotNull(javaClass.getResourceAsStream("/tv/nomercy/player/video/ass/TestFaceSerif.ttf"))
            renderer.addFont("DejaVu Serif", face.use { it.readBytes() })
            val authored = picture()
            assertFalse(fallback.contentEquals(authored), "Paused cue kept its fallback pixels")
            assertTrue(authored.contentEquals(picture()))
            renderer.clearFonts()
            assertTrue(fallback.contentEquals(picture()))
        } finally {
            renderer.release()
        }
    }

    @Test
    fun cachePreviewLeavesTheOldTextureAloneUntilTheExactBoundary() {
        val width = 640
        val height = 360
        val renderer = platformRenderer()
        try {
            renderer.configureFrame(width, height)
            renderer.loadTrack(skeletonAss() +
                """Dialogue: 1,0:00:02.00,0:00:03.00,Skeleton,,0,0,0,,{\clip(0,0,400,400)\an7\pos(10,10)\p1}m 0 0 l 70 0 70 70 0 70""")
            val surface = DirectAssSurface(width, height)
            val actual = IntArray(width * height)
            fun picture(ms: Long) = surface.drawRows(renderer, ms, actual, width).copyOf()
            val before = picture(1500)
            val after = picture(2000)
            assertFalse(before.contentEquals(after))
            assertTrue(before.contentEquals(picture(1500)))
            assertTrue(assertNotNull(surface.cachePreview(1500)).invoke() == 2000L)
            assertTrue(surface.prepare(renderer, 1999))
            surface.upload { _, _, _ -> error("Premature upload") }
            assertTrue(after.contentEquals(picture(2000)))
            assertTrue(before.contentEquals(picture(1999)))
            assertTrue(picture(5000).all { it == 0 })
        } finally {
            renderer.release()
        }
    }

    @Test
    fun largeOverlapsRaiseTheBudgetOnlyForLaterFramesAndLeavePixelsUnchanged() {
        val renderer = directTestRenderer(2500)
        try {
            val width = 1920
            val height = 1080
            renderer.frameSize(width, height)
            renderer.storageSize(width, height)
            renderer.loadTrack(skeletonAss() + buildString {
                repeat(8) { i ->
                    appendLine("Dialogue: 1,0:00:02.00,0:00:03.00,Skeleton,,0,0,0,," +
                        """{\an7\clip(0,0,1920,1080)\bord0\shad0\move(0,$i,240,$i)\p1}m 0 0 l 800 0 800 300 0 300""")
                }
            })
            val surface = DirectAssSurface(width, height, spareTexture = true, allowMotionCache = true)
            val actual = IntArray(width * height)
            fun picture(ms: Long) = surface.drawRows(renderer, ms, actual, width)
            val expected = picture(2027).copyOf()
            assertTrue(renderer.appliedMiB == 15)
            picture(2069)
            assertTrue(renderer.appliedMiB == 32)
            val before = picture(1000).copyOf()
            assertTrue(renderer.appliedMiB == 15)
            assertFalse(expected.contentEquals(before))
            for (i in 1L..12L) assertTrue(before.contentEquals(picture(1000 + i * 40)))
            assertTrue(assertNotNull(surface.cachePreview(1480)).invoke() == 2000L)
            assertTrue(renderer.appliedMiB == 32)
            assertTrue(before.contentEquals(picture(1999)))
            assertTrue(expected.contentEquals(picture(2027)))
            assertTrue(before.contentEquals(picture(3500)))
            assertTrue(renderer.appliedMiB == 15)
            assertTrue(picture(5000).all { it == 0 })
        } finally {
            renderer.release()
        }
    }

    @Test
    fun exactColoursOverlapsSeeksAndClear() = compareWithReference(639, 359,
        skeletonAss().replace("Hello from libass",
            """{\c&H1188FF&\3c&H12EF34&\bord4\alpha&H3A&\move(20,280,1700,920)}Colour""") +
            """Dialogue: 1,0:00:02.00,0:00:03.00,Skeleton,,0,0,0,,{\c&HFA1234&\alpha&H64&\pos(600,500)}Overlap""")

    @Test
    fun solidBlocksOverwriteOnlyAtFullCoverageAndOpacity() {
        val script = skeletonAss() + buildString {
            // Previous colour under each test rectangle. A near-opaque
            // source must still preserve the exact destination contribution.
            appendLine("""Dialogue: 1,0:00:01.00,0:00:05.00,Skeleton,,0,0,0,,{\an7\pos(0,0)\bord0\shad0\c&HFFFFFF&\p1}m 0 0 l 1920 0 1920 1080 0 1080""")
            for ((i, alpha) in listOf("00", "01", "80", "FE", "FF").withIndex()) {
                val y = i * 200
                appendLine("Dialogue: 2,0:00:01.00,0:00:05.00,Skeleton,,0,0,0,," +
                    """{\an7\pos(13,$y)\bord0\shad0\c&HED4008&\alpha&H$alpha&\p1}m 0 0 l 1805 0 1773 177 0 172""")
            }
        }
        compareWithReference(325, 181, script)
    }

    @Test
    fun blendedChannelsMatchAtAlphaExtremesAndAcrossShortRows() {
        val script = skeletonAss().replace("Hello from libass", "Background") + buildString {
            for ((i, alpha) in listOf("00", "01", "7F", "80", "FE", "FF").withIndex()) {
                val x = 450 + i * 19
                appendLine("Dialogue: 1,0:00:01.00,0:00:05.00,Skeleton,,0,0,0,," +
                    """{\bord0\shad0\an7\pos($x,380)\1c&H81F73D&\alpha&H$alpha&\p1}m 0 0 l 825 1 800 254 20 258""")
            }
        }
        for (width in 320..327) compareWithReference(width, 181, script)
    }

    private fun compareWithReference(width: Int, height: Int, script: String) {
        val renderer = platformRenderer()
        try {
            renderer.configureFrame(width, height)
            renderer.loadTrack(script)
            val first = DirectAssSurface(width, height)
            val second = DirectAssSurface(width, height)
            val actual = IntArray(width * height) { -1 }
            val compositor = AssFrameCompositor()
            fun upload() {
                first.readRows(actual, width)
            }
            for (ms in listOf(0L, 1000L, 2500L, 4321L, 5000L, 2010L, 1300L)) {
                assertTrue(first.prepare(renderer, 1750))
                assertTrue(second.prepare(renderer, ms))
                assertTrue(first.prepare(renderer, ms))
                upload()
                val expected = compositor.referencePixels(renderer, ms, width, height)
                assertTrue(expected.contentEquals(actual), "RGBA mismatch at $ms")
                assertTrue(first.visible == (ms in 1000L until 5000L))
            }
            assertTrue(first.prepare(null, 1300))
            upload()
            assertFalse(first.visible)
            assertTrue(actual.all { it == 0 })
            assertTrue(first.prepare(renderer, 1300))
            upload()
            assertTrue(actual.any { it != 0 })
            renderer.loadTrack("")
            assertTrue(first.prepare(renderer, 1300))
            upload()
            assertTrue(actual.all { it == 0 })
        } finally {
            renderer.release()
        }
    }
}
