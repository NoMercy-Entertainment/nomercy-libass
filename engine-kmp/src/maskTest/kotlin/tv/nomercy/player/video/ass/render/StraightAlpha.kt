// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass.render

import tv.nomercy.player.video.subtitles.AssImage
import kotlin.math.abs
import kotlin.math.roundToInt

internal object StraightAlpha {
	const val EDGE = 256
	private const val LAST = EDGE - 1
	private const val GRAY = 128
	private const val RED_SHIFT = 16
	private const val BYTE_BITS = 8
	private const val INK = 0x4080C000
	private val coverage = ByteArray(EDGE) { it.toByte() }
	val images = List(EDGE) { y -> AssImage(0, y, EDGE, 1, EDGE, INK or y, coverage) }

	// The horizontal axis samples coverage, the vertical axis ASS transparency.
	// Keep both factors unquantized until rounding the final opaque RGB.
	fun check(read: (level: Int) -> IntArray) {
		for (level in listOf(0, GRAY, LAST)) {
			val rgb = read(level)
			var peak = 0
			require(rgb.size == EDGE * EDGE)
			for (index in rgb.indices) {
				peak = maxOf(peak, pixelDelta(index % EDGE, index / EDGE, level, rgb[index]))
			}
			println("compositor/straight-alpha-formula 65536 pairs on $level, max delta $peak")
		}
	}

	private fun pixelDelta(
		x: Int,
		y: Int,
		level: Int,
		actual: Int,
	): Int {
		val opacity = x.toDouble() / LAST * (1.0 - y.toDouble() / LAST)
		var peak = 0
		for (shift in 0..RED_SHIFT step BYTE_BITS) {
			val ink = (INK ushr (shift + BYTE_BITS)) and LAST
			val expected = (ink * opacity + level * (1 - opacity)).roundToInt()
			val value = (actual ushr shift) and LAST
			val delta = abs(expected - value)
			if (delta > 1) error("coverage=$x transparency=$y ink=$ink bg=$level got=$value expected=$expected")
			peak = maxOf(peak, delta)
		}
		return peak
	}
}
