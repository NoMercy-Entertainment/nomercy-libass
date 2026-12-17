package tv.nomercy.libass

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import tv.nomercy.player.video.ass.AssPlatformContext
import tv.nomercy.player.video.ass.AssRenderers
import tv.nomercy.player.video.ass.FallbackFamily
import tv.nomercy.player.video.ass.fontWithNames
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertSame

internal fun renderer(): LibassEngine =
    LibassEngine(assertNotNull(AssRenderers.create(AssPlatformContext()))) { _, _ -> error("Unexpected fetch") }

internal val screen = Size(320, 180)

class EngineTest {
    @Test
    fun metadataUsesOriginalUtf8BytesWithMixedLineEndings() = runTest {
        val lines = listOf("[Script Info]", "Title: \u65e5\u672c", "[Events]", "Dialogue: 0,0:00:01.00,0:00:02.00,sample")
        val bytes = ("\uFEFF" + lines[0] + "\r\n" + lines[1] + "\r" + lines[2] + "\n" + lines[3]).encodeToByteArray()
        val assets = Assets({ _, _ -> bytes }) { throw it }
        assets.resolve(TrackInput("id", TrackSource.Url("/test.ass"))) { original ->
            assertSame(bytes, original)
            assertEquals(lines, original.assLines().map { it.removePrefix("\uFEFF") }.toList())
            assertEquals(1000L, Boundaries(original.assLines()).nextBoundaryAfter(0))
        }
    }

    @Test
    fun exhaustionFailsTheTrackAndAllowsAnExplicitReplacement() = runTest {
        val engine = LibassEngine(assertNotNull(AssRenderers.create(AssPlatformContext()))) { _, _ ->
            throw OutOfMemoryError("test")
        }
        try {
            val error = assertFailsWith<RendererError> {
                engine.loadTrack(TrackInput("large", TrackSource.Url("/large.ass")))
            }
            assertEquals(Failure.ENGINE_OUT_OF_MEMORY, error.failure)
            assertEquals(RendererState.Failed, engine.state())
            engine.loadTrack(TrackInput("small", TrackSource.Text(fixture("static.ass"))))
            assertEquals(RendererState.Ready, engine.state())
        } finally {
            engine.close()
        }
    }

	@Test
	fun missingDialogueUsesAnAvailableFaceOfTheSameStyle() {
		val fallback = FallbackFamily()
		fallback.select("Style: Signs,Courier New,18\nStyle: Default,Noto Serif,24")
		assertEquals("Roboto", fallback.family("Roboto"))
		fallback.add("Cousine")
		fallback.add("Gelasio")
		assertEquals("Gelasio", fallback.family("Roboto"))
		fallback.select("Style: Default,Consolas,24")
		assertEquals("Cousine", fallback.family("Roboto"))
		fallback.clear()
		assertEquals("Roboto", fallback.family("Roboto"))
	}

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
	fun embeddedFilesSupersedeTheManifest() = runTest {
		val assets = Assets({ _, _ -> error("Unexpected fetch") }) { throw it }
		val fonts = FontSources("/fonts.json", listOf("/face.ttf", "/face.ttf"))
		val track = TrackInput("id", TrackSource.Text("[Script Info]"), fonts)
		assertEquals(listOf(AssetRef("/face.ttf", AssetKind.Font)), assets.resolve(track).refs)
	}

    @Test
    fun aFamilyAliasDoesNotSuppressTheRegularFace() = runTest {
        val regular = fontWithNames("Marker SD", "Marker SD")
        val italic = fontWithNames("Marker SD Italic", "Marker SD")
        val fonts = mapOf("regular.ttf" to regular, "italic.ttf" to italic, "copy.ttf" to regular.copyOf())
        val assets = Assets({ url, _ -> fonts.getValue(url) }) { throw it }
        for (order in listOf(listOf("italic.ttf", "regular.ttf"), listOf("regular.ttf", "italic.ttf"))) {
            val refs = (order + "copy.ttf").map { AssetRef(it, AssetKind.Font) }
            val sent = mutableListOf<String>()
            val loaded = assets.load(refs, attach = { name, _ -> sent += name }) { true }
            assertEquals(order, assets.files)
            assertEquals(listOf("Marker SD", "Marker SD Italic"), sent.sorted())
            assertEquals(order.map(fonts::getValue), loaded.map { it.second })
        }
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
    fun rendersWhileTheManifestIsBlockedAndRedrawsThePausedCue() = runTest {
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val face = checkNotNull(EngineTest::class.java.getResourceAsStream("/default.ttf")).use { it.readBytes() }
        val renderer = LibassEngine(assertNotNull(AssRenderers.create(AssPlatformContext()))) { url, _ ->
            when (url) {
                "sub.ass" -> fixture("static.ass").replace("Roboto", "Display").encodeToByteArray()
                "https://example.test/fonts.json" -> {
                    started.complete(Unit)
                    release.await()
                    """["one.ttf"]""".encodeToByteArray()
                }
                "https://example.test/one.ttf" -> face
                else -> error(url)
            }
        }
        renderer.setSurface(Surface(screen, 1.0, screen, screen))
        val time = PresentationTime(1000, 0.0, 0)
        val pending = async {
            renderer.loadTrack(TrackInput("id", TrackSource.Url("sub.ass"), FontSources("https://example.test/fonts.json")))
        }
        started.await()
        assertEquals(RendererState.Ready, renderer.state())
        val fallback = assertIs<RenderedFrame.Frame>(renderer.render(time))
        release.complete(Unit)
        assertEquals(1, pending.await().fontsNow)
        val updated = assertIs<RenderedFrame.Frame>(renderer.render(time))
        assertEquals(fallback.generation + 1, updated.generation)
        renderer.close()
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
