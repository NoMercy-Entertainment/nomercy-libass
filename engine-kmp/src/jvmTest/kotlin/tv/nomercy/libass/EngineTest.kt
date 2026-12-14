package tv.nomercy.libass

import kotlinx.coroutines.test.runTest
import tv.nomercy.player.video.ass.AssPlatformContext
import tv.nomercy.player.video.ass.AssRenderers
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNotNull

internal fun renderer(): LibassEngine =
    LibassEngine(assertNotNull(AssRenderers.create(AssPlatformContext()))) { _, _ -> error("Unexpected fetch") }

internal val screen = Size(320, 180)

class EngineTest {
    @Test
    fun boundarySearchSkipsDuplicateEdgesAndRespectsEventFormat() {
        val script = """
            Format: End, Start, Text
            Dialogue: 0:00:02.00,0:00:01.00,Second
            Dialogue: 0:00:01.00,0:00:00.00,First,with comma
        """.trimIndent()
        val index = Boundaries(script)
        assertEquals(2, index.events)
        assertEquals(1000L, index.nextBoundaryAfter(0))
        assertEquals(2000L, index.nextBoundaryAfter(1000))
        assertEquals(null, index.nextBoundaryAfter(2000))
    }

    @Test
    fun fontCacheSurvivesTrackSwitchAndClearsOnClose() = runTest {
        val face = checkNotNull(EngineTest::class.java.getResourceAsStream("/default.ttf")).use { it.readBytes() }
        var reads = 0
        val assets = Assets({ _, _ -> reads++; face }) { throw it }
        val refs = listOf(AssetRef("https://example.test/one.ttf", AssetKind.Font))
        repeat(2) { assertEquals(1, assets.load(refs) { true }.size) }
        assertEquals(1, reads)
        assets.close()
        assets.load(refs) { true }
        assertEquals(2, reads)
    }

    @Test
    fun lifecycle() = runTest {
        val renderer: TrackRenderer = renderer()
        val track = TrackInput("id", TrackSource.Text(fixture("static.ass")))
        val time = PresentationTime(0, 1.0, 0)
        assertIs<RenderedFrame.Empty>(renderer.render(time))
        assertEquals(1, renderer.loadTrack(track).events)
        assertIs<RenderedFrame.Held>(renderer.render(time))
        renderer.setSurface(Surface(screen, 1.0, screen, screen))
        val first = assertIs<RenderedFrame.Frame>(renderer.render(time))
        assertEquals(10000L, first.nextChangeAtMs)
        assertIs<RenderedFrame.Unchanged>(renderer.render(time))
        renderer.setFontScale(1.5)
        assertIs<RenderedFrame.Frame>(renderer.render(time))
        assertIs<RenderedFrame.Empty>(renderer.render(time.copy(mediaTimeMs = 10000)))
        renderer.clearTrack()
        assertIs<RenderedFrame.Empty>(renderer.render(time))
        renderer.close()
        renderer.close()
        val error = assertFailsWith<RendererError> { renderer.loadTrack(track) }
        assertEquals(Failure.ENGINE_CLOSED, error.failure)
    }
}
