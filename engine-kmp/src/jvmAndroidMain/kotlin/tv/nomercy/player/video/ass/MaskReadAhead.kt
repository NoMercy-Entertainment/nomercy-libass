// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
package tv.nomercy.player.video.ass

import java.nio.ByteBuffer
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * A single producer writes owned mask bytes, never ASS_Image pointers. The
 * reader can use any completed frame while libass is busy with a later one.
 * On a miss it waits for at most the single write in progress and retries.
 * With decoder input timestamps, also start during the first cycle after
 * resume. Without them only predict 24000/1001 video. All misses still
 * render the exact requested time on demand.
 */
internal class MaskReadAhead(
    private val capacity: Int = 8 * 1024 * 1024,
    private val inputs: AssInputTimes? = null,
) {
    private class Slot(val ms: Long, val start: Int, val space: Int) {
        var length = 0
    }

    private val ready = ArrayDeque<Slot>()
    private val history = LongArray(24)
    private val regular = BooleanArray(history.size)
    private var cursor = 0
    private var count = 0
    private var current = -1L
    private var epoch = 0L
    private val writer = ReentrantLock(true)
    private var store: ByteBuffer? = null
    private var disabled = false
    private var minSpace = 1

    @Synchronized
    fun reset() {
        ready.clear()
        epoch++
        count = 0
        current = -1L
        minSpace = 1
    }

    @Synchronized
    private fun take(ms: Long, use: (ByteBuffer, Int, Int) -> Boolean): Boolean {
        val slot = ready.firstOrNull() ?: return false
        if (slot.ms != ms || !use(checkNotNull(store), slot.start, slot.length)) return false
        ready.removeFirst()
        return true
    }

    // Only the surface calls read, serialized with texture upload. The
    // producer never takes the surface lock. Never wait for writer under this.
    fun read(ms: Long, valid: Boolean, use: (ByteBuffer, Int, Int) -> Boolean): Boolean {
        synchronized(this) {
            if (valid && take(ms, use)) {
                record(ms)
                return true
            }
        }
        return writer.withLock {
            synchronized(this) {
                val hit = valid && take(ms, use)
                if (!hit) {
                    epoch++
                    val predicted = ready.firstOrNull()?.ms
                    if (!valid) {
                        reset()
                    } else if (predicted != null && ms - current in 40L..43L &&
                        (ms == predicted - 1L || ms == predicted + 1L)
                    ) {
                        // Reject these bytes and draw the requested time normally.
                        // Subsequent slots still have their own exact timestamps.
                        ready.removeFirst()
                    } else {
                        ready.clear()
                    }
                }
                record(ms)
                hit
            }
        }
    }

    // A track, font or geometry change may win the native lock after read()
    // has returned a miss. Never transfer older slots to the new owner.
    @Synchronized
    fun discardPending() {
        if (ready.isNotEmpty()) reset()
    }

    private fun record(ms: Long) {
        if (inputs != null) {
            current = ms
            return
        }
        if (ms == current) return
        val elapsed = ms - history[cursor]
        // A 41 ms step next to a single off-grid timestamp can shrink
        // to 40 ms. Only accept that step on an established 1001 ms cycle.
        if (ms - current !in 41L..43L &&
            !(ms - current == 40L && count >= history.size && elapsed in 1000L..1002L)
        ) count = 0
        val match = count >= history.size && elapsed == 1001L
        // A single truncated timestamp one millisecond off the established
        // phase should not cause a second miss 24 frames later. Only smooth
        // predictions, and only once. A persistent phase change must relearn.
        val slip = count >= history.size && regular[cursor] && elapsed in 1000L..1002L && !match
        history[cursor] = if (slip) history[cursor] + 1001L else ms
        regular[cursor] = match
        current = ms
        cursor = (cursor + 1) % history.size
        if (count == history.size - 1 && consistentFirstCycle()) regular.fill(true)
        count = if (match) history.size + 1 else minOf(history.size, count + 1)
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
            val error = delta * history.size - i * 1001L
            min = minOf(min, error)
            max = maxOf(max, error)
            if (max - min >= history.size) return false
        }
        return true
    }

    @Synchronized
    fun task(ms: Long, pack: (Long, ByteBuffer, Int, Int) -> Int): (() -> Long?)? {
        if (disabled || ms != current || current < 0L) return null
        if (inputs == null && count <= history.size) return null
        if (inputs != null && inputs.next(ready.lastOrNull()?.ms ?: current) == null) return null
        val token = epoch
        return {
            // At most one cycle per worker invocation, even if a consumer
            // keeps pace. A seek or source change revokes outstanding jobs.
            for (i in history.indices) {
                if (!writeOne(token, pack)) break
            }
            null
        }
    }

    @Synchronized
    private fun reserve(token: Long): Slot? {
        if (disabled || epoch != token || ready.size >= history.size) return null
        val last = ready.lastOrNull()?.ms ?: current
        val next = if (inputs != null) {
            inputs.next(last) ?: return null
        } else {
            if (count <= history.size) return null
            val prediction = history[(cursor + ready.size) % history.size] + 1001L
            if (prediction - last !in 41L..43L) return null
            prediction
        }
        val head = ready.firstOrNull()?.start ?: 0
        val tail = ready.lastOrNull()?.let { it.start + it.length } ?: 0
        // Every slot, including an empty frame, owns at least one byte.
        // On wrapping, leave any unused suffix alone until the head moves.
        val slot = when {
            ready.isEmpty() -> Slot(next, 0, capacity)
            tail <= head -> Slot(next, tail, head - tail)
            head > capacity - tail -> Slot(next, 0, head)
            else -> Slot(next, tail, capacity - tail)
        }
        return if (slot.space >= minSpace) slot else null
    }

    private fun writeOne(token: Long, pack: (Long, ByteBuffer, Int, Int) -> Int): Boolean {
        if (writer.hasQueuedThreads() || !writer.tryLock()) return false
        try {
            val slot = reserve(token) ?: return false
            val bytes = store ?: try {
                ByteBuffer.allocateDirect(capacity).also { store = it }
            } catch (_: OutOfMemoryError) {
                synchronized(this) { disabled = true }
                return false
            }
            val length = pack(slot.ms, bytes, slot.start, slot.space)
            synchronized(this) {
                if (epoch != token) return false
                if (length !in 1..slot.space) {
                    if (length == 0) minSpace = minOf(capacity, slot.space + 1)
                    return false
                }
                slot.length = length
                ready.addLast(slot)
                // Nearby masks are usually of similar size. Avoid a full
                // libass render for a tiny free suffix on every frame.
                // An empty queue always offers the entire buffer again.
                minSpace = length
                return true
            }
        } finally {
            writer.unlock()
        }
    }
}
