// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import tv.nomercy.player.video.subtitles.AssRenderer
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertTrue

/** A cropped video keeps its shape, so its letters must too; a stretched one takes them along. */
class JvmAssPixelAspectTest {
	@Test
	fun lettersKeepTheirShapeOnlyWhenThePixelAspectIsFixed() {
		val renderer: AssRenderer = LibassRequirement.rendererOrSkip() ?: return
		try {
			renderer.loadTrack(skeletonAss())
			renderer.storageSize(VIDEO_WIDTH, HEIGHT)
			val own = textWidth(renderer, VIDEO_WIDTH)
			assertTrue(own > 0, "the script drew nothing")

			val stretched = own * WIDE_WIDTH / VIDEO_WIDTH
			assertNear(stretched, textWidth(renderer, WIDE_WIDTH), "stretched with the picture")

			renderer.pixelAspect(1.0)
			assertNear(own, textWidth(renderer, WIDE_WIDTH), "kept their own shape")

			renderer.pixelAspect(0.0)
			assertNear(stretched, textWidth(renderer, WIDE_WIDTH), "stretched again")
		} finally {
			renderer.release()
		}
	}

	private fun textWidth(
		renderer: AssRenderer,
		frameWidth: Int,
	): Int {
		renderer.frameSize(frameWidth, HEIGHT)
		val images = renderer.render(INSIDE_CUE_MILLIS)?.images.orEmpty()
		return images.maxOf { it.x + it.width } - images.minOf { it.x }
	}

	private fun assertNear(
		expected: Int,
		actual: Int,
		what: String,
	) = assertTrue(abs(expected - actual) <= expected / TOLERANCE, "$what: expected $expected, was $actual")

	private companion object {
		const val VIDEO_WIDTH = 1920
		const val WIDE_WIDTH = 2400
		const val HEIGHT = 1080

		// 5 percent: glyph hinting moves an edge by a pixel, the stretch is 25 percent.
		const val TOLERANCE = 20
	}
}
