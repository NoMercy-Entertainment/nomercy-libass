// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlin.math.roundToInt

private const val BYTE_MAX = 255
private const val RED_SHIFT = 24
private const val GREEN_SHIFT = 16
private const val BLUE_SHIFT = 8
private const val LUMA_SPAN = 219.0
private const val CHROMA_SPAN = 112.0
private const val CHROMA_CENTER = 128
private const val RED_601 = 0.299
private const val GREEN_601 = 0.587
private const val BLUE_601 = 0.114
private const val RED_709 = 0.2126
private const val GREEN_709 = 0.7152
private const val BLUE_709 = 0.0722

private fun chroma(
	difference: Double,
	weight: Double,
): Double {
	val code = CHROMA_CENTER + difference * CHROMA_SPAN / (BYTE_MAX * (1 - weight))
	return (code.roundToInt() - CHROMA_CENTER) * BYTE_MAX / CHROMA_SPAN
}

private fun Double.channel(shift: Int): Int = roundToInt().coerceIn(0, BYTE_MAX) shl shift

// mpv 0.37 basic VSFilter compatibility. Quantize at the limited-range
// YCbCr intermediate before decoding. The low byte is ASS transparency.
internal fun tv601To709(colour: Int): Int {
	val r = colour ushr RED_SHIFT
	val g = (colour ushr GREEN_SHIFT) and BYTE_MAX
	val b = (colour ushr BLUE_SHIFT) and BYTE_MAX
	val luma = RED_601 * r + GREEN_601 * g + BLUE_601 * b
	val y = (luma * LUMA_SPAN / BYTE_MAX).roundToInt() * BYTE_MAX / LUMA_SPAN
	val red = y + chroma(r - luma, RED_601) * (1 - RED_709)
	val blue = y + chroma(b - luma, BLUE_601) * (1 - BLUE_709)
	val green = (y - RED_709 * red - BLUE_709 * blue) / GREEN_709
	return red.channel(RED_SHIFT) or green.channel(GREEN_SHIFT) or blue.channel(BLUE_SHIFT) or (colour and BYTE_MAX)
}
