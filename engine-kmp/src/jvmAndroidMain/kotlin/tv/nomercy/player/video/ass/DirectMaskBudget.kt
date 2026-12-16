// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
package tv.nomercy.player.video.ass

/**
 * One direct surface, with changes serialized by its renderer. The player
 * must opt in after checking memory pressure and releasing a spare texture.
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
    internal val adaptive = spareTexture && allowMotionCache && width == 1920 && height == 1080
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
        adaptive && (large || ms in 0..retainUntil) -> PEAK_MIB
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
        val step = ((next - ms) * intervals + span - 1) / span
        return LongArray(4) { ms + ((step + it) * span + intervals / 2) / intervals }
    }

    companion object {
        const val PEAK_MIB = 32
    }
}
