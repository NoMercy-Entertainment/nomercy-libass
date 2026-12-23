// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

/**
 * One bit covers 32 horizontal pixels. At most 60 bits are needed for a
 * 1920-wide surface. The native compositor marks every touched column.
 * A clear must include the last uploaded image even after skipped previews.
 */
internal class PackedColumns(
	height: Int,
) {
	private val uploaded = LongArray(height)
	private val pending = LongArray(height)
	private var active = 0L
	private var covered = 0L

	// At most 30 disjoint runs among the 60 columns.
	private val rectangles = LongArray(MAX_RUNS)
	private var length = 0

	fun row(
		y: Int,
		pixels: Long,
		span: Int,
		change: Int,
		changedTiles: Long = -1L,
	) {
		// Legacy producers may provide only the enclosing row span.
		val current =
			if (span == 0) {
				0L
			} else if (pixels != 0L) {
				pixels
			} else {
				columns(span)
			}
		val both = uploaded[y] or current
		uploaded[y] = current
		val dirty = if (change == -1) both else both and columns(change)
		pending[y] = dirty and changedTiles
		active = active or pending[y]
		covered = covered or dirty
	}

	private fun columns(span: Int): Long {
		val first = (span ushr EDGE_BITS) / TILE_WIDTH
		val end = ((span and EDGE_MASK) + TILE_WIDTH - 1) / TILE_WIDTH
		return (1L shl end) - (1L shl first)
	}

	fun reset() {
		covered = 0L
		active = 0L
		length = 0
	}

	// The full-width path already writes straight from the surface. For
	// packed rows never increase the number of GL calls to save pixels.
	fun split(area: UploadRect): Boolean {
		// Never bridge gaps in the original coverage.
		var bits = active or ((active shl 1) and (active ushr 1) and covered)
		length = 0
		if (bits == 0L || area.pixels <= BLOCK_PIXELS) return false
		val limit = batches(area)
		var calls = 0
		var pixels = 0
		while (bits != 0L) {
			val first = bits.countTrailingZeroBits()
			val end = first + (bits ushr first).inv().countTrailingZeroBits()
			val group = (1L shl end) - (1L shl first)
			bits = bits and group.inv()
			val part = trim(area, group, first, end)
			val count = batches(part)
			if (count == 0 || count > limit - calls) return false
			calls += count
			pixels += part.pixels
			rectangles[length++] = part.bits
		}
		return pixels < area.pixels
	}

	private fun trim(
		area: UploadRect,
		group: Long,
		first: Int,
		end: Int,
	): UploadRect {
		val x = maxOf(area.left, first * TILE_WIDTH)
		val stop = minOf(area.right, end * TILE_WIDTH)
		var y = area.top
		var last = area.bottom
		while (y < last && pending[y] and group == 0L) y++
		while (last > y && pending[last - 1] and group == 0L) last--
		return UploadRect(x, y, stop, last)
	}

	inline fun forEach(write: (UploadRect) -> Unit) {
		for (i in 0 until length) write(UploadRect(rectangles[i]))
	}

	// Tighten each band to the tiles it actually touches, including erases.
	inline fun plan(
		area: UploadRect,
		capacity: Int,
		write: (Int, Int, Int, Int) -> Unit,
	) {
		if (split(area)) {
			forEach { bands(it, capacity, write) }
		} else {
			bands(area, capacity, write)
		}
	}

	private inline fun bands(
		area: UploadRect,
		capacity: Int,
		write: (Int, Int, Int, Int) -> Unit,
	) {
		val maxRows = capacity / area.width
		if (area.height <= maxRows) {
			write(area.left, area.top, area.right, area.bottom)
			return
		}
		val count = 1 + (area.height - 1) / maxRows
		val mask = columns((area.left shl EDGE_BITS) or area.right)
		var y = area.top
		for (i in 1..count) {
			val end = area.top + area.height * i / count
			var touched = 0L
			for (row in y until end) touched = touched or pending[row]
			touched = touched and mask
			if (touched != 0L) {
				val x0 = maxOf(area.left, touched.countTrailingZeroBits() * TILE_WIDTH)
				val x1 = minOf(area.right, (Long.SIZE_BITS - touched.countLeadingZeroBits()) * TILE_WIDTH)
				write(x0, y, x1, end)
			}
			y = end
		}
	}

	private fun batches(area: UploadRect): Int {
		if (area.width <= 0 || area.height <= 0) return 0
		return 1 + (area.height - 1) / (BLOCK_PIXELS / area.width)
	}

	companion object {
		const val BLOCK_PIXELS = 256 * 1024 / 4
		private const val TILE_WIDTH = 32
		private const val MAX_RUNS = 30
		private const val EDGE_BITS = 16
		private const val EDGE_MASK = 0xffff
	}
}
