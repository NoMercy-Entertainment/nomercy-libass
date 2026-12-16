package tv.nomercy.player.video.ass

import com.sun.jna.Native
import com.sun.jna.Pointer
import kotlinx.coroutines.test.runTest
import tv.nomercy.libass.LibassEngine
import tv.nomercy.libass.TrackInput
import tv.nomercy.libass.TrackSource
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class FontArrivalTest {
    private class Calls(private val lib: LibAss) : LibAss by lib {
        val history = mutableListOf<String>()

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
