// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.subtitles

import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertTrue

private const val OPAQUE_WHITE = 0xffffff00.toInt()
private const val COVERED = -1
private const val PADDED_STRIDE = 4

class AssMaskTest {
	// Two visible bytes in each row. Only the first row carries padding.
	private val mask =
		AssImage(
			x = 0,
			y = 0,
			width = 2,
			height = 2,
			stride = PADDED_STRIDE,
			colour = OPAQUE_WHITE,
			pixels = byteArrayOf(-1, 0, -1, -1, 0, -1),
		)

	@Test
	fun serialAndParallelAcceptAnUnpaddedFinalRowAndEraseTheReusedSlot() =
		runTest {
			val compositor = AssFrameCompositor()
			val expected = intArrayOf(COVERED, 0, 0, COVERED)
			val first = compositor.render(listOf(mask), 2, 2)
			assertContentEquals(expected, first.pixels)
			val second = compositor.renderParallel(listOf(mask), 2, 2)
			assertContentEquals(expected, second.pixels)
			val clear = compositor.renderParallel(emptyList(), 2, 2)
			assertContentEquals(IntArray(4), clear.pixels)
			assertTrue(!clear.changed.isEmpty)
		}

	@Test
	fun clippingKeepsTheLastVisiblePixelOfTheFinalRow() =
		runTest {
			val clipped = listOf(mask.copy(x = -1, y = -1))
			val actual = AssFrameCompositor().renderParallel(clipped, 2, 2)
			assertContentEquals(intArrayOf(COVERED, 0, 0, 0), actual.pixels)
		}

	@Test
	fun invalidGeometryCannotReadIntoTheNextRowOrOverflow() {
		val invalid =
			listOf(
				mask.copy(stride = 1),
				mask.copy(stride = Int.MAX_VALUE),
				mask.copy(pixels = mask.pixels.copyOf(mask.pixels.size - 1)),
				mask.copy(x = Int.MAX_VALUE),
				mask.copy(y = Int.MAX_VALUE),
			)
		for (image in invalid) {
			assertTrue(compositeAssFrame(listOf(image), 2, 2).all { it == 0 })
		}
	}
}
