// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

/** Four 16-bit pixel edges, kept unboxed while planning an Android mask upload. */
@JvmInline
internal value class UploadRect(
	val bits: Long,
) {
	constructor(left: Int, top: Int, right: Int, bottom: Int) : this(
		(left.toLong() shl LEFT_SHIFT) or (top.toLong() shl TOP_SHIFT) or
			(right.toLong() shl RIGHT_SHIFT) or bottom.toLong(),
	)

	val left: Int get() = (bits ushr LEFT_SHIFT).toInt()
	val top: Int get() = (bits ushr TOP_SHIFT).toInt() and EDGE
	val right: Int get() = (bits ushr RIGHT_SHIFT).toInt() and EDGE
	val bottom: Int get() = bits.toInt() and EDGE
	val width: Int get() = right - left
	val height: Int get() = bottom - top
	val pixels: Int get() = width * height

	private companion object {
		const val EDGE = 0xffff
		const val RIGHT_SHIFT = 16
		const val TOP_SHIFT = 32
		const val LEFT_SHIFT = 48
	}
}
