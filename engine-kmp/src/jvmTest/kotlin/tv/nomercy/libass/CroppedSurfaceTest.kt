// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import tv.nomercy.player.video.subtitles.AssRenderer
import kotlin.test.Test
import kotlin.test.assertEquals

class CroppedSurfaceTest {
	@Test
	fun theCroppedPictureShrinksWithTheMasksAndDisappearsWithTheCrop() {
		val native = nativeRenderer()
		val pictures = mutableListOf<Size>()
		val recorder =
			object : AssRenderer by native {
				override fun pictureSize(
					width: Int,
					height: Int,
				) {
					pictures += Size(width, height)
				}
			}
		val output = FrameOutput(recorder, { throw it }, {}, MaskBudget(limit = 40000))
		val script = fixture("memory/frame-cap.ass")
		val model = Boundaries(script)
		val whole = Surface(screen, 1.0, screen, screen)
		try {
			native.loadTrack(script)
			output.setSurface(whole.copy(picture = Size(320, 240)))
			output.render(1, model, PresentationTime(1000, 0.0, 0))
			assertEquals(listOf(Size(320, 240), Size(240, 180)), pictures)

			output.setSurface(whole)
			output.render(1, model, PresentationTime(1000, 0.0, 0))
			assertEquals(Size(0, 0), pictures.last())
		} finally {
			native.release()
		}
	}
}
