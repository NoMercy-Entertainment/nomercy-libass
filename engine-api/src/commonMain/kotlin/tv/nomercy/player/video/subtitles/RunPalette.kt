// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.subtitles

// One colour expanded to every coverage value it can be drawn at.
//
// A run is thousands of pixels and its colour is constant across all of them,
// so the multiplies that turn a colour and a coverage into a premultiplied
// pixel are done 256 times per run instead of once per pixel.
//
// Refilled rather than allocated: a fresh table per run was a quarter of a
// megabyte a frame at two hundred runs, and the garbage that produced showed up
// as 80ms frames in an otherwise 7ms distribution — a pause rather than a slow
// frame, which is the shape of a subtitle that stutters instead of one that is
// late.
//
// One per band, never shared. Two threads refilling the same table race on the
// colour it currently holds, and the failure is a run drawn in the colour of
// whichever band got there first — wrong pixels, nothing thrown.
internal class RunPalette {
	private val entries = IntArray(BYTE_MASK + 1)
	private var colour: Int = 0
	private var filled: Boolean = false

	// The check is not a micro-optimisation: a line, its outline and its shadow
	// are separate runs, and a lyric is dozens of runs in the same two colours.
	fun of(
		argb: Int,
		tintAlpha: Int,
	): IntArray {
		if (filled && argb == colour) return entries

		val red: Int = (argb ushr RED_SHIFT) and BYTE_MASK
		val green: Int = (argb ushr GREEN_SHIFT) and BYTE_MASK
		val blue: Int = argb and BYTE_MASK

		for (coverage in 0..BYTE_MASK) {
			// Keep fractional opacity for RGB, including the antialiased edge of a fade.
			val weight = coverage * tintAlpha
			val alpha = div255(weight)
			entries[coverage] =
				if (alpha == 0) {
					0
				} else {
					(alpha shl ALPHA_SHIFT) or
						((red * weight / COVERAGE_SCALE) shl RED_SHIFT) or
						((green * weight / COVERAGE_SCALE) shl GREEN_SHIFT) or
						(blue * weight / COVERAGE_SCALE)
				}
		}

		colour = argb
		filled = true
		return entries
	}
}

// Source-over on premultiplied pixels: src + dst * (1 - srcAlpha).
//
// The one compositing rule ASS needs — a glyph's outline is drawn under it and
// its shadow under that — and in premultiplied form it is four multiplies and
// no division at all. The straight-alpha version needed three divides per
// channel per pixel to undo its own premultiply, and a divide is twenty times
// the cost of the multiply beside it.
internal fun over(
	source: Int,
	destination: Int,
): Int {
	val sourceAlpha: Int = (source ushr ALPHA_SHIFT) and BYTE_MASK
	val inverse: Int = BYTE_MASK - sourceAlpha
	if (inverse == 0) return source

	// Each product occupies at most 16 bits. Apply div255 to two lanes
	// together, with no carry between them even for 255 * 255 + 255.
	val rb = scalePair(destination, inverse)
	val ag = scalePair(destination ushr BYTE_BITS, inverse)
	// Each source channel is premultiplied and at most sourceAlpha.
	// Adding the scaled destination therefore cannot overflow a channel.
	return source + (rb or (ag shl BYTE_BITS))
}

private const val PAIR_MASK = 0x00ff00ff
private const val PAIR_BIAS = 0x00010001

private fun scalePair(
	channels: Int,
	inverse: Int,
): Int {
	val product = (channels and PAIR_MASK) * inverse
	val biased = product + PAIR_BIAS + ((product ushr BYTE_BITS) and PAIR_MASK)
	return (biased ushr BYTE_BITS) and PAIR_MASK
}

// Exact division by 255 for a product of two bytes, without dividing. Verified
// over the whole 0..65025 input range by AssCompositeTest — "close enough"
// rounding here is a glyph edge that is one level too dark on every frame.
internal fun div255(value: Int): Int = (value + 1 + (value shr BYTE_BITS)) shr BYTE_BITS

internal const val BYTE_MASK = 0xFF
private const val COVERAGE_SCALE = BYTE_MASK * BYTE_MASK
internal const val BYTE_BITS = 8
internal const val ALPHA_SHIFT = 24
internal const val RED_SHIFT = 16
internal const val GREEN_SHIFT = 8
