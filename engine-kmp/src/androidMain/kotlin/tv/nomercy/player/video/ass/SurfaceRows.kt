// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import java.nio.ByteBuffer

private const val EDGE_BITS = 16
private const val EDGE_MASK = 0xffff

/** Track actual texture coverage, including pixels that need erasing. */
internal class SurfaceRows(
	private val surface: SurfaceBuffers,
) {
	private val width = surface.width
	private val height = surface.height
	private val rows = surface.rows

	// Each entry is [left, right) packed into one Int. Zero means no coverage.
	// Until the first successful upload the entire GL texture is undefined.
	private var uploaded = IntArray(height) { width }
	private var pending = IntArray(height)

	// Only the last submitted texture and the current CPU image matter.
	// Previewing a different PTS must never shrink the area to erase.
	private var uploadedTop = 0
	private var uploadedEnd = height
	private var top = height
	private var endRow = 0

	val visible: Boolean get() = top < height

	fun scan() {
		top = firstOccupied()
		endRow = if (visible) afterLastOccupied() else 0
	}

	private fun firstOccupied(): Int {
		// The first height bytes hold one occupancy flag per row. Scan
		// eight at once without touching the column metadata that follows.
		var first = 0
		while (first <= height - Long.SIZE_BYTES && rows.getLong(first) == 0L) first += Long.SIZE_BYTES
		while (first < height && rows.get(first).toInt() == 0) first++
		return first
	}

	private fun afterLastOccupied(): Int {
		val first = top
		var end = height
		while (end - first >= Long.SIZE_BYTES && rows.getLong(end - Long.SIZE_BYTES) == 0L) end -= Long.SIZE_BYTES
		while (end > first && rows.get(end - 1).toInt() == 0) end--
		return end
	}

	private fun rowSpan(y: Int): Int =
		when (rows.get(y).toInt()) {
			0 -> 0
			2 -> rows.getInt(height + Int.SIZE_BYTES * y)
			else -> width // Legacy JNI only signals occupancy.
		}

	private var start = -1
	private var left = width
	private var right = 0

	private fun clearRun() {
		start = -1
		left = width
		right = 0
	}

	private fun include(
		y: Int,
		current: Int,
		previous: Int,
	) {
		if (start == -1) start = y
		if (current != 0) left = minOf(left, current ushr EDGE_BITS)
		if (previous != 0) left = minOf(left, previous ushr EDGE_BITS)
		right = maxOf(right, current and EDGE_MASK, previous and EDGE_MASK)
	}

	private fun changedSpan(
		y: Int,
		changes: ByteBuffer?,
	): Int {
		val span = rowSpan(y)
		pending[y] = span
		if (changes == null) return -1
		val delta = changes.getInt(y * Int.SIZE_BYTES)
		val mask = if (span == 0) 0L else rows.getLong(height * ROW_BYTES + y * Long.SIZE_BYTES)
		surface.columns?.row(y, mask, span, delta, changes.getLong((height + y) * Long.SIZE_BYTES))
		return delta
	}

	private fun previousSpan(
		y: Int,
		delta: Int,
	): Int = if (delta == -1 && y in uploadedTop until uploadedEnd) uploaded[y] else 0

	inline fun visit(
		regions: Boolean,
		changes: ByteBuffer?,
		valid: Boolean,
		write: (UploadRect) -> Unit,
	) {
		val groups = if (changes != null) surface.columns else null
		groups?.reset()
		clearRun()
		val bottom = maxOf(endRow, uploadedEnd)
		for (y in minOf(top, uploadedTop) until bottom) {
			val delta = changedSpan(y, changes)
			val current = if (delta == -1) pending[y] else delta
			val previous = previousSpan(y, delta)
			if (current != 0 || previous != 0) {
				include(y, current, previous)
			} else if (start != -1) {
				flush(y, regions, groups.takeIf { valid }, write)
				groups?.reset()
				clearRun()
			}
		}
		if (start != -1) flush(bottom, regions, groups.takeIf { valid }, write)
	}

	private inline fun flush(
		end: Int,
		regions: Boolean,
		groups: PackedColumns?,
		write: (UploadRect) -> Unit,
	) {
		val area =
			if (regions) UploadRect(left, start, right, end) else UploadRect(0, start, width, end)
		val large = area.width < width && area.pixels > PackedColumns.BLOCK_PIXELS
		if (large && groups != null) {
			groups.plan(area, surface.staging.capacity) { x0, y0, x1, y1 ->
				write(UploadRect(x0, y0, x1, y1))
			}
		} else {
			write(area)
		}
	}

	fun invalidate() {
		uploaded.fill(width)
		uploadedTop = 0
		uploadedEnd = height
	}

	fun commit() {
		uploadedTop = top
		uploadedEnd = endRow
		val old = uploaded
		uploaded = pending
		pending = old
	}
}
