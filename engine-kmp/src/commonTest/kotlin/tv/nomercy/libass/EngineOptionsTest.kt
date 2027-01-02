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
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import tv.nomercy.libass.fontWithNames
import tv.nomercy.libass.fonts.RecordingRenderer
import tv.nomercy.libass.skeletonAss
import kotlin.test.Test
import kotlin.test.assertEquals

/** Each test changes one setting and sees a result the default does not give. */
@OptIn(ExperimentalCoroutinesApi::class)
class EngineOptionsTest {
	private val direct = TrackInput("id", TrackSource.Text(skeletonAss()), FontSources(urls = listOf("face.ttf")))
	private val ordered =
		"""
		[Script Info]
		ScriptType: v4.00+
		[V4+ Styles]
		Style: Opening,Intro,28
		Style: Line,Dialogue,28
		Style: Sign,Signs,28
		Style: Ending,Credits,28
		[Events]
		Format: Style, End, Start, Text
		Dialogue: Opening,0:00:05.00,0:00:00.00,Opening
		Dialogue: Line,0:00:20.00,0:00:10.00,Hi
		Dialogue: Sign,0:01:02.00,0:01:00.00,Shop
		Dialogue: Ending,0:03:04.00,0:03:00.00,Ending
		""".trimIndent()

	@Test
	fun maxFontBytesRejectsALargerFont() =
		runTest {
			val failures = mutableListOf<Failure>()
			val face = fontWithNames("Family", "Family")
			val engine = engine(GovernorOptions(maxFontBytes = face.size - 1)) { face }
			engine.on { failures += it.failure }
			assertEquals(0, engine.loadTrack(direct).fontsNow)
			assertEquals(listOf(Failure.FONT_UNREADABLE), failures)
			engine.close()
		}

	@Test
	fun maxFontWaitMsMovesTheLateWarning() =
		runTest {
			val options = options(GovernorOptions(maxFontWaitMs = WAIT))
			assertEquals(listOf(Failure.FONT_LATE), failuresAfter(WAIT, options))
		}

	@Test
	fun fontTimingWinsOverTheGovernor() =
		runTest {
			val options = LibassEngineOptions(GovernorOptions(maxFontWaitMs = 60_000), FontTimingOptions(maxFontWaitMs = WAIT))
			assertEquals(listOf(Failure.FONT_LATE), failuresAfter(WAIT, options))
		}

	@Test
	fun maxFontWaitMsLimitsHowLongASilentManifestHoldsDirectFiles() =
		runTest {
			val fonts = FontSources("fonts.json", listOf("face.ttf"))
			val engine =
				LibassEngine(RecordingRenderer(), options = options(GovernorOptions(maxFontWaitMs = WAIT))) { url, _ ->
					if (url == "fonts.json") awaitCancellation()
					fontWithNames("Family", "Family")
				}
			engine.loadTrack(direct.copy(fonts = fonts))
			assertEquals(WAIT.toLong(), testScheduler.currentTime)
			engine.close()
		}

	@Test
	fun blockingWindowMsDecidesWhichCuesLoadBeforeAnUnlistedFile() =
		runTest {
			assertEquals(
				// SUBS-23: the ending lies past the prefetch lead, so its font waits.
				listOf("Intro", "Unlisted", "Dialogue", "Signs"),
				downloads(GovernorOptions(blockingWindowMs = 5000)),
			)
		}

	@Test
	fun prefetchLeadMsDecidesWhichLaterCuesWait() =
		runTest {
			assertEquals(
				listOf("Intro", "Unlisted", "Dialogue"),
				downloads(GovernorOptions(blockingWindowMs = 5000, prefetchLeadMs = 30_000)),
			)
		}

	@Test
	fun maxFrameMaskBytesShrinksTheRaster() =
		runTest {
			assertEquals(Size(75, 75), rasterAt(GovernorOptions(maxFrameMaskBytes = 7000)))
		}

	@Test
	fun reducedSizePercentSetsTheFirstStep() =
		runTest {
			val limits = GovernorOptions(maxFrameMaskBytes = 7000, reducedSizePercent = 60)
			assertEquals(Size(60, 60), rasterAt(limits))
		}

	@Test
	fun minimumSizePercentSetsTheLastStep() =
		runTest {
			val limits = GovernorOptions(maxFrameMaskBytes = 2000, minimumSizePercent = 40)
			assertEquals(Size(40, 40), rasterAt(limits))
		}

	@Test
	fun stepUpWindowMsDecidesWhenTheRasterRecovers() =
		runTest {
			val native = SizedMasks()
			val engine = shrunk(native, GovernorOptions(maxFrameMaskBytes = 7000, stepUpWindowMs = 0))
			val reduced = engine.render(PresentationTime(2000, 0.0, 1))
			assertEquals(Size(75, 75), (reduced as RenderedFrame.Frame).rasterSize)
			native.scale = 0
			val next = engine.render(PresentationTime(2000, 0.0, 2))
			assertEquals(null, (next as RenderedFrame.Frame).rasterSize)
			engine.close()
		}

	@Test
	fun minSurfacePxAllowsASmallerSurface() =
		runTest {
			val engine = engine(GovernorOptions(minSurfacePx = 8)) { error("Unexpected fetch") }
			val size = Size(10, 10)
			engine.setSurface(Surface(size, 1.0, size, size))
			engine.loadTrack(direct.copy(fonts = FontSources()))
			assertEquals(null, (engine.render(PresentationTime(2000, 0.0, 0)) as? RenderedFrame.Held)?.reason)
			engine.close()
		}

	@Test
	fun scheduleToleranceMsAllowsAnEarlierDraw() =
		runTest {
			val engine = shrunk(SizedMasks(), GovernorOptions(scheduleToleranceMs = 50))
			engine.setTargetFps(10.0)
			engine.render(PresentationTime(2000, 1.0, 0))
			val early = engine.render(PresentationTime(2060, 1.0, 0))
			assertEquals(RenderedFrame.Frame::class, early::class)
			engine.close()
		}

	@Test
	fun fallbackFontsAreLoadedWithEveryTrack() =
		runTest {
			val calls = mutableListOf<String>()
			val options = LibassEngineOptions(fallbackFonts = listOf("/narrow.ttf"))
			val engine =
				LibassEngine(RecordingRenderer(), options = options) { url, _ ->
					calls += url
					fontWithNames("Narrow", "Narrow")
				}
			engine.loadTrack(direct.copy(fonts = FontSources()))
			assertEquals(listOf("/narrow.ttf"), calls)
			engine.close()
		}

	private fun options(limits: GovernorOptions) = LibassEngineOptions(limits)

	private fun engine(
		limits: GovernorOptions,
		fetch: suspend () -> ByteArray,
	) = LibassEngine(RecordingRenderer(), options = options(limits)) { _, _ -> fetch() }

	private suspend fun TestScope.failuresAfter(
		wait: Int,
		options: LibassEngineOptions,
	): List<Failure> {
		val font = CompletableDeferred<ByteArray>()
		val failures = mutableListOf<Failure>()
		val engine = LibassEngine(RecordingRenderer(), options = options) { _, _ -> font.await() }
		engine.on { failures += it.failure }
		val load = async { engine.loadTrack(direct) }
		testScheduler.advanceTimeBy(wait.toLong())
		testScheduler.runCurrent()
		val seen = failures.toList()
		font.complete(fontWithNames("Family", "Family"))
		load.await()
		engine.close()
		return seen
	}

	private suspend fun downloads(limits: GovernorOptions): List<String> {
		val calls = mutableListOf<String>()
		val listed = listOf("Credits", "Signs", "Dialogue", "Intro")
		val engine =
			LibassEngine(RecordingRenderer(), options = options(limits)) { url, _ ->
				if (url == "/fonts.json") {
					listed.joinToString(",", "[", "]") { """{"file":"$it.ttf","family":["$it"]}""" }.encodeToByteArray()
				} else {
					val file = url.substringAfterLast('/').substringBefore('.')
					calls += file
					fontWithNames(file, file)
				}
			}
		val urls = (listed + "Unlisted").map { "/$it.ttf" }
		engine.loadTrack(TrackInput("id", TrackSource.Text(ordered), FontSources("/fonts.json", urls)))
		engine.close()
		return calls
	}

	private suspend fun shrunk(
		native: SizedMasks,
		limits: GovernorOptions,
	): LibassEngine {
		val engine = LibassEngine(native, options = options(limits)) { _, _ -> error("Unexpected fetch") }
		val size = Size(100, 100)
		engine.setSurface(Surface(size, 1.0, size, size))
		engine.loadTrack(TrackInput("id", TrackSource.Text(skeletonAss())))
		engine.render(PresentationTime(2000, 0.0, 0))
		return engine
	}

	private suspend fun rasterAt(limits: GovernorOptions): Size? {
		val native = SizedMasks()
		val engine = shrunk(native, limits)
		val frame = engine.render(PresentationTime(2000, 0.0, 1)) as? RenderedFrame.Frame
		engine.close()
		return frame?.rasterSize
	}

	private companion object {
		const val WAIT: Int = 100
	}
}
