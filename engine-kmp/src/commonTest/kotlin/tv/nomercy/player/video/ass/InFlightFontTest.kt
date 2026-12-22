package tv.nomercy.player.video.ass

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import tv.nomercy.libass.FontSources
import tv.nomercy.libass.LibassEngine
import tv.nomercy.libass.RendererError
import tv.nomercy.libass.TrackInput
import tv.nomercy.libass.TrackSource
import tv.nomercy.player.video.subtitles.AssFrame
import tv.nomercy.player.video.subtitles.AssRenderer
import tv.nomercy.player.video.subtitles.AssSize
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class InFlightFontTest {
    private class Sink : AssRenderer {
        val faces = mutableListOf<String>()
        var parses = 0
        override fun addFont(name: String, data: ByteArray) { faces += name }
        override fun clearFonts() = faces.clear()
        override fun loadTrack(assContent: String) { if (assContent.isNotEmpty()) parses++ }
        override fun storageSize(width: Int, height: Int) = Unit
        override fun storageSize(): AssSize? = null
        override fun frameSize(width: Int, height: Int) = Unit
        override fun render(timeMillis: Long): AssFrame? = null
        override fun release() = Unit
    }

    @Test
    fun lateFontsSurviveBothFetchesAndOnlyBelongToTheirOwnTrack() = runTest {
        val sink = Sink()
        val script = CompletableDeferred<ByteArray>()
        val font = CompletableDeferred<ByteArray>()
        val engine = LibassEngine(sink) { url, _ -> if (url == "cue") script.await() else font.await() }
        val track = TrackInput("cue", TrackSource.Url("cue"), FontSources(urls = listOf("third.ttf")))
        val load = async { engine.loadTrack(track) }
        testScheduler.runCurrent()
        engine.addFontLate("first.ttf", byteArrayOf(1))
        script.complete(skeletonAss().encodeToByteArray())
        testScheduler.runCurrent()
        assertEquals(1, sink.parses)
        assertEquals(listOf("first"), sink.faces)
        engine.addFontLate("second.ttf", byteArrayOf(2))
        font.complete(fontWithNames("Third", "Third"))
        assertEquals(3, load.await().fontsNow)
        assertEquals(listOf("first.ttf", "second.ttf", "third.ttf"), engine.loadedFonts)
        assertEquals(3, engine.stats().fonts)
        assertEquals(3, sink.faces.size)
        assertEquals(1, sink.parses)
        engine.loadTrack(TrackInput("next", TrackSource.Text(skeletonAss())))
        assertTrue(sink.faces.isEmpty())
        assertTrue(engine.loadedFonts.isEmpty())
        engine.close()
    }

    @Test
    fun rejectedSubtitleReleasesFontsRegisteredDuringDownload() = runTest {
        val sink = Sink()
        val script = CompletableDeferred<ByteArray>()
        val engine = LibassEngine(sink) { _, _ -> script.await() }
        val load = async {
            assertFailsWith<RendererError> { engine.loadTrack(TrackInput("cue", TrackSource.Url("cue"))) }
        }
        testScheduler.runCurrent()
        engine.addFontLate("first.ttf", byteArrayOf(1))
        assertEquals(1, sink.faces.size)
        script.complete("invalid".encodeToByteArray())
        load.await()
        assertTrue(sink.faces.isEmpty())
        assertTrue(engine.loadedFonts.isEmpty())
        assertEquals(0, engine.stats().fonts)
        assertEquals(0, sink.parses)
        engine.close()
    }
}
