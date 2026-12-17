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
    private var pausedOriginUs = -1L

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
        pausedOriginUs = -1L
    }

    /**
     * A paused frame and the decoded successor already prepared by Media3
     * establish a local phase even when compressed samples arrive out of order.
     * Do not publish estimates into the input ring.
     */
    @Synchronized
    public fun confirmPaused(displayedUs: Long, preparedUs: Long): Boolean {
        val paired = displayedUs >= 0L && preparedUs > displayedUs &&
            preparedUs - displayedUs in 40_708L..42_708L
        pausedOriginUs = if (paired) preparedUs else -1L
        return paired
    }

    // Only the paused 24000/1001 worker may speculate through a short
    // reorder hole. Every submitted future timestamp must agree with the
    // decoded pair. A prediction is still only readable by its exact PTS.
    @Synchronized
    internal fun canPrime(originUs: Long, last: Long): Boolean {
        val anchor = originUs / 1000L
        if (atTail(anchor, last, paused = true)) return true
        if (originUs != pausedOriginUs || last < anchor) return false
        var nearest = Long.MAX_VALUE
        for (i in 0 until length) {
            val value = samples[i]
            if (value <= last) continue
            if (value - anchor > 4004L) return false
            val phase = (value - anchor) * 24_000L - originUs % 1000L * 24L
            val distance = (phase + 500_500L) / 1_001_000L
            if (distance == 0L || phase - distance * 1_001_000L !in -24_024L..24_024L) return false
            nearest = minOf(nearest, value)
        }
        return nearest == Long.MAX_VALUE || nearest - last in 40L..168L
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
