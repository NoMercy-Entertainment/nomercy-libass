// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import java.nio.ByteBuffer

/** Pack disjoint rectangles into a reusable block before the GL write. */
internal class SurfaceStaging(
	private val surface: SurfaceBuffers,
) {
	private val width = surface.width
	private var staging: ByteBuffer? = null
	private var bounds: LongArray? = null
	private var length = 0
	private var largest = 0
	var adaptive = false
	val capacity: Int get() = stagingBuffer().capacity() / RGBA_BYTES
	var prepared = false
		private set
	var stagedPixels = 0
		private set
	var drawCopyPixels = 0
		private set

	fun discard() {
		prepared = false
	}

	fun startDraw() {
		drawCopyPixels = 0
		if (!prepared) stagedPixels = 0
	}

	fun begin() {
		// At most one rectangle per row. Splitting never increases
		// the original number of batches.
		if (bounds == null) bounds = LongArray(surface.height)
		length = 0
		largest = 0
		stagedPixels = 0
	}

	private fun needsCopy(area: UploadRect): Boolean = area.width != width && area.height > 1

	fun add(area: UploadRect) {
		if (needsCopy(area)) {
			val batch = area.width * minOf(area.height, capacity / area.width)
			if (batch > stagedPixels) {
				largest = length
				stagedPixels = batch
			}
		}
		checkNotNull(bounds)[length++] = area.bits
	}

	fun stage() {
		if (stagedPixels > 0) {
			val rects = checkNotNull(bounds)
			val first = UploadRect(rects[largest])
			pack(largest, 0, 0, stagedPixels)
			// A partial first rectangle will reuse the block immediately.
			if (first.pixels == stagedPixels) packRemaining(rects)
		}
		prepared = true
	}

	private fun packRemaining(rects: LongArray) {
		var prefix = 1
		for (i in 1 until length) {
			val part = UploadRect(rects[i])
			if (needsCopy(part) && part.pixels <= capacity - stagedPixels) {
				pack(i, prefix, stagedPixels, part.pixels)
				stagedPixels += part.pixels
				prefix++
			}
		}
	}

	private fun pack(
		index: Int,
		prefix: Int,
		packed: Int,
		pixels: Int,
	) {
		val rects = checkNotNull(bounds)
		val part = UploadRect(rects[index])
		val offset = (part.top * width + part.left) * RGBA_BYTES
		val block = stagingBuffer()
		block.clear()
		block.position(packed * RGBA_BYTES)
		// JNI addresses the start of the view, ignoring its position.
		val target = if (packed == 0) block else block.slice()
		check(surface.copy(target, offset, part.width * RGBA_BYTES, pixels / part.width))
		rects[index] = rects[prefix]
		rects[prefix] = part.bits
	}

	private fun stagingBuffer(): ByteBuffer {
		staging?.let { return it }
		// Motion frames on a guarded 1080p surface can otherwise require
		// over a dozen GL calls. Keep the existing split decisions so the
		// larger batch never uploads more empty space. Allocate once.
		val small = PackedColumns.BLOCK_PIXELS * RGBA_BYTES
		val block =
			if (!adaptive) {
				ByteBuffer.allocateDirect(small)
			} else {
				try {
					ByteBuffer.allocateDirect(SURFACE_MIB)
				} catch (_: OutOfMemoryError) {
					ByteBuffer.allocateDirect(small)
				}
			}
		staging = block
		return block
	}

	fun drawPrepared(write: (Int, Int, Int, Int, ByteBuffer) -> Unit) {
		prepared = false
		val rects = checkNotNull(bounds)
		val view = surface.rgba.duplicate()
		var packed = 0
		for (i in 0 until length) {
			val part = UploadRect(rects[i])
			surface.select(view, part)
			val offset = if (packed < stagedPixels) packed * RGBA_BYTES else -1
			draw(part, view, offset, write)
			packed += part.pixels
		}
	}

	fun draw(
		area: UploadRect,
		source: ByteBuffer,
		stagedOffset: Int,
		write: (Int, Int, Int, Int, ByteBuffer) -> Unit,
	) {
		val columns = area.width
		val count = area.height
		if (columns == width || count == 1) {
			write(area.left, area.top, columns, count, source)
			return
		}
		val block = stagingBuffer()
		val bytes = columns * RGBA_BYTES
		val rowsPerBatch = block.capacity() / bytes
		var done = 0
		while (done < count) {
			val batch = minOf(rowsPerBatch, count - done)
			val staged = stagedOffset >= 0 && done == 0
			if (!staged) {
				val offset = source.position() + done * width * RGBA_BYTES
				check(surface.copy(block, offset, bytes, batch))
				drawCopyPixels += columns * batch
			}
			block.clear()
			if (staged) block.position(stagedOffset)
			block.limit(block.position() + bytes * batch)
			write(area.left, area.top + done, columns, batch, block)
			done += batch
		}
	}
}
