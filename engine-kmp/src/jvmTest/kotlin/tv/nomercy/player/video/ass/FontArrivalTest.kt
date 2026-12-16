package tv.nomercy.player.video.ass

import com.sun.jna.Native
import com.sun.jna.Pointer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.test.runTest
import tv.nomercy.libass.LibassEngine
import tv.nomercy.libass.TrackInput
import tv.nomercy.libass.TrackSource
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class FontArrivalTest {
    private class Calls(private val lib: LibAss) : LibAss by lib {
        val history = mutableListOf<String>()
        val fonts = mutableListOf<String>()
        var captureOnly = false
        var beforeRender: ((Long, Boolean) -> Unit)? = null

        override fun ass_render_frame(renderer: Pointer, track: Pointer, now: Long, detectChange: IntArray?): Pointer? {
            beforeRender?.invoke(now, detectChange == null)
            return lib.ass_render_frame(renderer, track, now, detectChange)
        }

        override fun ass_add_font(library: Pointer, name: String, data: ByteArray, dataSize: Int) {
            fonts.add(name)
            if (!captureOnly) lib.ass_add_font(library, name, data, dataSize)
        }

        override fun ass_read_memory(library: Pointer, buf: ByteArray, bufSize: Int, codepage: String?): Pointer? {
            history += "parse"
            return lib.ass_read_memory(library, buf, bufSize, codepage)
        }

        override fun ass_renderer_init(library: Pointer): Pointer? {
            history += "init"
            return lib.ass_renderer_init(library)
        }

        override fun ass_renderer_done(renderer: Pointer) {
            history += "stop"
            lib.ass_renderer_done(renderer)
        }

        override fun ass_free_track(track: Pointer) {
            history += "free"
            lib.ass_free_track(track)
        }

        override fun ass_clear_fonts(library: Pointer) {
            history += "clear"
            lib.ass_clear_fonts(library)
        }
    }

    private fun binding(): Calls? {
        if (!LibassRequirement.isRequired() && AssRenderers.whyUnavailable() != null) return null
        return Calls(Native.load("nomercy_ass", LibAss::class.java))
    }

    private fun face(name: String): ByteArray =
        assertNotNull(javaClass.getResourceAsStream("TestFace$name.ttf")).use { it.readBytes() }

    private val clipped = skeletonAss() +
        """Dialogue: 1,0:00:02.00,0:00:03.00,Skeleton,,0,0,0,,{\clip(0,0,400,400)\an7\pos(10,10)\p1}m 0 0 l 70 0 70 70 0 70"""

    @Test
    fun warmingDoesNotBlockTheCurrentStillOrSwallowTheFirstNewPicture() {
        val lib = binding() ?: return
        val native = NativeAssRenderer(lib, assertNotNull(lib.ass_library_init()), 1000, 8)
        val worker = Executors.newSingleThreadExecutor()
        val entered = CountDownLatch(1)
        val resume = CountDownLatch(1)
        val id = Any()
        try {
            native.frameSize(640, 360)
            native.loadTrack(clipped)
            assertTrue(native.drawDirect(id, 1500) {})
            val preview = assertNotNull(native.cachePreview(id, 1500))
            lib.beforeRender = { ms, speculative ->
                if (speculative) {
                    assertEquals(2000L, ms)
                    entered.countDown()
                    assertTrue(resume.await(5, TimeUnit.SECONDS))
                }
            }
            val result = worker.submit<Long?> { preview() }
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            assertTrue(native.drawDirect(id, 1999) { error("Still replaced early") })
            resume.countDown()
            assertEquals(2000L, result.get(5, TimeUnit.SECONDS))
            assertNull(preview())
            assertNull(native.cachePreview(id, 1600))
            assertTrue(native.drawDirect(id, 1999) { error("Still replaced early") })
            var pictures = 0
            assertTrue(native.drawDirect(id, 2000) { pictures++ })
            assertTrue(native.drawDirect(id, 2100) { error("Duplicate upload") })
            assertTrue(native.drawDirect(id, 1999) { pictures++ })
            assertEquals(2, pictures)
            assertEquals(0L, native.droppedRenders())
        } finally {
            resume.countDown()
            worker.shutdownNow()
            native.release()
            assertTrue(worker.awaitTermination(5, TimeUnit.SECONDS))
        }
    }

    @Test
    fun staleWorkCannotCrossSeeksTracksFontsGeometryOwnersOrRelease() {
        val lib = binding() ?: return
        val native = NativeAssRenderer(lib, assertNotNull(lib.ass_library_init()), 1000, 8)
        val id = Any()
        fun job(): () -> Long? {
            assertTrue(native.drawDirect(id, 1500) {})
            return assertNotNull(native.cachePreview(id, 1500))
        }
        try {
            native.frameSize(640, 360)
            native.loadTrack(clipped)
            lib.beforeRender = { _, speculative -> assertTrue(!speculative) }
            val seek = job()
            native.drawDirect(id, 3000) {}
            assertNull(seek())
            val track = job()
            native.loadTrack(clipped)
            native.drawDirect(id, 1500) {}
            assertNull(track())
            val resized = job()
            native.frameSize(320, 180)
            assertNull(resized())
            val owner = job()
            native.drawDirect(Any(), 1500) {}
            assertNull(owner())
            val font = job()
            native.addFont("DejaVu Serif", face("Serif"))
            assertNull(font())
            val release = job()
            native.release()
            assertNull(release())
        } finally {
            native.release()
        }
    }

    private fun moving() = skeletonAss() + buildString {
        repeat(8) {
            appendLine("""Dialogue: 1,0:00:02.00,0:00:03.00,Skeleton,,0,0,0,,{\clip(0,0,400,400)\move(0,0,100,100)\p1}m 0 0 l 70 0 70 70 0 70""")
        }
    }

    @Test
    fun motionPreviewWarmsOnlyMasksAndTheActualDrawUsesTheActualPts() {
        val lib = binding() ?: return
        val native = NativeAssRenderer(lib, assertNotNull(lib.ass_library_init()), 1000, 8)
        val cache = DirectMaskBudget(1920, 1080, true, true)
        val id = Any()
        val actual = mutableListOf<Long>()
        val warm = mutableListOf<Long>()
        try {
            native.frameSize(1920, 1080)
            native.loadTrack(moving())
            lib.beforeRender = { ms, speculative -> (if (speculative) warm else actual).add(ms) }
            for (i in 0L..12L) assertTrue(native.drawDirect(id, 1000 + i * 40, cache) {})
            assertEquals(15, native.appliedMiB)
            assertNull(native.cachePreview(id, 1480))
            assertEquals(2000L, assertNotNull(native.cachePreview(id, 1480, cache))())
            assertEquals(32, native.appliedMiB)
            assertTrue(warm.isNotEmpty())
            assertEquals(listOf(2000L, 2040L, 2080L, 2120L).take(warm.size), warm)
            assertTrue(native.drawDirect(id, 1900, cache) { error("Preview became visible") })
            var pictures = 0
            assertTrue(native.drawDirect(id, 2027, cache) { pictures++ })
            assertEquals(1, pictures)
            assertEquals(listOf(1000L, 2027L), actual)
            assertTrue(native.drawDirect(id, 2160, cache) {})
            assertEquals(15, native.appliedMiB)
            native.render(2180)
            assertEquals(8, native.appliedMiB)
        } finally {
            native.release()
        }
    }

    @Test
    fun queuedMotionPreviewDoesNotStartAfterAdvancingEvenWithinTheStill() {
        val lib = binding() ?: return
        val native = NativeAssRenderer(lib, assertNotNull(lib.ass_library_init()), 1000, 8)
        val cache = DirectMaskBudget(1920, 1080, true, true)
        val id = Any()
        try {
            native.frameSize(1920, 1080)
            native.loadTrack(moving())
            for (i in 0L..12L) assertTrue(native.drawDirect(id, 1000 + i * 40, cache) {})
            val preview = assertNotNull(native.cachePreview(id, 1480, cache))
            assertTrue(native.drawDirect(id, 1800, cache) {})
            lib.beforeRender = { _, speculative -> assertTrue(!speculative) }
            assertNull(preview())
            assertEquals(15, native.appliedMiB)
        } finally {
            native.release()
        }
    }

    @Test
    fun arrivingFontsStopAdditionalSpeculativeRenders() {
        val lib = binding() ?: return
        val native = NativeAssRenderer(lib, assertNotNull(lib.ass_library_init()), 1000, 8)
        val cache = DirectMaskBudget(1920, 1080, true, true)
        val id = Any()
        try {
            native.frameSize(1920, 1080)
            native.loadTrack(moving())
            for (i in 0L..12L) assertTrue(native.drawDirect(id, 1000 + i * 40, cache) {})
            val preview = assertNotNull(native.cachePreview(id, 1480, cache))
            val font = face("Serif")
            var calls = 0
            lib.beforeRender = { _, speculative ->
                if (speculative) {
                    calls++
                    native.addFont("DejaVu Serif", font)
                }
            }
            preview()
            assertEquals(1, calls)
            assertTrue(native.drawDirect(id, 1600, cache) {})
            assertEquals(15, native.appliedMiB)
        } finally {
            native.release()
        }
    }

    @Test
    fun fontArrivalsRepaintThePausedCueWithoutParsingAgain() = runTest {
        val lib = binding() ?: return@runTest
        val native = NativeAssRenderer(lib, assertNotNull(lib.ass_library_init()), 1000, 8)
        val engine = LibassEngine(native) { _, _ -> error("Unexpected fetch") }
        fun pixels(): List<Int> {
            val frame = assertNotNull(native.render(2000))
            assertTrue(frame.images.isNotEmpty())
            return frame.images.map { it.pixels.contentHashCode() }
        }
        try {
            native.frameSize(1280, 720)
            engine.loadTrack(TrackInput("cue", TrackSource.Text(skeletonAss("DejaVu Serif"))))
            val fallback = pixels()
            assertEquals(fallback, pixels())
            native.addFont("DejaVu Sans", face("Sans"))
            pixels()
            engine.addFontLate("DejaVuSerif.ttf", face("Serif"))
            val final = pixels()
            assertTrue(fallback != final)
            assertEquals(final, pixels())
            assertEquals(1, lib.history.count { it == "parse" }, lib.history.toString())
            assertEquals(1, lib.history.count { it == "init" })
        } finally {
            engine.close()
        }
    }

    @Test
    fun aFontCanArriveDuringDirectCompositionAndRepaintsTheSameTime() {
        val lib = binding() ?: return
        val native = NativeAssRenderer(lib, assertNotNull(lib.ass_library_init()), 1000, 8)
        val worker = Executors.newSingleThreadExecutor()
        val id = Any()
        try {
            native.frameSize(640, 360)
            native.loadTrack(skeletonAss("DejaVu Serif"))
            val serif = face("Serif")
            val sans = face("Sans")
            var pictures = 0
            assertTrue(native.drawDirect(id, 2000) {
                pictures++
                // Another worker must be able to finish the fetch and move on
                // while this frame still owns the native image list.
                worker.submit {
                    native.addFont("DejaVu Sans", sans)
                    native.addFont("DejaVu Serif", serif)
                }.get(3, TimeUnit.SECONDS)
                // addFont has always consumed its input before returning.
                serif.fill(0)
                sans.fill(0)
            })
            assertTrue(native.drawDirect(id, 2000) { pictures++ })
            assertEquals(2, pictures)
            val actual = assertNotNull(native.render(2000)).images.map { it.pixels.contentHashCode() }
            assertTrue(actual.isNotEmpty())
            assertEquals(1, lib.history.count { it == "parse" })
            native.clearFonts()
            native.addFont("DejaVu Sans", face("Sans"))
            native.addFont("DejaVu Serif", face("Serif"))
            assertEquals(actual, assertNotNull(native.render(2000)).images.map { it.pixels.contentHashCode() })
        } finally {
            worker.shutdownNow()
            native.release()
            assertTrue(worker.awaitTermination(5, TimeUnit.SECONDS))
        }
    }

    @Test
    fun directFontHandoffIsBoundedOrderedAndDiscardedOnClearAndRelease() {
        val lib = binding() ?: return
        val native = NativeAssRenderer(lib, assertNotNull(lib.ass_library_init()), 1000, 8)
        val id = Any()
        try {
            native.frameSize(640, 360)
            native.loadTrack(skeletonAss())
            assertTrue(native.drawDirect(id, 2000) {})
            lib.captureOnly = true
            val serif = byteArrayOf(1)
            repeat(8) { native.addFont("first$it", serif) }
            assertTrue(lib.fonts.isEmpty())
            native.addFont("ninth", serif)
            assertEquals(List(8) { "first$it" } + "ninth", lib.fonts)
            assertTrue(native.drawDirect(id, 2000) {})
            native.addFont("pending", serif)
            native.addFont("large", serif.copyOf(2 * 1024 * 1024 + 1))
            assertEquals(listOf("pending", "large"), lib.fonts.takeLast(2))
            assertTrue(native.drawDirect(id, 2000) {})
            native.addFont("cleared", serif)
            native.clearFonts()
            assertTrue(native.drawDirect(id, 2000) {})
            native.addFont("released", serif)
        } finally {
            native.release()
        }
        assertEquals(11, lib.fonts.size)
    }

    @Test
    fun fontStorageOutlivesBothOfItsNativeConsumers() {
        val lib = binding() ?: return
        val native = NativeAssRenderer(lib, assertNotNull(lib.ass_library_init()), 1000, 8)
        try {
            native.frameSize(1280, 720)
            native.addFont("DejaVu Sans", face("Sans"))
            native.loadTrack(skeletonAss("DejaVu Sans"))
            assertTrue(assertNotNull(native.render(2000)).images.isNotEmpty())
            lib.history.clear()
            native.clearFonts()
            assertEquals(listOf("free", "stop", "clear"), lib.history)
            assertTrue(assertNotNull(native.render(2000)).images.isNotEmpty())
        } finally {
            native.release()
        }
    }
}
