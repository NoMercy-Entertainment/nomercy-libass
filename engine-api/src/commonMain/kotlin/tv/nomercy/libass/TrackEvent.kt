// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

/**
 * One line of a track that comes in parts.
 *
 * [number] is the place in the whole script, from 0; a line that comes twice is drawn once.
 * [data] is `number,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text`.
 */
public data class TrackEvent(
	val number: Int,
	val startMs: Long,
	val durationMs: Long,
	val data: String,
)

/** A renderer that takes a track as its header first and its lines later. */
public interface EventTrackRenderer {
	/** Opens a track from a script without event lines. It replaces the loaded track. */
	public fun loadHeader(header: ByteArray)

	public fun addEvents(events: List<TrackEvent>)

	/** Drops the lines that ended before [positionMs]; they can be added again. */
	public fun dropEventsBefore(positionMs: Long)

	public fun clearEvents()
}
