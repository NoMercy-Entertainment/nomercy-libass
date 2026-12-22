// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

/**
 * Detect sustained native raster work even when ASS contains no moving
 * drawings. A GL preview hit alone says nothing about the time it took.
 * This only advises the existing 1080p cache and exact-PTS mask queue.
 */
internal class RasterPressure {
	private var owner: Any? = null
	private var last = -1L
	private var history = 0
	private var motion = 0
	private var through = -1L

	// Future masks may be prepared up to the deadline. The live draw
	// must also follow the last consumed picture without a seek.
	@Synchronized
	fun keepPeak(
		id: Any,
		ms: Long,
		eligible: Boolean,
	): Boolean = eligible && owner === id && ms in last..through && ms - last <= 100L

	// Future masks never advance this clock. Exact replays of a known
	// animation can maintain an existing peak, never initiate one.
	fun replayed(
		id: Any,
		ms: Long,
		animated: Boolean = false,
	) {
		observe(id, ms, 0L, changed = animated, eligible = true)
	}

	@Synchronized
	fun observe(
		id: Any,
		ms: Long,
		elapsedNs: Long,
		changed: Boolean,
		eligible: Boolean,
	): Boolean {
		if (!eligible || ms < 0L || owner !== id || ms < last || ms - last > 100L) {
			history = 0
			motion = 0
			through = -1L
			owner = if (eligible && ms >= 0L) id else null
			last = -1L
		}
		if (owner == null) return false
		if (ms == last) return false
		last = ms
		val slow = changed && elapsedNs >= 20_000_000L
		history = ((history shl 1) and 15) or (if (slow) 1 else 0)
		motion = ((motion shl 1) and 15) or (if (changed) 1 else 0)
		// A warm cache makes the same animation cheap. Expiring solely
		// on cost evicts its working set every two seconds (8010 E10).
		if (ms <= through && changed && Integer.bitCount(motion) >= 3) {
			through = ms + 2_000L
		}
		if (slow && Integer.bitCount(history) >= 3) {
			through = ms + 2_000L
			return true
		}
		return false
	}

	@Synchronized
	fun covers(
		id: Any,
		ms: Long,
	): Boolean = owner === id && ms >= last && ms <= through
}
