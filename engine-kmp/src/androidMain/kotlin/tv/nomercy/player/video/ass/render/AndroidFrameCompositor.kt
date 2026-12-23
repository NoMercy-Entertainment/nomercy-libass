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
import android.graphics.Paint
import android.graphics.PorterDuff
import tv.nomercy.player.video.subtitles.AssImage
import tv.nomercy.player.video.subtitles.assArgbOf
import java.nio.ByteBuffer

// Turns libass's coverage bitmaps into one frame a surface can draw.
//
// libass hands back a run of glyphs at a time: an 8-bit coverage mask and a
// colour, positioned in frame coordinates. Something has to lay those over each
// other in order, and doing it per-surface is how two surfaces come to disagree
// about which glyph is on top.
public class AndroidFrameCompositor(
	private val pool: BitmapPool = BitmapPool(),
) {
	private val paint = Paint().apply { isAntiAlias = false }

	// The result is always a software ARGB_8888 bitmap, and that is not a
	// detail. Canvas(bitmap) refuses a hardware bitmap outright, and a hardware
	// bitmap cannot be read back — a frame allocated as one renders black with
	// nothing reported, which is the single most expensive mistake available
	// here because it looks like a subtitle that failed to arrive.
	public fun composite(
		images: List<AssImage>,
		frameWidth: Int,
		frameHeight: Int,
	): Bitmap {
		val frame: Bitmap = pool.obtain(frameWidth.coerceAtLeast(1), frameHeight.coerceAtLeast(1))
		val canvas = Canvas(frame)
		canvas.drawColor(0, PorterDuff.Mode.CLEAR)

		for (image in images) {
			drawGlyphRun(canvas, image)
		}

		return frame
	}

	private fun drawGlyphRun(
		canvas: Canvas,
		image: AssImage,
	) {
		if (!image.hasReadableMask()) return

		val mask = Bitmap.createBitmap(image.width, image.height, Bitmap.Config.ALPHA_8)
		try {
			val coverage = tightCoverage(image, mask.rowBytes) ?: return
			mask.copyPixelsFromBuffer(ByteBuffer.wrap(coverage))
			// The mask already includes ASS opacity. Tint it once so Canvas
			// cannot round the translucent paint before applying coverage.
			paint.color = assArgbOf(image.colour) or Color.BLACK
			canvas.drawBitmap(mask, image.x.toFloat(), image.y.toFloat(), paint)
		} finally {
			mask.recycle()
		}
	}
}
