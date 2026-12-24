// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import tv.nomercy.player.video.subtitles.AssImage
import tv.nomercy.player.video.subtitles.AssRenderer
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** A 1920x1080 video on a 2400x1080 screen: cropped it is painted at 2400x1350, stretched at 2400x1080. */
class AssCropTest {
	@Test
	fun dialogueKeepsItsSizeWhenThePictureIsCropped() =
		withScript(LAYOUT) { renderer ->
			val fitted = renderer.boxAt(INSIDE_CUE_MILLIS, VIDEO_WIDTH)

			renderer.pictureSize(WIDE_WIDTH, PICTURE_HEIGHT)
			val cropped = renderer.boxAt(INSIDE_CUE_MILLIS, WIDE_WIDTH)

			assertNear(fitted.width, cropped.width, "width")
			assertNear(fitted.height, cropped.height, "height")
			assertNear(WIDE_WIDTH / 2, cropped.centerX, "center")
			assertNear(fitted.centerY, cropped.centerY, "place from the top")
		}

	@Test
	fun aSignFollowsTheCroppedPicture() =
		withScript(LAYOUT) { renderer ->
			val fitted = renderer.boxAt(SIGN_MILLIS, VIDEO_WIDTH)

			renderer.pictureSize(WIDE_WIDTH, PICTURE_HEIGHT)
			val cropped = renderer.boxAt(SIGN_MILLIS, WIDE_WIDTH)

			assertNear(zoomed(fitted.width), cropped.width, "width")
			assertNear(zoomed(fitted.height), cropped.height, "height")
			assertNear(zoomed(fitted.centerX), cropped.centerX, "center")
			assertNear(zoomed(fitted.centerY) - CROPPED_ABOVE, cropped.centerY, "place from the top")
		}

	@Test
	fun dialogueKeepsItsWidthWithoutALayoutSize() =
		withScript(layout = "") { renderer ->
			val fitted = renderer.boxAt(INSIDE_CUE_MILLIS, VIDEO_WIDTH)

			renderer.pictureSize(WIDE_WIDTH, PICTURE_HEIGHT)

			assertNear(fitted.width, renderer.boxAt(INSIDE_CUE_MILLIS, WIDE_WIDTH).width, "width")
		}

	@Test
	fun lettersStretchWithThePictureAgainAfterACrop() =
		withScript(LAYOUT) { renderer ->
			val fitted = renderer.boxAt(INSIDE_CUE_MILLIS, VIDEO_WIDTH)
			val stretched = renderer.boxAt(INSIDE_CUE_MILLIS, WIDE_WIDTH)
			assertNear(zoomed(fitted.width), stretched.width, "stretched width")

			renderer.pictureSize(WIDE_WIDTH, PICTURE_HEIGHT)
			renderer.boxAt(INSIDE_CUE_MILLIS, WIDE_WIDTH)
			renderer.pictureSize(0, 0)

			assertEquals(stretched, renderer.boxAt(INSIDE_CUE_MILLIS, WIDE_WIDTH))
		}

	private data class Box(
		val left: Int,
		val top: Int,
		val right: Int,
		val bottom: Int,
	) {
		val width: Int get() = right - left
		val height: Int get() = bottom - top
		val centerX: Int get() = (left + right) / 2
		val centerY: Int get() = (top + bottom) / 2
	}

	private fun withScript(
		layout: String,
		check: (AssRenderer) -> Unit,
	) {
		val renderer: AssRenderer = newTestRenderer() ?: return
		try {
			renderer.loadTrack(skeletonAss().replace("[V4+ Styles]", "$layout\n[V4+ Styles]") + SIGN)
			renderer.storageSize(VIDEO_WIDTH, HEIGHT)
			check(renderer)
		} finally {
			renderer.release()
		}
	}

	private fun AssRenderer.boxAt(
		millis: Long,
		frameWidth: Int,
	): Box {
		frameSize(frameWidth, HEIGHT)
		val images = render(millis)?.images.orEmpty()
		val boxes = images.mapNotNull(::visibleBox)
		assertTrue(boxes.isNotEmpty(), "the script drew nothing")
		return Box(
			left = boxes.minOf { it.left },
			top = boxes.minOf { it.top },
			right = boxes.maxOf { it.right },
			bottom = boxes.maxOf { it.bottom },
		)
	}

	// libass rounds an image up to whole tiles, so only the painted pixels scale with the picture.
	private fun visibleBox(image: AssImage): Box? {
		val rows = (0 until image.height).filter { row -> (0 until image.width).any { image.covers(it, row) } }
		val columns = (0 until image.width).filter { column -> rows.any { image.covers(column, it) } }
		if (rows.isEmpty()) return null
		return Box(
			left = image.x + columns.first(),
			top = image.y + rows.first(),
			right = image.x + columns.last() + 1,
			bottom = image.y + rows.last() + 1,
		)
	}

	private fun AssImage.covers(
		column: Int,
		row: Int,
	): Boolean = pixels[row * stride + column] != 0.toByte()

	private fun zoomed(size: Int): Int = size * WIDE_WIDTH / VIDEO_WIDTH

	private fun assertNear(
		expected: Int,
		actual: Int,
		what: String,
	) = assertTrue(abs(expected - actual) <= HINTING_PIXELS, "$what: expected $expected, was $actual")

	private companion object {
		const val VIDEO_WIDTH = 1920
		const val WIDE_WIDTH = 2400
		const val HEIGHT = 1080
		const val PICTURE_HEIGHT = 1350
		const val CROPPED_ABOVE = 135
		const val HINTING_PIXELS = 3

		const val SIGN_MILLIS = 7_000L
		const val LAYOUT = "LayoutResX: 1920\nLayoutResY: 1080\n"
		const val SIGN = "Dialogue: 0,0:00:06.00,0:00:09.00,Skeleton,,0,0,0,,{\\an5\\pos(480,270)}Sign\n"
	}
}
