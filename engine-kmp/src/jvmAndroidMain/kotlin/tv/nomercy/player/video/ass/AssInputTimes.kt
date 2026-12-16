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
