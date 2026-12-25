// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import tv.nomercy.libass.AssFrame
import tv.nomercy.libass.AssImage
import tv.nomercy.libass.AssRenderer
import tv.nomercy.libass.fonts.RecordingRenderer

/** Draws one mask as large as the raster, so the byte limit sees a real size. */
internal class SizedMasks(
	private val base: RecordingRenderer = RecordingRenderer(),
) : AssRenderer by base {
	var scale = 1
	private var width = 0
	private var height = 0

	override fun frameSize(
		width: Int,
		height: Int,
	) {
		this.width = width
		this.height = height
	}

	override fun hasTrack(): Boolean = true

	override fun render(timeMillis: Long): AssFrame {
		val pixels = ByteArray(width * height * scale)
		return AssFrame(listOf(AssImage(0, 0, width, height, width, 0, pixels)), changed = true)
	}
}
