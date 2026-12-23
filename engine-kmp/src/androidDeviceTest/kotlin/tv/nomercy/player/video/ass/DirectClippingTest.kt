// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import org.junit.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

private const val FIRST_CLIPPED_FRAME = 3
private const val LAST_FRAME = 6
private const val LEFT_SAMPLE = 7
private const val LAYERS = 8
private const val SAMPLE_ROW = 120
private const val CLIPPED_TIME_MS = 125L
private const val RIGHT_START = 1886
private const val RIGHT_SAMPLE = 1910

class DirectClippingTest : DirectSurfaceFixture() {
	@Test
	fun fullyClippedMotionClearsBothEdgesAndReportsNoVisibleMask() {
		val renderer = directTestRenderer()
		try {
			renderer.configureStorageFirst()
			renderer.loadTrack(clippedMotion())
			val inputs = AssInputTimes()
			val surface = DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT, true, true).apply { enableReadAhead(inputs) }
			val image = IntArray(SURFACE_WIDTH * SURFACE_HEIGHT)
			for (i in 0..LAST_FRAME) inputs.offer(i * FRAME_INTERVAL_NUMERATOR * MICROS_PER_MILLI / FRAME_INTERVAL_DENOMINATOR)
			for (i in 0..LAST_FRAME) {
				val ms = i * FRAME_INTERVAL_NUMERATOR / FRAME_INTERVAL_DENOMINATOR
				assertTrue(surface.prepare(renderer, ms))
				assertTrue(surface.replayed == (i > 0), "Expected replay after the first frame at $ms")
				surface.preparePackedUpload()
				surface.uploadPacked { x, y, columns, rows, buffer ->
					PackedRegion(x, y, columns, rows).copyInto(image, buffer)
				}
				checkEdges(i, ms, image, surface)
				surface.cachePreview(ms)?.invoke()
			}
			surface.cancelReadAhead()
			val direct = DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT)
			assertTrue(direct.prepare(renderer, 0))
			assertTrue(direct.visible)
			assertTrue(direct.prepare(renderer, CLIPPED_TIME_MS))
			assertFalse(direct.visible)
		} finally {
			renderer.release()
		}
	}

	private fun clippedMotion(): String =
		skeletonAss().substringBefore("Dialogue:") +
			buildString {
				repeat(LAYERS) { i ->
					val x = if (i % 2 == 0) 2 else RIGHT_START
					appendLine(
						"Dialogue: 1,0:00:00.00,0:00:02.00,Skeleton,,0,0,0,," +
							"""{\an7\move($x,100,940,100,0,1000)\bord0\shad0\iclip(m 100 0 l 1800 0 1800 500 100 500)\p1}""" +
							"""m 0 0 l 31 0 31 50 0 50""",
					)
				}
			}

	private fun checkEdges(
		i: Int,
		ms: Long,
		image: IntArray,
		surface: DirectAssSurface,
	) {
		if (i == 0) {
			assertTrue(
				image[SAMPLE_ROW * SURFACE_WIDTH + LEFT_SAMPLE] != 0 && image[SAMPLE_ROW * SURFACE_WIDTH + RIGHT_SAMPLE] != 0,
			)
		}
		if (i >= FIRST_CLIPPED_FRAME) {
			assertTrue(image.all { it == 0 }, "Stale image at $ms")
			assertFalse(surface.visible, "Fully clipped frame marked visible at $ms")
		}
	}
}
