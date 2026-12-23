// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

// A static vector clip may be rasterized and blurred again on every call to
// libass. Only reuse the last output within a single proven static interval.
// The native parser remains authoritative for all text, shaping and painting.
internal class StaticAssSpans(
	private val boundaries: LongArray,
	private val animated: BooleanArray,
	private val clipStarts: BooleanArray,
	private val blurredClips: Set<Long>,
	private val movingDrawings: Map<Long, Int>,
	private val bursts: LongArray,
) {
	// Spend speculative time only around groups of moving vector drawings.
	// These times control scheduling only, never which frame is displayed.
	fun nearBurst(ms: Long): Boolean {
		if (bursts.isEmpty()) return false
		val i = java.util.Arrays.binarySearch(bursts, ms - BURST_TRAIL_MS)
		val next = if (i < 0) -i - 1 else i
		return next < bursts.size && bursts[next] <= ms + BURST_LEAD_MS
	}

	private fun indexAt(previous: Long): Int {
		// Avoid first-use initialization of Kotlin's array helpers in the
		// draw loop. On Android this took longer than a 24 fps frame.
		val result = java.util.Arrays.binarySearch(boundaries, previous)
		return if (result < 0) -result - 2 else result
	}

	// Only spend idle time on a new clipped still. Leave a quarter second
	// of slack for the preview worker to return to its regular queue.
	fun upcomingStill(ms: Long): Long? {
		val i = previewStart(ms, STILL_WINDOW) ?: return null
		return if (clipStarts[i] && !animated[i]) boundaries[i] else null
	}

	// Several brief clip changes can precede a large blurred drawing.
	// Use the last long still before that sequence. Never skip an
	// animation or advance the displayed frame across a boundary.
	fun upcomingBlurredClip(ms: Long): LongArray? {
		if (blurredClips.isEmpty()) return null
		val start = previewStart(ms, BLUR_WINDOW) ?: return null
		return blurEnd(start, ms)?.let { boundaries.copyOfRange(start, it) }
	}

	// Limit speculation to a short, uninterrupted series of static clips.
	private fun blurEnd(
		start: Int,
		ms: Long,
	): Int? {
		val limit = minOf(start + MAX_CLIPS, boundaries.lastIndex)
		for (j in start until limit) {
			val next = boundaries[j]
			if (!canWarmClip(j, ms)) break
			if (next in blurredClips) return afterBlur(j, ms)
			if (boundaries[j + 1] - next > MAX_CLIP_MS) return null
		}
		return null
	}

	private fun canWarmClip(
		index: Int,
		ms: Long,
	): Boolean {
		if (animated[index] || !clipStarts[index]) return false
		return boundaries[index] - ms <= BLUR_HORIZON_MS
	}

	// Include one nearby static update to the same artwork.
	private fun afterBlur(
		index: Int,
		ms: Long,
	): Int {
		val following = index + 1
		if (following == boundaries.lastIndex || animated[following]) return following
		val update = boundaries[following]
		val close = update - boundaries[index] <= MAX_UPDATE_MS && update - ms <= BLUR_HORIZON_MS
		return if (close) following + 1 else following
	}

	// A dense group can be followed immediately by a more expensive one.
	// Only borrow time from the last still before motion. Do not warm a
	// different scene across an intervening silence or ordinary dialogue.
	fun upcomingMotion(ms: Long): Long? {
		if (movingDrawings.isEmpty()) return null
		val i = previewStart(ms, MOTION_WINDOW) ?: return null
		return motionTarget(i, ms)
	}

	private fun motionTarget(
		i: Int,
		ms: Long,
	): Long? {
		val next = boundaries[i]
		val score = movingDrawings[next] ?: return null
		val second = boundaries[i + 1]
		return if (second - ms <= MOTION_HORIZON_MS && (movingDrawings[second] ?: 0) > score) second else next
	}

	private fun previewStart(
		ms: Long,
		window: LongRange,
	): Int? {
		val i = indexAt(ms)
		if (i < 0 || i + 1 >= boundaries.lastIndex) return null
		return if (!animated[i] && boundaries[i + 1] - ms in window) i + 1 else null
	}

	fun sameStill(
		previous: Long,
		now: Long,
	): Boolean {
		val index = indexAt(previous)
		return index >= 0 &&
			index < boundaries.size - 1 &&
			!animated[index] &&
			now >= boundaries[index] &&
			now < boundaries[index + 1]
	}

	companion object {
		private const val BURST_TRAIL_MS = 2000L
		private const val BURST_LEAD_MS = 2500L
		private const val MAX_CLIPS = 16
		private const val MAX_CLIP_MS = 400L
		private const val MAX_UPDATE_MS = 500L
		private const val BLUR_HORIZON_MS = 2000L
		private const val MOTION_HORIZON_MS = 3000L
		private val STILL_WINDOW = 250L..500L
		private val BLUR_WINDOW = 400L..750L
		private val MOTION_WINDOW = 500L..750L
		private val time = Regex("""[0-9]:[0-5][0-9]:[0-5][0-9]\.[0-9]{2}""")
		private const val HOUR_MS = 3_600_000L
		private const val MINUTE_MS = 60_000L
		private const val SECOND_MS = 1000L
		private const val CENTISECOND_MS = 10L

		private const val MINUTES = 2
		private const val SECONDS = 5
		private const val CENTISECONDS = 8
		private const val RADIX = 10

		private fun pair(
			s: String,
			offset: Int,
		): Int = s[offset].digitToInt() * RADIX + s[offset + 1].digitToInt()

		internal fun millis(s: String): Long? {
			if (!time.matches(s)) return null
			return s[0].digitToInt() * HOUR_MS + pair(s, MINUTES) * MINUTE_MS +
				pair(s, SECONDS) * SECOND_MS + pair(s, CENTISECONDS) * CENTISECOND_MS
		}

		fun index(content: ByteArray): StaticAssSpans? = AssSpanIndex.read(content)
	}
}
