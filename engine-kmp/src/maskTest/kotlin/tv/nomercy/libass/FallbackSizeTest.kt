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

	@Test
	fun aPausedCueUsesTheSelectedSizeBeforeAndAfterFontArrival() =
		runTest {
			val engine = LibassEngine(assertNotNull(newTestRenderer())) { _, _ -> error("Unexpected fetch") }
			val screen = Size(320, 180)
			val time = PresentationTime(1000, 0.0, 0)

			suspend fun inkHeight(scale: Double): Int {
				engine.setFontScale(scale)
				val image = assertIs<RenderedFrame.Frame>(engine.render(time)).images.single()
				// ASS masks include padding. Count only rows covered by the unoutlined H.
				return (0 until image.height).count { row ->
					(0 until image.width).any { col -> image.pixels[row * image.stride + col] != 0.toByte() }
				}
			}

			try {
				engine.setSurface(Surface(screen, 1.0, screen, screen))
				engine.setFontScale(1.5)
				engine.loadTrack(TrackInput("size", TrackSource.Text(resource("/fallback-size.ass").decodeToString())))
				// Measured with the original Roboto Regular at ASS size 48 and native PlayRes.
				assertEquals(40, inkHeight(1.5))
				assertEquals(20, inkHeight(0.75))
				assertEquals(27, inkHeight(1.0))
				assertEquals(53, inkHeight(2.0))
				engine.addFontLate("DejaVuSans.ttf", resource("/tv/nomercy/player/video/ass/TestFaceSans.ttf"))
				// The authored face uses its own metrics, with the same viewer setting.
				assertEquals(61, inkHeight(2.0))
				assertEquals(31, inkHeight(1.0))
			} finally {
				engine.close()
			}
		}
}
