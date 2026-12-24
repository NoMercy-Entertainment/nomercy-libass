// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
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
import kotlin.test.assertTrue

internal fun nativeRenderer() = assertNotNull(AssRenderers.create(AssPlatformContext()))

internal fun renderer(): LibassEngine = LibassEngine(nativeRenderer()) { _, _ -> error("Unexpected fetch") }

private const val STATIC_SCRIPT = "static.ass"
private const val FALLBACK_FACE = "Roboto"
private const val PAUSED_MANIFEST = "https://example.test/fonts.json?group=season/1"
private const val FONT_PATH = "/face.ttf"
private const val REGULAR_FACE = "Marker SD"
private const val REGULAR_FONT = "regular.ttf"
private const val ITALIC_FONT = "italic.ttf"

class EngineTest {
	@Test
	fun metadataUsesOriginalUtf8BytesWithMixedLineEndings() =
		runTest {
			val lines =
				listOf("[Script Info]", "Title: \u65e5\u672c", "[Events]", "Dialogue: 0,0:00:01.00,0:00:02.00,sample")
			val bytes = ("\uFEFF" + lines[0] + "\r\n" + lines[1] + "\r" + lines[2] + "\n" + lines[3]).encodeToByteArray()
			val assets = Assets({ _, _ -> bytes }) { throw it }
			assets.resolve(TrackInput("id", TrackSource.Url("/test.ass"))) { original ->
				assertSame(bytes, original)
				assertEquals(lines, original.assLines().map { it.removePrefix("\uFEFF") }.toList())
				assertEquals(1000L, Boundaries(original.assLines()).nextBoundaryAfter(0))
			}
		}

	@Test
	fun exhaustionFailsTheTrackAndAllowsAnExplicitReplacement() =
		runTest {
			val engine =
				LibassEngine(nativeRenderer()) { _, _ ->
					throw OutOfMemoryError("test")
				}
			try {
				val error =
					assertFailsWith<RendererError> {
						engine.loadTrack(TrackInput("large", TrackSource.Url("/large.ass")))
					}
				assertEquals(Failure.ENGINE_OUT_OF_MEMORY, error.failure)
				assertEquals(RendererState.Failed, engine.state())
				engine.loadTrack(TrackInput("small", TrackSource.Text(fixture(STATIC_SCRIPT))))
				assertEquals(RendererState.Ready, engine.state())
			} finally {
				engine.close()
			}
		}

	@Test
	fun missingDialogueUsesAnAvailableFaceOfTheSameStyle() {
		val fallback = FallbackFamily()
		fallback.select("Style: Signs,Courier New,18\nStyle: Default,Noto Serif,24")
		assertEquals(FALLBACK_FACE, fallback.family(FALLBACK_FACE))
		fallback.add("Cousine")
		fallback.add("Gelasio")
		assertEquals("Gelasio", fallback.family(FALLBACK_FACE))
		fallback.select("Style: Default,Consolas,24")
		assertEquals("Cousine", fallback.family(FALLBACK_FACE))
		fallback.clear()
		assertEquals(FALLBACK_FACE, fallback.family(FALLBACK_FACE))
	}

	@Test
	fun boundarySearchSkipsDuplicateEdgesAndRespectsEventFormat() {
		val script =
			"""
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
	fun directFilesSurviveAnUnreadableManifest() =
		runTest {
			val fonts = FontSources("/fonts.json", listOf(FONT_PATH, FONT_PATH))
			val track = TrackInput("id", TrackSource.Text("[V4+ Styles]\nStyle: Default,Named,20"), fonts)
			val answers = listOf<() -> ByteArray>({ error("offline") }, { "not json".encodeToByteArray() })
			for (answer in answers) {
				val reported = mutableListOf<Failure>()
				val assets = Assets({ _, _ -> answer() }) { reported += it.failure }
				assertEquals(listOf(AssetRef(FONT_PATH, AssetKind.Font)), assets.resolve(track).refs)
				assertEquals(listOf(Failure.FONT_MANIFEST_INVALID), reported)
			}
		}

	@OptIn(ExperimentalCoroutinesApi::class)
	@Test
	fun aSilentManifestHoldsDirectFilesOnlyUntilTheFontLimit() =
		runTest {
			val fonts = FontSources("/fonts.json", listOf(FONT_PATH))
			val track = TrackInput("id", TrackSource.Text("[V4+ Styles]\nStyle: Default,Named,20"), fonts)
			val assets = Assets({ _, _ -> awaitCancellation() }) { throw it }

			assertEquals(listOf(AssetRef(FONT_PATH, AssetKind.Font)), assets.resolve(track).refs)
			assertEquals(Defaults.MAX_FONT_WAIT_MS.toLong(), testScheduler.currentTime)
		}

	@Test
	fun aFamilyAliasDoesNotSuppressTheRegularFace() =
		runTest {
			val regular = fontWithNames(REGULAR_FACE, REGULAR_FACE)
			val italic = fontWithNames("Marker SD Italic", REGULAR_FACE)
			val fonts =
				mapOf(
					REGULAR_FONT to regular,
					ITALIC_FONT to italic,
					"copy.ttf" to regular.copyOf(),
					"padded.ttf" to (regular + byteArrayOf(0, 0)),
				)
			val assets = Assets({ url, _ -> fonts.getValue(url) }) { throw it }
			for (order in listOf(listOf(ITALIC_FONT, REGULAR_FONT), listOf(REGULAR_FONT, ITALIC_FONT))) {
				val refs = (order + "copy.ttf" + "padded.ttf").map { AssetRef(it, AssetKind.Font) }
				val sent = mutableListOf<String>()
				val loaded = assets.load(refs, attach = { name, _ -> sent += name }) { true }
				assertEquals(order, assets.files)
				assertEquals(listOf(REGULAR_FACE, "Marker SD Italic"), sent.sorted())
				assertEquals(order.map(fonts::getValue), loaded.map { it.second })
			}
		}

	@Test
	fun fontCacheSurvivesTrackSwitchAndClearsOnClose() =
		runTest {
			val face = checkNotNull(EngineTest::class.java.getResourceAsStream("/default.ttf")).use { it.readBytes() }
			var reads = 0
			val assets =
				Assets({ _, _ ->
					reads++
					face
				}) { throw it }
			val refs = listOf(AssetRef("https://example.test/one.ttf", AssetKind.Font))
			repeat(2) { assertEquals(1, assets.load(refs) { true }.size) }
			assertEquals(1, reads)
			assets.close()
			assets.load(refs) { true }
			assertEquals(2, reads)
		}

	@Test
	fun rendersWhileTheManifestIsBlockedAndRedrawsThePausedCue() = checkPausedCue("""["one.ttf"]""")

	@Test
	fun redrawsThePausedCueWithTheMatchingFaceDespiteANameCollision() =
		checkPausedCue("""[{"file":"one.ttf","family":["Display"]},{"file":"other/one.ttf","family":["Other"]}]""")

	private fun pausedRenderer(
		release: CompletableDeferred<Unit>,
		manifest: String,
	): LibassEngine {
		val face = checkNotNull(EngineTest::class.java.getResourceAsStream("/default.ttf")).use { it.readBytes() }
		return LibassEngine(nativeRenderer()) { url, _ ->
			when (url) {
				"sub.ass" -> fixture(STATIC_SCRIPT).replace(FALLBACK_FACE, "Display").encodeToByteArray()
				PAUSED_MANIFEST -> {
					release.await()
					manifest.encodeToByteArray()
				}
				"https://example.test/one.ttf" -> face
				else -> error(url)
			}
		}
	}

	@OptIn(ExperimentalCoroutinesApi::class)
	private fun checkPausedCue(manifest: String) =
		runTest {
			val release = CompletableDeferred<Unit>()
			val renderer = pausedRenderer(release, manifest)
			renderer.setSurface(Surface(screen, 1.0, screen, screen))
			val time = PresentationTime(1000, 0.0, 0)
			val pending =
				async {
					renderer.loadTrack(
						TrackInput("id", TrackSource.Url("sub.ass"), FontSources(PAUSED_MANIFEST)),
					)
				}
			testScheduler.runCurrent()
			assertEquals(RendererState.Ready, renderer.state())
			val warnings = mutableListOf<Failure>()
			renderer.on { warnings += it.failure }
			val fallback = assertIs<RenderedFrame.Frame>(renderer.render(time))
			assertTrue(fallback.images.isNotEmpty())
			testScheduler.advanceTimeBy(Defaults.MAX_FONT_WAIT_MS.toLong())
			testScheduler.runCurrent()
			assertEquals(listOf(Failure.FONT_LATE), warnings)
			assertIs<RenderedFrame.Unchanged>(renderer.render(time))
			release.complete(Unit)
			assertEquals(1, pending.await().fontsNow)
			val updated = assertIs<RenderedFrame.Frame>(renderer.render(time))
			assertEquals(fallback.generation + 1, updated.generation)
			assertTrue(updated.images.isNotEmpty())
			assertEquals(listOf(Failure.FONT_LATE), warnings)
			renderer.close()
		}

	@Test
	fun lifecycle() =
		runTest {
			val renderer: TrackRenderer = renderer()
			val track = TrackInput("id", TrackSource.Text(fixture(STATIC_SCRIPT)))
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
