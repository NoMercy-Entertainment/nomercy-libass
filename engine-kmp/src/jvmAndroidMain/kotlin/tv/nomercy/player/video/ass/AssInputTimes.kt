// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

/**
 * Bounded, per-effect presentation timestamps from compressed video input.
 * The decoder may receive B-frames in any order. Never retain a codec buffer,
 * acquire the mask writer lock, or call the renderer on the playback thread.
 */
public class AssInputTimes {
	private val samples = LongArray(CAPACITY)
	private var length = 0
	private var cursor = 0
	private var pausedOriginUs = -1L

	@Synchronized
	public fun offer(presentationTimeUs: Long) {
		if (presentationTimeUs < 0) return
		samples[cursor] = presentationTimeUs / MICROS_PER_MILLI
		cursor = (cursor + 1) % samples.size
		if (length < samples.size) length++
	}

	@Synchronized
	public fun reset() {
		cursor = 0
		length = 0
		pausedOriginUs = -1L
	}

	/**
	 * A paused frame and the decoded successor already prepared by Media3
	 * establish a local phase even when compressed samples arrive out of order.
	 * Do not publish estimates into the input ring.
	 */
	@Synchronized
	public fun confirmPaused(
		displayedUs: Long,
		preparedUs: Long,
	): Boolean {
		val paired =
			displayedUs >= 0L &&
				preparedUs > displayedUs &&
				preparedUs - displayedUs in PAIR_INTERVAL_US
		pausedOriginUs = if (paired) preparedUs else -1L
		return paired
	}

	// Only the paused 24000/1001 worker may speculate through a short
	// reorder hole. Every submitted future timestamp must agree with the
	// decoded pair. A prediction is still only readable by its exact PTS.
	@Synchronized
	internal fun canPrime(
		originUs: Long,
		last: Long,
	): Boolean {
		if (originUs < 0L) return false
		val anchor = originUs / MICROS_PER_MILLI
		if (atTail(anchor, last, paused = true)) return true
		return originUs == pausedOriginUs && last >= anchor && consistentWithPause(originUs, anchor, last)
	}

	private fun consistentWithPause(
		originUs: Long,
		anchor: Long,
		last: Long,
	): Boolean {
		var nearest = Long.MAX_VALUE
		for (i in 0 until length) {
			val value = samples[i]
			if (value <= last) continue
			if (!fitsPhase(value - anchor, originUs % MICROS_PER_MILLI)) return false
			nearest = minOf(nearest, value)
		}
		return nearest == Long.MAX_VALUE || nearest - last in REORDER_WINDOW_MS
	}

	// Express the elapsed time in 1/24000 ms units. One film frame
	// spans 1001 ms / 24, with just over a millisecond of input tolerance.
	private fun fitsPhase(
		elapsed: Long,
		fractionUs: Long,
	): Boolean {
		if (elapsed > MAX_LOOKAHEAD_MS) return false
		val phase = elapsed * UNITS_PER_MS - fractionUs * UNITS_PER_US
		val distance = (phase + FRAME_UNITS / 2) / FRAME_UNITS
		val error = phase - distance * FRAME_UNITS
		return distance > 0L && error in -PHASE_TOLERANCE..PHASE_TOLERANCE
	}

	// A worker may look past the last compressed sample on an established
	// clock, never across a known gap, missing anchor or reset.
	@Synchronized
	internal fun atTail(
		anchor: Long,
		last: Long,
		paused: Boolean = false,
	): Boolean {
		var found = false
		for (i in 0 until length) {
			val value = samples[i]
			if (value == anchor) found = true
			if (value > last) return false
		}
		return found && (last > anchor || (paused && last == anchor))
	}

	// Only repair a one-millisecond slip with an actual, unambiguous
	// decoder timestamp. A wider divergence is a normal cache miss.
	@Synchronized
	internal fun observed(ms: Long): Long? {
		if (ms < 0) return null
		var match = -1L
		for (i in 0 until length) {
			val value = samples[i]
			if (value - ms !in -1L..1L) continue
			if (match >= 0 && value != match) return null
			match = value
		}
		return if (match >= 0) match else null
	}

	// Only advance from a known sample through consecutive video times.
	// Wait for input if the decoder has not yet been given the next frame.
	@Synchronized
	internal fun next(ms: Long): Long? {
		var found = false
		var nearest = Long.MAX_VALUE
		for (i in 0 until length) {
			val value = samples[i]
			if (value == ms) found = true
			if (value > ms && value < nearest) nearest = value
		}
		return if (found && nearest - ms in ADJACENT_MS) nearest else null
	}

	private companion object {
		const val CAPACITY = 96
		const val MICROS_PER_MILLI = 1000L
		const val UNITS_PER_US = 24L
		const val UNITS_PER_MS = UNITS_PER_US * MICROS_PER_MILLI
		const val FRAME_UNITS = 1_001_000L
		const val PHASE_TOLERANCE = 24_024L
		const val MAX_LOOKAHEAD_MS = 4004L
		val PAIR_INTERVAL_US = 40_708L..42_708L
		val REORDER_WINDOW_MS = 40L..168L
		val ADJACENT_MS = 40L..43L
	}
}
