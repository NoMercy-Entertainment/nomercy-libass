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

	val bytes = ByteArray(rowBytes * image.height)
	for (row in 0 until image.height) {
		val start = row * image.stride
		image.pixels.copyInto(bytes, row * rowBytes, start, start + image.width)
	}
	return bytes
}
