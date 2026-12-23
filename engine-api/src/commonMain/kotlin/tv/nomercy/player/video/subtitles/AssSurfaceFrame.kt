// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.subtitles

/**
 * One composited frame, and what a surface has to do about it.
 *
 * [slot] and [generation] together identify the buffer: the compositor rotates
 * between two and replaces both on a resize, so a surface keeping its own copy
 * per buffer needs both to know whether the copy it has belongs to the pixels
 * it is being handed.
 *
 * [changed] is the only part that differs from what that buffer held last time
 * it was handed out. A surface that must convert these pixels into some other
 * arrangement — the desktop turns them into bytes for Skia — converts those
 * rows and leaves the rest of its copy alone. It is only valid until the next
 * frame; the compositor reuses it.
 */
public class AssSurfaceFrame internal constructor(
	public val pixels: IntArray,
	public val slot: Int,
	public val generation: Int,
	public val changed: AssChangedRows,
)

/**
 * Which columns of which rows are not what they were.
 *
 * A span per row rather than one rectangle, because the rectangle enclosing a
 * sign in a top corner and a lyric along the bottom is the whole screen. The
 * box would say every row is dirty when two bands of them are, and the surface
 * copying it would pay for the empty middle on every frame of an opening.
 *
 * Inclusive on both ends. A row whose right is less than its left is a row
 * nothing touched, and rows outside [top]..[bottom] were never touched at all.
 */
public class AssChangedRows internal constructor(
	private val left: IntArray,
	private val right: IntArray,
) {
	public var top: Int = left.size
		private set

	public var bottom: Int = -1
		private set

	public val isEmpty: Boolean get() = top > bottom

	internal val capacity: Int get() = left.size

	public fun leftAt(row: Int): Int = left[row]

	public fun rightAt(row: Int): Int = right[row]

	internal fun reset() {
		// Only the rows that were in use. Clearing all of them would be the
		// full-height pass this class exists to avoid, every frame.
		for (row in top..bottom) {
			left[row] = EMPTY_LEFT
			right[row] = EMPTY_RIGHT
		}
		top = left.size
		bottom = -1
	}

	internal fun include(
		row: Int,
		from: Int,
		to: Int,
	) {
		if (from > to) return
		if (left[row] > right[row]) {
			left[row] = from
			right[row] = to
		} else {
			if (from < left[row]) left[row] = from
			if (to > right[row]) right[row] = to
		}
		if (row < top) top = row
		if (row > bottom) bottom = row
	}

	internal fun replaceWith(other: AssChangedRows) {
		reset()
		absorb(other)
	}

	internal fun absorb(other: AssChangedRows) {
		if (other.isEmpty) return
		for (row in other.top..other.bottom) {
			include(row, other.left[row], other.right[row])
		}
	}

	internal companion object {
		fun forHeight(height: Int): AssChangedRows =
			AssChangedRows(
				IntArray(height) { EMPTY_LEFT },
				IntArray(height) { EMPTY_RIGHT },
			)

		fun none(): AssChangedRows = forHeight(0)

		private const val EMPTY_LEFT = 1
		private const val EMPTY_RIGHT = 0
	}
}
