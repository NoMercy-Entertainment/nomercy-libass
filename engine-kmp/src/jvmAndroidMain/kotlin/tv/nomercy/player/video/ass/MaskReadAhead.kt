// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
package tv.nomercy.player.video.ass

import java.nio.ByteBuffer
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * A single producer writes owned mask bytes, never ASS_Image pointers. The
 * reader can use any completed frame while libass is busy with a later one.
 * On a miss it waits for at most the single write in progress and retries.
 * The first experiment only predicts 24000/1001 video. Other rates and
 * discontinuities continue to render the exact requested time on demand.
 */
internal class MaskReadAhead(private val capacity: Int = 8 * 1024 * 1024) {
    private class Slot(val ms: Long, val start: Int, val space: Int) {
        var length = 0
    }

    private val ready = ArrayDeque<Slot>()
    private val history = LongArray(24)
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
                    ready.clear()
                    if (!valid) reset()
                }
                record(ms)
                hit
            }
        }
    }

    private fun record(ms: Long) {
        if (ms == current) return
        if (ms - current !in 41L..43L) count = 0
        val match = count >= history.size && ms - history[cursor] == 1001L
        history[cursor] = ms
        current = ms
        cursor = (cursor + 1) % history.size
        count = if (match) history.size + 1 else minOf(history.size, count + 1)
    }

    @Synchronized
    fun task(ms: Long, pack: (Long, ByteBuffer, Int, Int) -> Int): (() -> Long?)? {
        if (disabled || ms != current || count <= history.size) return null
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
        if (disabled || epoch != token || ready.size >= history.size || count <= history.size) return null
        val next = history[(cursor + ready.size) % history.size] + 1001L
        if (next - (ready.lastOrNull()?.ms ?: current) !in 41L..43L) return null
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
                minSpace = 1
                return true
            }
        } finally {
            writer.unlock()
        }
    }
}
