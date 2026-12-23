// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

/**
 * One direct surface, with changes serialized by its renderer. The player
 * must opt in after checking memory pressure.
 * No mask, bitmap or renderer reference is kept here.
 */
internal class DirectMaskBudget(
	width: Int,
	height: Int,
	spareTexture: Boolean,
	allowMotionCache: Boolean,
) {
	private val pixels = width.toLong() * height
	private val base = DEFAULT_MIB + if (spareTexture) (pixels * RGBA_BYTES / MIB).toInt() else 0

	// Retaining the extra RGBA texture costs just under 8 MiB at 1080p.
	val peakMiB = if (spareTexture) SPARE_PEAK_MIB else PEAK_MIB
	internal val adaptive = allowMotionCache && width == FULL_HD_WIDTH && height == FULL_HD_HEIGHT
	private var large = false
	private var retainUntil = -1L
	var last = -1L
		private set
	private val recent = LongArray(HISTORY)
	private var count = 0

	fun observe(
		ms: Long,
		same: Boolean,
	) {
		if (!adaptive) return
		if (same && last == ms) return
		expireRetention(ms, same)
		val gap = ms - last !in 1L..MAX_INTERVAL_MS
		val reset = gap || count == Int.MAX_VALUE
		if (!same || reset) {
			// The GL thread can reuse a still while the worker is in libass.
			// A gap here may simply mean we did not see those redundant draws.
			large = false
			count = 0
		}
		last = ms
		recent[count % recent.size] = ms
		count++
	}

	private fun expireRetention(
		ms: Long,
		same: Boolean,
	) {
		val expired = ms > retainUntil || ms < last
		if (!same || expired) retainUntil = -1
	}

	fun composed(maskPixels: Int) {
		// Count each layer separately. Even overlapping masks cost cache space.
		large = maskPixels.toLong() * AREA_DENOMINATOR >= pixels * AREA_NUMERATOR
	}

	fun limit(
		original: Int,
		ms: Long,
	): Int =
		when {
			original != DEFAULT_MIB -> original
			adaptive && (large || ms in 0..retainUntil) -> peakMiB
			else -> base
		}

	fun retain(target: Long) {
		retainUntil = target
	}

	// Only extrapolate a steady stream. A duplicate preview and GL draw at
	// the same PTS count once. Predicted timestamps never select visible pixels.
	fun samples(
		ms: Long,
		next: Long,
	): LongArray? {
		if (!adaptive || last != ms) return null
		if (count < recent.size || next - ms !in PREVIEW_DELAY_MS) return null
		val first = count % recent.size
		val origin = recent[first]
		val intervals = recent.size - 1
		val span = ms - origin
		return if (steady(first, span, intervals)) {
			regularSamples(first, next - origin) ?: measuredSamples(ms, next, span, intervals)
		} else {
			null
		}
	}

	private fun steady(
		first: Int,
		span: Long,
		intervals: Int,
	): Boolean {
		if (span !in MIN_INTERVAL_MS * intervals..MAX_INTERVAL_MS * intervals) return false
		for (i in 1 until intervals) {
			val actual = recent[(first + i) % recent.size] - recent[first]
			if (kotlin.math.abs(actual * intervals - i * span) > intervals) return false
		}
		return true
	}

	private fun measuredSamples(
		ms: Long,
		next: Long,
		span: Long,
		intervals: Int,
	): LongArray {
		// An unusual or ambiguous rate keeps the original measured interval.
		val step = ((next - ms) * intervals + span - 1) / span
		return LongArray(PREVIEW_COUNT) { ms + ((step + it) * span + intervals / 2) / intervals }
	}

	// The GL path truncates media PTS to whole milliseconds. Over twelve
	// intervals both 24 and 24000/1001 fps can span exactly 500 ms.
	// Match every time bin before extrapolating beyond that window.
	private fun regularSamples(
		first: Int,
		delay: Long,
	): LongArray? {
		val origin = recent[first]
		var result: LongArray? = null
		for (rate in RATES) {
			// A negative entry represents the NTSC fractional frame rate.
			val fps = kotlin.math.abs(rate)
			val period = if (rate < 0) NTSC_PERIOD else WHOLE_PERIOD
			val phase = phaseFor(first, fps, period) ?: continue
			if (result != null) return null
			val step = (delay * fps - phase + period - 1) / period
			result = LongArray(PREVIEW_COUNT) { origin + (phase + (step + it) * period) / fps }
		}
		return result
	}

	// Phase is relative to the first timestamp in units of 1/fps ms.
	// Every truncated timestamp gives a half-open interval for it.
	private fun phaseFor(
		first: Int,
		fps: Int,
		period: Long,
	): Long? {
		var low = 0L
		var high = fps.toLong()
		for (i in 1 until recent.size) {
			val elapsed = recent[(first + i) % recent.size] - recent[first]
			val phase = elapsed * fps - i * period
			low = maxOf(low, phase)
			high = minOf(high, phase + fps)
			if (low >= high) return null
		}
		return (low + high) / 2
	}

	private companion object {
		const val DEFAULT_MIB = 8
		const val PEAK_MIB = 24
		const val SPARE_PEAK_MIB = 32
		const val MIB = 1024 * 1024
		const val RGBA_BYTES = 4
		const val FULL_HD_WIDTH = 1920
		const val FULL_HD_HEIGHT = 1080
		const val AREA_NUMERATOR = 2L
		const val AREA_DENOMINATOR = 3L
		const val HISTORY = 13
		const val MIN_INTERVAL_MS = 12L
		const val MAX_INTERVAL_MS = 100L
		const val PREVIEW_COUNT = 4
		const val NTSC_PERIOD = 1001L
		const val WHOLE_PERIOD = 1000L
		val PREVIEW_DELAY_MS = 500L..3000L
		val RATES = intArrayOf(24, -24, 25, 30, -30, 48, -48, 50, 60, -60, 72)
	}
}
