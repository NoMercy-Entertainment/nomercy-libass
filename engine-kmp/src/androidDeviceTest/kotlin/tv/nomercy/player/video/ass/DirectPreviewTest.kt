// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import org.junit.Test
import kotlin.test.assertTrue

private const val MAX_CALLS = 3
private const val CORNER_ROW = 50
private const val CORNER_X = 90
private const val LEFT_X = 100
private const val STEM_ROW = 120
private const val TOP_ROW = 180
private const val LOWER_X = 330
private const val MIDDLE_ROW = 450
private const val MIDDLE_X = 550
private const val BASE_ROW = 580
private const val LOWER_ROW = 720
private const val BOTTOM_ROW = 760
private const val RIGHT_X = 980
private const val BOTTOM_X = 1000
private const val BOTH_COPIES = 76024
private const val SECOND_COPY = 100000
private const val PADDED_SECOND_COPY = 104000
private const val FIRST_AND_THIRD = 208000
private const val BLOCK_CAPACITY = 262144
private const val PIXEL_LIMIT = 480000
private const val AFTER_ERASE_MS = 2400L

class DirectPreviewTest : DirectSurfaceFixture() {
	private fun withDrawing(
		script: String,
		check: (NativeAssRenderer, DirectAssSurface, IntArray) -> Unit,
	) {
		val renderer = directTestRenderer()
		try {
			renderer.configureStorageFirst()
			renderer.loadTrack(skeletonAss().substringBefore("Dialogue:") + script)
			val surface = DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT, true, true).apply { enableReadAhead() }
			check(renderer, surface, IntArray(SURFACE_WIDTH * SURFACE_HEIGHT))
		} finally {
			renderer.release()
		}
	}

	@Test
	fun aWideBaseBelowANarrowStemUsesTheSameBatchesForDrawAndErase() {
		withDrawing(
			"Dialogue: 1,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,," +
				"""{\an7\pos(80,40)\bord0\shad0\p1}m 0 0 l 80 0 80 450 1000 450 1000 600 0 600""",
		) { renderer, surface, image ->
			for (ms in listOf(0L, VISIBLE_MS, AFTER_ERASE_MS, VISIBLE_MS, TWO_AND_HALF_SECONDS_MS)) {
				assertTrue(surface.prepare(renderer, ms))
				if (ms < TWO_AND_HALF_SECONDS_MS) surface.preparePackedUpload()

				val (calls, pixels) = surface.uploadStem(image)
				if (ms == 0L) continue
				assertTrue(calls in 1..MAX_CALLS && pixels < PIXEL_LIMIT, "At $ms ms sent $pixels pixels in $calls calls")
				if (ms == VISIBLE_MS) {
					assertTrue(image[STEM_ROW * SURFACE_WIDTH + LEFT_X] != 0 && image[BASE_ROW * SURFACE_WIDTH + RIGHT_X] != 0)
					assertTrue(image[STEM_ROW * SURFACE_WIDTH + RIGHT_X] == 0)
				} else {
					assertTrue(image.all { it == 0 }, "Stale pixels after erase at $ms")
				}
			}
		}
	}

	private fun DirectAssSurface.previewPixels(
		renderer: NativeAssRenderer,
		ms: Long,
		image: IntArray,
		consumeBuffer: Boolean,
	): Int {
		assertTrue(prepare(renderer, ms))
		preparePackedUpload()
		var packed = 0
		uploadPacked { x, y, columns, rows, buffer ->
			PackedRegion(x, y, columns, rows).copyInto(image, buffer)
			if (columns != SURFACE_WIDTH && rows > 1) packed += columns * rows
			if (consumeBuffer) buffer.position(buffer.limit())
		}
		return packed
	}

	@Test
	fun previewFitsBothDisjointCopiesInOneBlock() {
		withDrawing(
			"""Dialogue: 1,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(80,40)\bord0\shad0\p1}m 0 0 l 32 0 32 32 0 32
Dialogue: 1,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(280,680)\bord0\shad0\p1}m 0 0 l 500 0 500 150 0 150""",
		) { renderer, surface, image ->
			for (ms in listOf(0L, VISIBLE_MS, TWO_AND_HALF_SECONDS_MS)) {
				val packed = surface.previewPixels(renderer, ms, image, consumeBuffer = false)
				if (ms == 0L) continue
				assertTrue(surface.stagedPixels >= BOTH_COPIES && surface.drawCopyPixels == 0)
				assertTrue(surface.stagedPixels + surface.drawCopyPixels == packed)
				if (ms == VISIBLE_MS) {
					assertTrue(image[CORNER_ROW * SURFACE_WIDTH + CORNER_X] != 0 && image[LOWER_ROW * SURFACE_WIDTH + LOWER_X] != 0)
				} else {
					assertTrue(image.all { it == 0 })
				}
			}
		}
	}

	@Test
	fun previewSkipsAnOversizedSecondCopyButStagesTheThirdBeforeReusingTheBlock() {
		withDrawing(
			"""Dialogue: 1,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(10,20)\bord0\shad0\p1}m 0 0 l 800 0 800 250 0 250
Dialogue: 1,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(250,360)\bord0\shad0\p1}m 0 0 l 500 0 500 200 0 200
Dialogue: 1,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(980,710)\bord0\shad0\p1}m 0 0 l 80 0 80 100 0 100""",
		) { renderer, surface, image ->
			for (ms in listOf(0L, VISIBLE_MS, TWO_AND_HALF_SECONDS_MS)) {
				val packed = surface.previewPixels(renderer, ms, image, consumeBuffer = true)
				if (ms == 0L) continue
				assertTrue(surface.stagedPixels in FIRST_AND_THIRD..BLOCK_CAPACITY, "staged at $ms = ${surface.stagedPixels}")
				assertTrue(surface.drawCopyPixels in SECOND_COPY..PADDED_SECOND_COPY, "draw at $ms = ${surface.drawCopyPixels}")
				assertTrue(surface.stagedPixels + surface.drawCopyPixels == packed)
				if (ms == VISIBLE_MS) {
					assertTrue(image[TOP_ROW * SURFACE_WIDTH + LEFT_X] != 0 && image[MIDDLE_ROW * SURFACE_WIDTH + MIDDLE_X] != 0)
					assertTrue(image[BOTTOM_ROW * SURFACE_WIDTH + BOTTOM_X] != 0 && image[BOTTOM_ROW * SURFACE_WIDTH + MIDDLE_X] == 0)
				} else {
					assertTrue(image.all { it == 0 })
				}
			}
		}
	}

	private fun DirectAssSurface.uploadStem(image: IntArray): Pair<Int, Int> {
		var calls = 0
		var pixels = 0
		uploadPacked { x, y, columns, rows, buffer ->
			PackedRegion(x, y, columns, rows).copyInto(image, buffer)
			pixels += columns * rows
			calls++
		}
		return calls to pixels
	}
}
