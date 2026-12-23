// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass.render

import tv.nomercy.player.video.subtitles.AssImage
import java.awt.image.BufferedImage

// Lays libass's glyph runs over each other into one desktop frame.
//
// The same job the Android compositor does and deliberately the same order:
// runs come back back-to-front and a compositor that drew them in any other
// order would put an outline over the glyph it outlines.
//
// Done by hand rather than through Graphics2D. The source is an 8-bit coverage
// plane and the destination is ARGB, and getting AWT to treat one as a mask for
// a flat colour means building a paint and a raster per run — more allocation
// per frame than the blit itself costs.
public class JvmFrameCompositor {
	public fun composite(
		images: List<AssImage>,
		frameWidth: Int,
		frameHeight: Int,
	): BufferedImage {
		val frame =
			BufferedImage(
				frameWidth.coerceAtLeast(1),
				frameHeight.coerceAtLeast(1),
				BufferedImage.TYPE_INT_ARGB,
			)

		for (image in images) {
			blit(frame, image)
		}

		return frame
	}

	private fun blit(
		frame: BufferedImage,
		image: AssImage,
	) {
		if (!image.hasReadableMask()) return
		val tintAlpha = alphaOf(image.colour)
		if (tintAlpha == 0) return
		val tint = rgbOf(image.colour)
		val columns = visibleIndices(image.x, image.width, frame.width)
		for (row in visibleIndices(image.y, image.height, frame.height)) {
			val y = image.y + row
			for (column in columns) {
				val x = image.x + column
				val coverage = image.pixels[row * image.stride + column].toInt() and BYTE_MASK
				val alpha = coverage * tintAlpha / BYTE_MASK
				frame.blendPixel(x, y, tint, alpha)
			}
		}
	}

	private fun BufferedImage.blendPixel(
		x: Int,
		y: Int,
		tint: Int,
		alpha: Int,
	) {
		if (alpha > 0) setRGB(x, y, sourceOver(getRGB(x, y), tint, alpha))
	}

	private fun visibleIndices(
		origin: Int,
		size: Int,
		limit: Int,
	): IntRange {
		if (origin >= limit || origin <= -size) return IntRange.EMPTY
		val start = maxOf(0, -origin)
		val end = minOf(size.toLong(), limit.toLong() - origin).toInt()
		return start until end
	}
}

// Source-over, the one compositing rule ASS needs: a glyph's outline is drawn
// under it and its shadow under that, each partially covering what came before.
internal fun sourceOver(
	destination: Int,
	sourceRgb: Int,
	sourceAlpha: Int,
): Int {
	val inverse: Int = BYTE_MASK - sourceAlpha
	val destinationAlpha: Int = (destination ushr ALPHA_SHIFT) and BYTE_MASK

	val outAlpha: Int = sourceAlpha + destinationAlpha * inverse / BYTE_MASK
	if (outAlpha == 0) return 0

	fun channel(shift: Int): Int {
		val source = (sourceRgb ushr shift) and BYTE_MASK
		val background = (destination ushr shift) and BYTE_MASK
		val weighted = source * sourceAlpha + background * destinationAlpha * inverse / BYTE_MASK
		return (weighted / outAlpha).coerceIn(0, BYTE_MASK)
	}

	return (outAlpha shl ALPHA_SHIFT) or
		(channel(RED_SHIFT) shl RED_SHIFT) or
		(channel(GREEN_SHIFT) shl GREEN_SHIFT) or
		channel(0)
}

// libass packs 0xRRGGBBAA and its last byte is INVERSE alpha: zero is opaque.
internal fun alphaOf(libassColour: Int): Int = BYTE_MASK - (libassColour and BYTE_MASK)

internal fun rgbOf(libassColour: Int): Int = (libassColour ushr BYTE_BITS) and RGB_MASK

private const val BYTE_MASK = 0xFF
private const val BYTE_BITS = 8
private const val RGB_MASK = 0xFFFFFF
private const val ALPHA_SHIFT = 24
private const val RED_SHIFT = 16
private const val GREEN_SHIFT = 8
