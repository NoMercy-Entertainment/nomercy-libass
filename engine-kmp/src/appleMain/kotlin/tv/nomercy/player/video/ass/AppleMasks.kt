// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import kotlinx.cinterop.CPointer
import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.addressOf
import kotlinx.cinterop.pointed
import kotlinx.cinterop.usePinned
import libass.ASS_Image
import platform.posix.memcpy
import tv.nomercy.player.video.subtitles.AssImage

@OptIn(ExperimentalForeignApi::class)
internal fun copyAppleMasks(head: CPointer<ASS_Image>): List<AssImage> {
	val images: MutableList<AssImage> = mutableListOf()
	var cursor: CPointer<ASS_Image>? = head

	while (cursor != null) {
		val image = cursor.pointed
		val pixels =
			copyCoverage(image.stride, image.h, image.w) { dest, count ->
				image.bitmap?.let { bitmap ->
					dest.usePinned { pinned -> memcpy(pinned.addressOf(0), bitmap, count.toULong()) }
				}
			}
		images +=
			AssImage(
				x = image.dst_x,
				y = image.dst_y,
				width = image.w,
				height = image.h,
				stride = image.stride,
				colour = image.color.toInt(),
				pixels = pixels,
			)
		cursor = image.next
	}
	return images
}
