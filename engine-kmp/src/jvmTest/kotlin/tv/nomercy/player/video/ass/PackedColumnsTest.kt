// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PackedColumnsTest {
	private val plan = PackedColumns(1080)

	private fun span(
		start: Int,
		end: Int,
	) = (start shl 16) or end

	private fun rectangles(): List<List<Int>> {
		val parts = mutableListOf<List<Int>>()
		plan.forEach { parts.add(listOf(it.left, it.top, it.right, it.bottom)) }
		return parts
	}

	@Test
	fun trimsEachExistingBatchAndIncludesTheOldImage() {
		for (y in 0 until 480) plan.row(y, 1L, span(4, 28), -1)
		plan.reset()
		for (y in 0 until 480) {
			// The first half only clears. The second grows across all columns.
			if (y < 240) {
				plan.row(y, 0, 0, -1)
			} else {
				plan.row(y, 0, span(4, 1024), -1)
			}
		}
		val result = mutableListOf<List<Int>>()
		plan.plan(UploadRect(4, 0, 1024, 480), 262144) { x, y, end, stop -> result.add(listOf(x, y, end, stop)) }
		assertEquals(listOf(listOf(4, 0, 32, 240), listOf(4, 240, 1024, 480)), result)
	}

	@Test
	fun noMissingTilesOrExtraWritesAtEitherStagingSize() {
		val random = kotlin.random.Random(199)
		for (capacity in listOf(65536, 262144)) {
			repeat(160) {
				checkTransfer(random, capacity)
			}
		}
	}

	private fun assertInside(
		bounds: UploadRect,
		part: UploadRect,
		capacity: Int,
	) {
		assertTrue(part.left in bounds.left until part.right && part.right <= bounds.right)
		assertTrue(part.top in bounds.top until part.bottom && part.bottom <= bounds.bottom)
		assertTrue(part.pixels <= capacity)
	}

	private fun checkTransfer(
		random: kotlin.random.Random,
		capacity: Int,
	) {
		val left = random.nextInt(0, 96)
		val right = random.nextInt(544, 1920)
		val top = random.nextInt(0, 48)
		val bottom = random.nextInt(152, 1081)
		val bounds = UploadRect(left, top, right, bottom)
		val area = span(left, right)
		val mask = (1L shl ((right + 31) / 32)) - (1L shl (left / 32))
		val changed = LongArray(bottom) { random.nextLong() and mask }
		for (y in top until bottom) {
			plan.row(y, mask, area, area, changed[y])
		}
		var calls = 0
		var pixels = 0

		fun countBatch(
			x: Int,
			y: Int,
			end: Int,
			stop: Int,
		) {
			calls += 1 + (stop - y - 1) / (capacity / (end - x))
			pixels += (stop - y) * (end - x)
		}
		if (plan.split(bounds)) {
			plan.forEach { countBatch(it.left, it.top, it.right, it.bottom) }
		} else {
			countBatch(left, top, right, bottom)
		}
		plan.reset()
		for (y in top until bottom) plan.row(y, mask, area, area, changed[y])
		plan.plan(bounds, capacity) { x, y, end, stop ->
			assertInside(bounds, UploadRect(x, y, end, stop), capacity)
			calls--
			pixels -= (end - x) * (stop - y)
			val sent = (1L shl ((end + 31) / 32)) - (1L shl (x / 32))
			for (row in y until stop) changed[row] = changed[row] and sent.inv()
		}
		assertTrue(calls >= 0 && pixels >= 0)
		for (y in top until bottom) assertEquals(0L, changed[y])
		plan.reset()
	}

	@Test
	fun cutsEmptyColumnsAndTrimsTheEndsWithoutLosingAnErase() {
		for (y in 0 until 360) {
			val left = y < 160
			plan.row(y, if (left) 1L else 0L, if (left) span(3, 32) else 0, -1)
		}
		plan.reset()
		for (y in 0 until 360) {
			val right = y >= 100
			plan.row(y, if (right) 1L shl 59 else 0L, if (right) span(1890, 1919) else 0, -1)
		}
		assertTrue(plan.split(UploadRect(3, 0, 1919, 360)))
		assertEquals(listOf(listOf(3, 0, 32, 160), listOf(1888, 100, 1919, 360)), rectangles())
	}

	@Test
	fun omitsUnchangedTilesInsideAnOccupiedRowButKeepsTheWholeErase() {
		val all = (1L shl 54) - 1
		val affected = 5L or (3L shl 52)
		val area = span(4, 1720)
		for (y in 0 until 180) plan.row(y, all, area, area, affected)
		assertTrue(plan.split(UploadRect(4, 0, 1720, 180)))
		assertEquals(listOf(listOf(4, 0, 96, 180), listOf(1664, 0, 1720, 180)), rectangles())
		plan.reset()
		for (y in 0 until 180) plan.row(y, 0L, 0, -1)
		assertFalse(plan.split(UploadRect(4, 0, 1720, 180)))
	}

	@Test
	fun limitsSplitsToTheOriginalNumberOfBatches() {
		for (y in 0 until 100) plan.row(y, (1L shl 30) or 257L, span(0, 988), -1)
		assertFalse(plan.split(UploadRect(0, 0, 988, 100)))
		plan.reset()
		for (y in 0 until 100) plan.row(y, 0L, 0, 0)
		assertFalse(plan.split(UploadRect(0, 0, 988, 100)))
	}

	@Test
	fun clipsToTheChangeAndFallsBackForLegacyBounds() {
		for (y in 40 until 440) plan.row(y, 0L, span(7, 1473), -1)
		assertFalse(plan.split(UploadRect(7, 40, 1473, 440)))
		plan.reset()
		for (y in 40 until 440) plan.row(y, 0L, 0, -1)
		plan.reset()
		for (y in 40 until 440) plan.row(y, 1L or (7L shl 7) or (1L shl 42), span(8, 1370), span(243, 1347))
		assertTrue(plan.split(UploadRect(243, 40, 1347, 440)))
		assertEquals(listOf(listOf(243, 40, 320, 440), listOf(1344, 40, 1347, 440)), rectangles())
	}

	@Test
	fun allowsAllThirtyRunsAndDoesNotSplitSmallBlocks() {
		val mask = 0x555555555555555L
		for (y in 0 until 1080) plan.row(y, mask, span(2, 1888), -1)
		assertTrue(plan.split(UploadRect(2, 0, 1888, 1080)))
		assertEquals(30, rectangles().size)
		assertEquals(listOf(1856, 0, 1888, 1080), rectangles().last())
		plan.reset()
		for (y in 0 until 20) plan.row(y, mask, span(2, 1888), -1)
		assertFalse(plan.split(UploadRect(2, 0, 1888, 20)))
	}
}
