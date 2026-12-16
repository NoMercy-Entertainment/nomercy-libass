// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
package tv.nomercy.player.video.ass

/**
 * Bounded, per-effect presentation timestamps from compressed video input.
 * The decoder may receive B-frames in any order. Never retain a codec buffer,
 * acquire the mask writer lock, or call the renderer on the playback thread.
 */
public class AssInputTimes {
    private val samples = LongArray(96)
    private var length = 0
    private var cursor = 0

    @Synchronized
    public fun offer(presentationTimeUs: Long) {
        if (presentationTimeUs < 0) return
        samples[cursor] = presentationTimeUs / 1000L
        cursor = (cursor + 1) % samples.size
        if (length < samples.size) length++
    }

    @Synchronized
    public fun reset() {
        cursor = 0
        length = 0
    }

    // A worker may look past the last compressed sample on an established
    // clock, never across a known gap, missing anchor or reset.
    @Synchronized
    internal fun atTail(anchor: Long, last: Long, paused: Boolean = false): Boolean {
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
        return if (found && nearest - ms in 40L..43L) nearest else null
    }
}
