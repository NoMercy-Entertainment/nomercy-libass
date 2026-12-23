// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import org.junit.Test
import tv.nomercy.player.video.subtitles.AssFrameCompositor
import java.nio.ByteOrder
import kotlin.test.assertTrue

private const val UPLOAD_CYCLE = 3
private const val MIDDLE_Y = 510
private const val BOTTOM_Y = 1050
private const val OUTSIDE_MS = 3100L
private const val TOP_MS = 10L
private const val BOTTOM_MS = 2010L
private const val MIDDLE_MS = 1010L
private const val DISCARDED_MS = 1050L

class DirectRowBoundsTest : DirectSurfaceFixture() {
	@Test
	fun rowBoundsFollowUploadsAcrossSkippedPreviewsAndBackwardSeeks() {
		val renderer = directTestRenderer()
		val reference = directTestRenderer()
		try {
			checkRows(renderer, reference)
		} finally {
			renderer.release()
			reference.release()
		}
	}

	private fun checkRows(
		renderer: NativeAssRenderer,
		reference: NativeAssRenderer,
	) {
		val width = SMALL_WIDTH - 1
		val height = SMALL_HEIGHT - 1
		val script = movingRows()
		for (r in listOf(renderer, reference)) {
			r.configureFrame(width, height)
			r.loadTrack(script)
		}
		val compositor = AssFrameCompositor()
		val actual = IntArray(width * height) { -1 }
		val surface = DirectAssSurface(width, height, false, true)
		for ((i, ms) in listOf(
			OUTSIDE_MS,
			TOP_MS,
			BOTTOM_MS,
			MIDDLE_MS,
			OUTSIDE_MS,
			BOTTOM_MS,
			TOP_MS,
			OUTSIDE_MS,
		).withIndex()) {
			// Abandon an intermediate preview without touching the simulated texture.
			if (i == UPLOAD_CYCLE || i == 2 * UPLOAD_CYCLE) {
				assertTrue(surface.prepare(renderer, DISCARDED_MS))
				surface.preparePackedUpload()
			}
			assertTrue(surface.prepare(renderer, ms))
			surface.copyRows(i, actual, width)
			val expected = compositor.referencePixels(reference, ms, width, height)
			assertTrue(expected.contentEquals(actual), "Incorrect pixels at $ms")
			assertTrue(surface.visible == (ms < THREE_SECONDS_MS))
			if (ms == TOP_MS) assertTrue(actual.take(width).any { it != 0 })
			if (ms == BOTTOM_MS) assertTrue(actual.takeLast(width).any { it != 0 })
		}
	}

	private fun movingRows(): String =
		skeletonAss().substringBefore("Dialogue:") +
			buildString {
				for ((i, y) in listOf(0, MIDDLE_Y, BOTTOM_Y).withIndex()) {
					appendLine(
						"Dialogue: 1,0:00:0$i.00,0:00:0${i + 1}.00,Skeleton,,0,0,0,," +
							"""{\an7\pos(100,$y)\bord0\shad0\p1}m 0 0 l 72 0 72 48 0 48""",
					)
				}
			}

	private fun DirectAssSurface.copyRows(
		i: Int,
		actual: IntArray,
		width: Int,
	) {
		if (i % UPLOAD_CYCLE == 0) {
			readRows(actual, width)
		} else {
			if (i % UPLOAD_CYCLE == 1) preparePackedUpload()
			uploadPacked { x, y, w, h, buffer ->
				val src = buffer.order(ByteOrder.nativeOrder()).asIntBuffer()
				repeat(h) { row -> src.get(actual, (y + row) * width + x, w) }
			}
		}
	}
}
