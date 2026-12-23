// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import org.junit.Test
import java.nio.ByteOrder
import kotlin.test.assertTrue

private const val MIN_BATCHES = 4
private const val LEFT_OVERHANG = 10
private const val CENTRE_X = 420
private const val RIGHT_X = 940
private const val AFTER_MOVE_MS = 4000L
private const val AFTER_ERASE_MS = 2400L

class DirectPackedUploadTest : DirectSurfaceFixture() {
	@Test
	fun packedRectanglesSplitAtTheLimitAndEraseBothEdgesAfterASkippedPreview() {
		val renderer = directTestRenderer()
		val control = directTestRenderer()
		try {
			checkMovingRectangle(renderer, control)
		} finally {
			renderer.release()
			control.release()
		}
	}

	private fun checkMovingRectangle(
		renderer: NativeAssRenderer,
		control: NativeAssRenderer,
	) {
		val script = movingRectangle()
		val width = SURFACE_WIDTH - 1
		val height = SURFACE_HEIGHT - 1
		for (r in listOf(renderer, control)) {
			r.storageSize(width, height)
			r.frameSize(width, height)
			r.loadTrack(script)
		}
		val actual = IntArray(width * height) { -1 }
		val expected = IntArray(actual.size)
		// This rectangle exceeds the pixel history. The lower rows
		// must still erase correctly when the entire image moves.
		val candidate = DirectAssSurface(width, height, false, true)
		val reference = DirectAssSurface(width, height)
		var batches = 0
		for (ms in listOf(0L, CUE_START_MS, TWO_SECONDS_MS, THREE_SECONDS_MS, AFTER_MOVE_MS, CUE_START_MS)) {
			assertTrue(candidate.prepare(renderer, ms))
			candidate.preparePackedUpload()
			candidate.preparePackedUpload()
			if (ms == TWO_SECONDS_MS) continue
			assertTrue(reference.prepare(control, ms))
			reference.readRows(expected, width)
			batches += candidate.uploadRectangles(actual, width)
			assertTrue(expected.contentEquals(actual), "Incorrect packed area at $ms")
			assertTrue(actual.any { it != 0 } == (ms == CUE_START_MS || ms == THREE_SECONDS_MS))
		}
		assertTrue(batches >= MIN_BATCHES)
	}

	private fun movingRectangle(): String =
		skeletonAss().substringBefore("Dialogue:") +
			buildString {
				for (i in 0..2) {
					val start = i + 1
					val end = start + 1
					val x = listOf(-LEFT_OVERHANG, CENTRE_X, RIGHT_X)[i]
					appendLine(
						"Dialogue: 1,0:00:0$start.00,0:00:0$end.00,Skeleton,,0,0,0,," +
							"""{\an7\pos($x,70)\bord0\shad0\p1}m 0 0 l 880 0 880 720 0 720""",
					)
				}
			}

	private fun DirectAssSurface.uploadRectangles(
		actual: IntArray,
		width: Int,
	): Int {
		var batches = 0
		uploadPacked { x, y, columns, count, buffer ->
			assertTrue(buffer.remaining() == columns * count * PIXEL_BYTES)
			if (columns != width) {
				assertTrue(buffer.remaining() <= QUARTER_MIB)
				batches++
			}
			val src = buffer.order(ByteOrder.nativeOrder()).asIntBuffer()
			repeat(count) { row -> src.get(actual, (y + row) * width + x, columns) }
		}
		return batches
	}

	@Test
	fun adaptiveBatchesUseFewerCallsWithIdenticalRgbaAndErasure() {
		val renderer = directTestRenderer()
		try {
			checkAdaptiveBatches(renderer)
		} finally {
			renderer.release()
		}
	}

	private fun checkAdaptiveBatches(renderer: NativeAssRenderer) {
		renderer.configureStorageFirst()
		renderer.loadTrack(
			skeletonAss().substringBefore("Dialogue:") +
				"Dialogue: 1,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,," +
				"""{\an7\pos(80,40)\bord0\shad0\p1}m 0 0 l 880 0 880 720 0 720""",
		)
		val small = DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT, false, true)
		val large = DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT, true, true).apply { enableReadAhead() }
		val a = IntArray(SURFACE_WIDTH * SURFACE_HEIGHT)
		val b = IntArray(a.size)

		for (ms in listOf(0L, VISIBLE_MS, AFTER_ERASE_MS, VISIBLE_MS)) {
			val control = small.uploadFrame(renderer, ms, a, QUARTER_MIB)
			val batched = large.uploadFrame(renderer, ms, b, MIB)
			assertTrue(a.contentEquals(b))
			assertTrue(b.any { it != 0 } == (ms == VISIBLE_MS))
			if (ms > 0) assertTrue(batched in 1 until control)
		}
	}

	private fun DirectAssSurface.uploadFrame(
		renderer: NativeAssRenderer,
		ms: Long,
		image: IntArray,
		limit: Int,
	): Int {
		assertTrue(prepare(if (ms == 0L) null else renderer, ms))
		preparePackedUpload()
		var calls = 0
		uploadPacked { x, y, w, h, bytes ->
			calls++
			if (w != SURFACE_WIDTH) {
				assertTrue(bytes.remaining() == w * h * PIXEL_BYTES && bytes.remaining() <= limit)
			}
			val src = bytes.order(ByteOrder.nativeOrder()).asIntBuffer()
			repeat(h) { j -> src.get(image, (y + j) * SURFACE_WIDTH + x, w) }
		}
		return calls
	}
}
