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
	): Boolean = eligible && owner === id && ms in last..through && ms - last <= MAX_STEP_MS

	// Future masks never advance this clock. Exact replays of a known
	// animation can maintain an existing peak, never initiate one.
	fun replayed(
		id: Any,
		ms: Long,
		animated: Boolean = false,
	) {
		observe(id, ms, 0L, changed = animated)
	}

	private fun restart(id: Any?) {
		history = 0
		motion = 0
		through = -1L
		owner = id
		last = -1L
	}

	// A null owner disables monitoring and drops the previous cache window.
	@Synchronized
	fun observe(
		id: Any?,
		ms: Long,
		elapsedNs: Long,
		changed: Boolean,
	): Boolean {
		if (id == null || ms < 0L) {
			restart(null)
			return false
		}
		if (owner !== id || !continuous(ms)) restart(id)
		if (ms == last) return false
		last = ms
		return updateWindow(ms, elapsedNs, changed)
	}

	private fun continuous(ms: Long): Boolean = ms >= last && ms - last <= MAX_STEP_MS

	private fun updateWindow(
		ms: Long,
		elapsedNs: Long,
		changed: Boolean,
	): Boolean {
		val slow = changed && elapsedNs >= SLOW_RASTER_NS
		history = append(history, slow)
		motion = append(motion, changed)
		// Warm replays can maintain a peak but cannot start one.
		val expand = slow && frequent(history)
		val retain = changed && ms <= through && frequent(motion)
		if (expand || retain) through = minOf(ms, Long.MAX_VALUE - WARM_MS) + WARM_MS
		return expand
	}

	private fun frequent(bits: Int): Boolean = Integer.bitCount(bits) >= REQUIRED_SAMPLES

	private fun append(
		bits: Int,
		sample: Boolean,
	): Int = ((bits shl 1) and WINDOW_MASK) or (if (sample) 1 else 0)

	@Synchronized
	fun covers(
		id: Any,
		ms: Long,
	): Boolean = owner === id && ms >= last && ms <= through

	private companion object {
		const val MAX_STEP_MS = 100L
		const val SLOW_RASTER_NS = 20_000_000L
		const val WARM_MS = 2_000L
		const val WINDOW_MASK = 0b1111
		const val REQUIRED_SAMPLES = 3
	}
}
