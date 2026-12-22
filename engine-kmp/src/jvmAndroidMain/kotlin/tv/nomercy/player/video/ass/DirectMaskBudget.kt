// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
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
    private val pixels = width * height
    private val base = 8 + if (spareTexture) pixels * 4 / (1024 * 1024) else 0
    // Retaining the extra RGBA texture costs just under 8 MiB at 1080p.
    val peakMiB = if (spareTexture) 32 else 24
    internal val adaptive = allowMotionCache && width == 1920 && height == 1080
    private var large = false
    private var retainUntil = -1L
    var last = -1L
        private set
    private val recent = LongArray(13)
    private var count = 0

    fun observe(ms: Long, same: Boolean) {
        if (!adaptive) return
        if (same && last == ms) return
        if (ms > retainUntil) retainUntil = -1
        if (!same || ms - last !in 1L..100L || count == Int.MAX_VALUE) {
            // The GL thread can reuse a still while the worker is in libass.
            // A gap here may simply mean we did not see those redundant draws.
            if (!same || ms < last || ms > retainUntil) retainUntil = -1
            large = false
            count = 0
        }
        last = ms
        recent[count % recent.size] = ms
        count++
    }

    fun composed(maskPixels: Int) {
        // Count each layer separately. Even overlapping masks cost cache space.
        large = maskPixels * 3 >= pixels * 2
    }

    fun limit(original: Int, ms: Long): Int = when {
        original != 8 -> original
        adaptive && (large || ms in 0..retainUntil) -> peakMiB
        else -> base
    }

    fun retain(target: Long) {
        retainUntil = target
    }

    // Only extrapolate a steady stream. A duplicate preview and GL draw at
    // the same PTS count once. Predicted timestamps never select visible pixels.
    fun samples(ms: Long, next: Long): LongArray? {
        if (!adaptive || last != ms || count < recent.size || next - ms !in 500L..3000L) return null
        val first = count % recent.size
        val origin = recent[first]
        val intervals = recent.size - 1
        val span = ms - origin
        if (span !in 12L * intervals..100L * intervals) return null
        for (i in 1 until intervals) {
            val actual = recent[(first + i) % recent.size] - origin
            if (kotlin.math.abs(actual * intervals - i * span) > intervals) return null
        }
        // The GL path truncates media PTS to whole milliseconds. Over just
        // twelve intervals both 24 and 24000/1001 fps can span exactly 500 ms.
        // Match every time bin before extrapolating beyond that window.
        val predicted = regularSamples(first, next - origin)
        if (predicted != null) return predicted
        // An unusual or ambiguous rate keeps the original measured interval.
        val step = ((next - ms) * intervals + span - 1) / span
        return LongArray(4) { ms + ((step + it) * span + intervals / 2) / intervals }
    }

    private fun regularSamples(first: Int, delay: Long): LongArray? {
        val origin = recent[first]
        var result: LongArray? = null
        for (rate in RATES) {
            // A negative entry represents the NTSC fractional frame rate.
            val fps = kotlin.math.abs(rate)
            val period = if (rate < 0) 1001L else 1000L
            // Phase is relative to the first timestamp in units of 1/fps ms.
            // Every truncated timestamp gives a half-open interval for it.
            var low = 0L
            var high = fps.toLong()
            for (i in 1 until recent.size) {
                val elapsed = recent[(first + i) % recent.size] - origin
                val phase = elapsed * fps - i * period
                low = maxOf(low, phase)
                high = minOf(high, phase + fps)
                if (low >= high) break
            }
            if (low >= high) continue
            if (result != null) return null
            val phase = (low + high) / 2
            val step = (delay * fps - phase + period - 1) / period
            result = LongArray(4) { origin + (phase + (step + it) * period) / fps }
        }
        return result
    }

    companion object {
        private val RATES = intArrayOf(24, -24, 25, 30, -30, 48, -48, 50, 60, -60, 72)
    }
}
