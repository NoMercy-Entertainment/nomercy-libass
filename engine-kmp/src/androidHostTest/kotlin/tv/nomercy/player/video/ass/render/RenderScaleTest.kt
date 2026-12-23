// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass.render

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

// What a device is allowed to rasterize subtitles at.
class RenderScaleTest {
	@Test
	fun aTelevisionBoxDrawsA1080pSurfaceAt720p() {
		// The case the tier exists for. Two thirds on each axis is four ninths
		// of the pixels, which is the difference between a subtitle overlay that
		// fits beside the video frame and one that does not.
		val scale: Double = renderScaleFor(HD_WIDTH, HD_HEIGHT, MemoryTier.LOW)

		assertEquals(TV_HEIGHT / HD_HEIGHT.toDouble(), scale, SCALE_TOLERANCE)
	}

	@Test
	fun aDeviceWithRoomDrawsAtFullSize() {
		assertEquals(1.0, renderScaleFor(HD_WIDTH, HD_HEIGHT, MemoryTier.HIGH))
	}

	@Test
	fun theSurfaceKeepsItsShape() {
		// One factor for both axes. Clamping width and height separately makes
		// an ultrawide surface render its subtitles squashed, which is worse
		// than rendering them small.
		val ultrawide: Double = renderScaleFor(WIDE_WIDTH, WIDE_HEIGHT, MemoryTier.LOW)
		val renderedWidth: Int = (WIDE_WIDTH * ultrawide).toInt()
		val renderedHeight: Int = (WIDE_HEIGHT * ultrawide).toInt()

		assertEquals(
			WIDE_WIDTH.toDouble() / WIDE_HEIGHT.toDouble(),
			renderedWidth.toDouble() / renderedHeight,
			ASPECT_TOLERANCE,
			"the overlay came out a different shape from the surface",
		)
	}

	@Test
	fun aSurfaceSmallerThanTheCeilingIsNotEnlarged() {
		// Rendering above the surface costs memory to produce detail that is
		// then thrown away on the way down, and memory is the whole problem.
		assertEquals(1.0, renderScaleFor(SMALL_WIDTH, SMALL_HEIGHT, MemoryTier.LOW))
	}

	@Test
	fun everyTierStaysInsideItsOwnCeiling() {
		for (tier in MemoryTier.entries) {
			val scale: Double = renderScaleFor(UHD_WIDTH, UHD_HEIGHT, tier)

			assertTrue((UHD_WIDTH * scale) <= tier.maxRenderWidth + 1, "$tier rendered too wide")
			assertTrue((UHD_HEIGHT * scale) <= tier.maxRenderHeight + 1, "$tier rendered too tall")
		}
	}

	@Test
	fun aPortraitSurfaceIsClampedByItsHeight() {
		// A phone held upright. Width is already inside the ceiling and height
		// is nowhere near it, so a clamp that only looked at width would render
		// a 1920-tall overlay on a device that cannot hold one.
		val scale: Double = renderScaleFor(HD_HEIGHT, HD_WIDTH, MemoryTier.LOW)

		assertEquals(TV_HEIGHT / HD_WIDTH.toDouble(), scale, SCALE_TOLERANCE)
		assertTrue((HD_WIDTH * scale) <= MemoryTier.LOW.maxRenderHeight + 1)
	}

	@Test
	fun aSurfaceWithNoSizeYetIsLeftAlone() {
		// Android can report either dimension before the other.
		assertEquals(1.0, renderScaleFor(0, 0, MemoryTier.LOW))
		assertEquals(1.0, renderScaleFor(HD_WIDTH, 0, MemoryTier.LOW))
		assertEquals(1.0, renderScaleFor(0, HD_WIDTH, MemoryTier.LOW))
	}

	private companion object {
		const val SMALL_WIDTH = 640
		const val SMALL_HEIGHT = 360
		const val TV_HEIGHT = 720.0
		const val HD_WIDTH = 1_920
		const val HD_HEIGHT = 1_080
		const val WIDE_WIDTH = 3_440
		const val WIDE_HEIGHT = 1_440
		const val UHD_WIDTH = 3_840
		const val UHD_HEIGHT = 2_160
		const val SCALE_TOLERANCE = 0.0001
		const val ASPECT_TOLERANCE = 0.01
	}
}
