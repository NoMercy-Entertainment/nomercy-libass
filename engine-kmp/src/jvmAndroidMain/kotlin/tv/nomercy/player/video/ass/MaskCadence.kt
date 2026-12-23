// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

// Read-ahead hints only. Display always requires an exact timestamp.
// The queue monitor serializes observations and prediction.
internal class MaskCadence(
	private val inputs: AssInputTimes?,
) {
	private val history = LongArray(CYCLE_FRAMES)
	private val regular = BooleanArray(CYCLE_FRAMES)
	private var cursor = 0
	private var count = 0
	private var pausedAt = -1L
	var current = -1L
		private set

	fun reset() {
		count = 0
		current = -1L
		pausedAt = -1L
	}

	fun canStart(ms: Long): Boolean {
		if (current < 0L || current != ms) return false
		return if (inputs == null) count > CYCLE_FRAMES else inputs.next(ms) != null
	}

	fun matchesPause(timeUs: Long): Boolean = inputs != null && current == timeUs / MICROS_PER_MS

	fun isolatedSlip(
		ms: Long,
		predicted: Long,
	): Boolean {
		if (ms - current !in ADJACENT_MS) return false
		return ms == predicted - 1L || ms == predicted + 1L
	}

	fun record(ms: Long) {
		if (ms == current) return
		val step = ms - current
		if (ms < current || step > MAX_STEP_MS) pausedAt = -1L
		val elapsed = ms - history[cursor]
		if (!continuous(step, elapsed)) count = 0
		val match = updatePhase(ms, elapsed)
		current = ms
		cursor = (cursor + 1) % CYCLE_FRAMES
		if (count == CYCLE_FRAMES - 1 && consistentFirstCycle()) regular.fill(true)
		count = if (match) CYCLE_FRAMES + 1 else minOf(CYCLE_FRAMES, count + 1)
	}

	private fun updatePhase(
		ms: Long,
		elapsed: Long,
	): Boolean {
		val established = count >= CYCLE_FRAMES
		val match = established && elapsed == CYCLE_MS
		// Smooth an isolated truncation only once. A persistent phase change
		// must be relearned rather than repeated 24 frames later.
		val smooth = established && regular[cursor]
		val slip = !match && elapsed in ROUNDING_WINDOW
		history[cursor] = if (smooth && slip) history[cursor] + CYCLE_MS else ms
		regular[cursor] = match
		return match
	}

	// A 41 ms step next to a single off-grid timestamp can shrink to 40 ms.
	private fun continuous(
		step: Long,
		elapsed: Long,
	): Boolean {
		if (step in REGULAR_STEP_MS) return true
		if (count < CYCLE_FRAMES || step != ADJACENT_MS.first) return false
		return elapsed in ROUNDING_WINDOW
	}

	// A seek can start at any fractional millisecond. For a single
	// 24000/1001 clock all rounding errors must fit inside one millisecond.
	// Check once per restart, before trusting a prediction in cycle two.
	private fun consistentFirstCycle(): Boolean {
		val origin = history[cursor]
		var min = 0L
		var max = 0L
		for (i in 1 until history.size) {
			val delta = history[(cursor + i) % history.size] - origin
			val error = delta * history.size - i * CYCLE_MS
			min = minOf(min, error)
			max = maxOf(max, error)
			if (max - min >= history.size) return false
		}
		return true
	}

	// Drain the first cycle after a pause to avoid competing with resume.
	fun limit(paused: Boolean): Int {
		if (paused) pausedAt = current
		val stable = inputs != null && count > CYCLE_FRAMES
		val drained = pausedAt < 0L || current - pausedAt > CYCLE_MS
		val extend = stable && drained
		return if (paused || extend) MAX_FRAMES else CYCLE_FRAMES
	}

	fun predict(
		originUs: Long,
		last: Long,
		queued: Int,
	): Long? {
		val estimate = if (originUs >= 0L) paused(originUs, last, queued) else playing(last, queued)
		return estimate?.takeIf { it - last in REGULAR_STEP_MS }
	}

	private fun paused(
		originUs: Long,
		last: Long,
		queued: Int,
	): Long? {
		if (inputs?.canPrime(originUs, last) != true) return null
		// Preserve the fractional origin without multiplying a full timestamp.
		val delta = originUs % MICROS_PER_MS * CYCLE_FRAMES + (queued + 1) * CYCLE_MS * MICROS_PER_MS
		return current + (delta + CYCLE_FRAMES / 2) / (CYCLE_FRAMES * MICROS_PER_MS)
	}

	private fun playing(
		last: Long,
		queued: Int,
	): Long? {
		if (count <= CYCLE_FRAMES || inputs?.atTail(current, last) == false) return null
		val cycle = 1 + queued / CYCLE_FRAMES
		return history[(cursor + queued) % CYCLE_FRAMES] + cycle * CYCLE_MS
	}

	companion object {
		const val CYCLE_FRAMES = 24
		const val MAX_FRAMES = 2 * CYCLE_FRAMES
		private const val MICROS_PER_MS = 1000L
		private const val CYCLE_MS = 1001L
		private const val MAX_STEP_MS = 43L
		private val ADJACENT_MS = 40L..MAX_STEP_MS
		private val REGULAR_STEP_MS = 41L..MAX_STEP_MS
		private val ROUNDING_WINDOW = (CYCLE_MS - 1)..(CYCLE_MS + 1)
	}
}
