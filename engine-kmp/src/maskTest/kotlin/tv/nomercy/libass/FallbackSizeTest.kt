// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.test.runTest
import tv.nomercy.player.video.ass.newTestRenderer
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull

class FallbackSizeTest {
	private fun resource(path: String) = checkNotNull(javaClass.getResourceAsStream(path)).use { it.readBytes() }

	private val screen = Size(PLAY_RES_X, PLAY_RES_Y)
	private val paused = PresentationTime(PAUSED_MS, 0.0, 0)
	private val source = resource("/fallback-size.ass").decodeToString()

	@Test
	fun aPausedCueUsesTheSelectedSizeBeforeAndAfterFontArrival() =
		runTest {
			withEngine { engine ->
				engine.setFontScale(LARGE)
				engine.loadTrack(TrackInput("size", TrackSource.Text(source)))
				assertEquals(FALLBACK_LARGE, inkHeight(engine, LARGE))
				assertEquals(FALLBACK_SMALL, inkHeight(engine, SMALL))
				assertEquals(FALLBACK_NORMAL, inkHeight(engine, NORMAL))
				assertEquals(FALLBACK_DOUBLE, inkHeight(engine, DOUBLE))
				addAuthoredFace(engine)
				assertEquals(AUTHORED_DOUBLE, inkHeight(engine, DOUBLE))
				assertEquals(AUTHORED_NORMAL, inkHeight(engine, NORMAL))
			}
		}

	@Test
	fun changingOnlyTheAssStyleResizesThePausedCueWithEitherFace() =
		runTest {
			withEngine { engine ->
				val larger = source.replace("DejaVu Sans,48,", "DejaVu Sans,96,")
				engine.loadTrack(TrackInput("original", TrackSource.Text(source)))
				assertEquals(FALLBACK_NORMAL, inkHeight(engine))
				engine.loadTrack(TrackInput("larger", TrackSource.Text(larger)))
				assertEquals(FALLBACK_DOUBLE, inkHeight(engine))
				addAuthoredFace(engine)
				assertEquals(AUTHORED_DOUBLE, inkHeight(engine))
			}
		}

	private suspend fun withEngine(test: suspend (LibassEngine) -> Unit) {
		val engine = LibassEngine(assertNotNull(newTestRenderer())) { _, _ -> error("Unexpected fetch") }
		try {
			engine.setSurface(Surface(screen, 1.0, screen, screen))
			test(engine)
		} finally {
			engine.close()
		}
	}

	private fun addAuthoredFace(engine: LibassEngine) {
		engine.addFontLate("DejaVuSans.ttf", resource("/tv/nomercy/player/video/ass/TestFaceSans.ttf"))
	}

	private suspend fun inkHeight(
		engine: LibassEngine,
		scale: Double? = null,
	): Int {
		if (scale != null) engine.setFontScale(scale)
		val image = assertIs<RenderedFrame.Frame>(engine.render(paused)).images.single()
		// ASS masks include padding. Count only rows covered by the unoutlined H.
		return (0 until image.height).count { row ->
			(0 until image.width).any { col -> image.pixels[row * image.stride + col] != 0.toByte() }
		}
	}

	private companion object {
		const val PLAY_RES_X = 320
		const val PLAY_RES_Y = 180
		const val PAUSED_MS = 1000L
		const val SMALL = 0.75
		const val NORMAL = 1.0
		const val LARGE = 1.5
		const val DOUBLE = 2.0

		// Measured with Roboto Regular and DejaVu Sans at native PlayRes.
		const val FALLBACK_SMALL = 20
		const val FALLBACK_NORMAL = 27
		const val FALLBACK_LARGE = 40
		const val FALLBACK_DOUBLE = 53
		const val AUTHORED_NORMAL = 31
		const val AUTHORED_DOUBLE = 61
	}
}
