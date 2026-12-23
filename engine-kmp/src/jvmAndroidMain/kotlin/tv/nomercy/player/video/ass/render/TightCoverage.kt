// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass.render

import tv.nomercy.player.video.ass.readableBytes
import tv.nomercy.player.video.subtitles.AssImage

private const val OPAQUE = 255

internal fun AssImage.hasReadableMask(): Boolean {
	val count = readableBytes(stride, height, width)
	return count in 1..pixels.size
}

// The last source row may end at its visible width. ALPHA_8 destination
// rows may have a different alignment from the mask supplied by libass.
internal fun tightCoverage(
	image: AssImage,
	rowBytes: Int = image.width,
): ByteArray? {
	if (!image.hasReadableMask()) return null
	if (rowBytes < image.width || rowBytes > Int.MAX_VALUE / image.height) return null

	val opacity = OPAQUE - (image.colour and OPAQUE)
	val bytes = ByteArray(rowBytes * image.height)
	for (row in 0 until image.height) {
		val start = row * image.stride
		val target = row * rowBytes
		if (opacity == OPAQUE) {
			image.pixels.copyInto(bytes, target, start, start + image.width)
			continue
		}
		for (column in 0 until image.width) {
			val coverage = image.pixels[start + column].toInt() and OPAQUE
			bytes[target + column] = (coverage * opacity / OPAQUE).toByte()
		}
	}
	return bytes
}
