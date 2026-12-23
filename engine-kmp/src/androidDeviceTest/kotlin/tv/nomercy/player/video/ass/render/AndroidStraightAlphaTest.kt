// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass.render

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import org.junit.Test

class AndroidStraightAlphaTest {
	@Test
	fun bitmapSurface() {
		val edge = StraightAlpha.EDGE
		val frame = AndroidFrameCompositor().composite(StraightAlpha.images, edge, edge)
		val result = Bitmap.createBitmap(edge, edge, Bitmap.Config.ARGB_8888)
		try {
			StraightAlpha.check { level ->
				result.eraseColor(Color.rgb(level, level, level))
				Canvas(result).drawBitmap(frame, 0f, 0f, null)
				IntArray(edge * edge).also { result.getPixels(it, 0, edge, 0, 0, edge, edge) }
			}
		} finally {
			frame.recycle()
			result.recycle()
		}
	}
}
