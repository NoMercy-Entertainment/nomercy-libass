// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass.render

import tv.nomercy.player.video.subtitles.AssFrameCompositor
import java.awt.Color
import java.awt.image.BufferedImage
import java.awt.image.DataBufferInt
import kotlin.test.Test

class StraightAlphaTest {
	private val edge = StraightAlpha.EDGE

	@Test
	fun premultipliedSurface() {
		val frame = BufferedImage(edge, edge, BufferedImage.TYPE_INT_ARGB_PRE)
		val pixels = AssFrameCompositor().composite(StraightAlpha.images, edge, edge)
		pixels.copyInto((frame.raster.dataBuffer as DataBufferInt).data)
		checkSurface(frame)
	}

	@Test
	fun desktopSurface() {
		checkSurface(JvmFrameCompositor().composite(StraightAlpha.images, edge, edge))
	}

	private fun checkSurface(frame: BufferedImage) {
		StraightAlpha.check { level ->
			val result = BufferedImage(edge, edge, BufferedImage.TYPE_INT_RGB)
			val graphics = result.createGraphics()
			try {
				graphics.color = Color(level, level, level)
				graphics.fillRect(0, 0, edge, edge)
				graphics.drawImage(frame, 0, 0, null)
				result.getRGB(0, 0, edge, edge, null, 0, edge)
			} finally {
				graphics.dispose()
			}
		}
	}
}
