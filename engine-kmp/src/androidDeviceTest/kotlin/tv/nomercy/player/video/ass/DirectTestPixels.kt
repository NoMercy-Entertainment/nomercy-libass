// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import tv.nomercy.player.video.subtitles.AssFrameCompositor
import tv.nomercy.player.video.subtitles.AssRenderer
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.test.assertNotNull

internal fun directTestRenderer(
	glyphs: Int = 1000,
	parallelMasks: Boolean = false,
): NativeAssRenderer {
	val lib =
		LibAss.load("ass")
	return NativeAssRenderer(lib, assertNotNull(lib.assLibraryInit()), glyphs, 8, parallelMasks)
}

internal fun DirectAssSurface.readRows(
	out: IntArray,
	width: Int,
): Boolean {
	var uploaded = false
	upload { y, count, buffer ->
		uploaded = true
		buffer.order(ByteOrder.nativeOrder()).asIntBuffer().get(out, y * width, count * width)
	}
	return uploaded
}

internal fun ByteBuffer.copyPacked1080(
	out: IntArray,
	x: Int,
	y: Int,
	columns: Int,
	rows: Int,
) {
	require(columns in 1..1920 && rows in 1..1080)
	require(x in 0..1920 - columns && y in 0..1080 - rows)
	require(remaining() == rows * columns * 4)
	val pixels = order(ByteOrder.nativeOrder()).asIntBuffer()
	repeat(rows) { row -> pixels.get(out, (y + row) * 1920 + x, columns) }
}

// Convert the reference compositor's ARGB channels to native-order RGBA texture pixels.
internal fun AssFrameCompositor.referencePixels(
	renderer: AssRenderer,
	ms: Long,
	width: Int,
	height: Int,
): IntArray {
	val frame = assertNotNull(renderer.render(ms))
	return composite(
		frame.images.map { run ->
			val c = run.colour
			run.copy(colour = (c and 0x00ff00ff) or ((c ushr 16) and 0xff00) or ((c and 0xff00) shl 16))
		},
		width,
		height,
	)
}
