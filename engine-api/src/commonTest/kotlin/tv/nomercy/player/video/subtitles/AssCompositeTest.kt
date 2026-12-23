// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.subtitles

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class AssCompositeTest {
	@Test
	fun premultipliedBlendMatchesSeparateChannelsAcrossAllByteProducts() {
		for (alpha in 0..255) {
			val source = (alpha shl 24) or (alpha shl 16) or ((alpha / 2) shl 8) or (alpha / 3)
			for (value in 0..255) {
				val destination = (255 shl 24) or (value shl 16) or ((255 - value) shl 8) or (value xor 85)
				assertEquals(blendChannels(source, destination, alpha), over(source, destination))
			}
		}
	}

	private fun blendChannels(
		source: Int,
		destination: Int,
		alpha: Int,
	): Int {
		var expected = 0
		for (shift in 0..24 step 8) {
			val fg = (source ushr shift) and 255
			val bg = (destination ushr shift) and 255
			expected = expected or ((fg + bg * (255 - alpha) / 255) shl shift)
		}
		return expected
	}

	@Test
	fun divideBy255IsExactAcrossEveryProductOfTwoBytes() {
		for (value in 0..(255 * 255)) {
			assertEquals(value / 255, div255(value), "div255($value)")
		}
	}

	@Test
	fun anOpaqueRunIsWrittenAtFullColour() {
		val pixels: IntArray =
			compositeAssFrame(
				listOf(glyphRun(At(0, 0, 2, 2), libassColour(0x40, 0x80, 0xC0, 255), 255)),
				2,
				2,
			)

		assertEquals(0xFF4080C0.toInt(), pixels[0])
	}

	// The whole point of the change: the toolkit is handed pixels already
	// multiplied by their alpha. Half-covered white is half-grey, not white.
	@Test
	fun aHalfCoveredRunIsPremultiplied() {
		val pixels: IntArray =
			compositeAssFrame(
				listOf(glyphRun(At(0, 0, 1, 1), libassColour(0xFF, 0xFF, 0xFF, 255), 128)),
				1,
				1,
			)

		val alpha: Int = (pixels[0] ushr 24) and 0xFF
		val red: Int = (pixels[0] ushr 16) and 0xFF
		assertEquals(128, alpha)
		assertEquals(alpha, red, "premultiplied white has colour equal to its alpha")
	}

	@Test
	fun aFullyTransparentRunDrawsNothing() {
		val pixels: IntArray =
			compositeAssFrame(
				listOf(glyphRun(At(0, 0, 2, 2), libassColour(0xFF, 0x00, 0x00, 0), 255)),
				2,
				2,
			)

		assertTrue(pixels.all { it == 0 })
	}

	// Runs arrive back-to-front. An outline drawn over the glyph it outlines is
	// the visible failure of getting this backwards.
	@Test
	fun aLaterRunCoversAnEarlierOne() {
		val pixels: IntArray =
			compositeAssFrame(
				listOf(
					glyphRun(At(0, 0, 1, 1), libassColour(0xFF, 0x00, 0x00, 255), 255),
					glyphRun(At(0, 0, 1, 1), libassColour(0x00, 0xFF, 0x00, 255), 255),
				),
				1,
				1,
			)

		assertEquals(0xFF00FF00.toInt(), pixels[0])
	}

	@Test
	fun aRunReachingPastTheSurfaceIsClippedRatherThanThrowing() {
		val pixels: IntArray =
			compositeAssFrame(
				listOf(glyphRun(At(-1, -1, 4, 4), libassColour(0xFF, 0xFF, 0xFF, 255), 255)),
				2,
				2,
			)

		assertTrue(pixels.all { it == 0xFFFFFFFF.toInt() })
	}

	@Test
	fun aRunDeclaringMoreRowsThanItCarriesIsSkipped() {
		val short =
			AssImage(
				x = 0,
				y = 0,
				width = 4,
				height = 4,
				stride = 4,
				colour = libassColour(0xFF, 0xFF, 0xFF, 255),
				pixels = ByteArray(4),
			)

		assertTrue(compositeAssFrame(listOf(short), 4, 4).all { it == 0 })
	}
}

// libass colour 0xRRGGBBAA with INVERSE alpha in the last byte.
internal fun libassColour(
	red: Int,
	green: Int,
	blue: Int,
	alpha: Int,
): Int = (red shl 24) or (green shl 16) or (blue shl 8) or (255 - alpha)

// Where a run sits, apart from what it is filled with — the two halves were
// travelling as six positional arguments and every call site read as a row
// of unlabelled numbers.
internal class At(
	val x: Int,
	val y: Int,
	val width: Int,
	val height: Int,
)

internal fun glyphRun(
	at: At,
	colour: Int,
	coverage: Int,
): AssImage =
	AssImage(
		x = at.x,
		y = at.y,
		width = at.width,
		height = at.height,
		stride = at.width,
		colour = colour,
		pixels = ByteArray(at.width * at.height) { coverage.toByte() },
	)
