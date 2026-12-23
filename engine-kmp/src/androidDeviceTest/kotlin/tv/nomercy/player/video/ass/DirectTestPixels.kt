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

internal const val TEST_GLYPHS = 1000
internal const val TEST_CACHE_MIB = 8

internal fun directTestRenderer(
	glyphs: Int = TEST_GLYPHS,
	parallelMasks: Boolean = false,
): NativeAssRenderer {
	val lib =
		LibAss.load("ass")
	return NativeAssRenderer(lib, assertNotNull(lib.assLibraryInit()), glyphs, TEST_CACHE_MIB, parallelMasks)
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

internal class PackedRegion(
	private val x: Int,
	private val y: Int,
	private val columns: Int,
	private val rows: Int,
) {
	fun copyInto(
		pixels: IntArray,
		buffer: ByteBuffer,
	) {
		require(columns in 1..SURFACE_WIDTH && rows in 1..SURFACE_HEIGHT)
		require(x in 0..SURFACE_WIDTH - columns && y in 0..SURFACE_HEIGHT - rows)
		require(buffer.remaining() == rows * columns * PIXEL_BYTES)
		val source = buffer.order(ByteOrder.nativeOrder()).asIntBuffer()
		repeat(rows) { row -> source.get(pixels, (y + row) * SURFACE_WIDTH + x, columns) }
	}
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
