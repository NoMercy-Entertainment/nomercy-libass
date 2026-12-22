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
 * resume. Extend an established 24000/1001 clock past the input tail,
 * correcting it with actual timestamps. A miss always draws on demand.
 */
internal class MaskReadAhead(
    private val capacity: Int = 8 * 1024 * 1024,
    private val inputs: AssInputTimes? = null,
    private val restore: ((ByteBuffer, Int, Int) -> Boolean)? = null,
) {
    private class Slot(val ms: Long, val start: Int, val space: Int) {
        var length = 0
        var changed = false
        var reserved = 0
        var provisional = false
        var usable = true
        var replaces: Slot? = null
    }

    // Only the writer passes this buffer to libass. Publish the result
    // with the packed bytes so later writes cannot affect the reader.
    val change = IntArray(1)
    var replayChanged = false
        private set
    private val ready = ArrayDeque<Slot>()
    private val history = LongArray(24)
    // Allow two cycles while paused or after the first observed cycle.
    // Keep the original one-cycle limit during startup. The byte limit
    // still applies even for a run of expensive, densely layered masks.
    private val maxFrames = history.size * 2
    private var pausedAt = -1L
    private val regular = BooleanArray(history.size)
    private var cursor = 0
    private var count = 0
    private var current = -1L
    private var epoch = 0L
    private val writer = ReentrantLock(true)
    private var store: ByteBuffer? = null
    private var disabled = false
    private var minSpace = 1

    // A drained motion queue can lend its existing storage to a sequence
    // of proven static clips. No second allocation. Each publication
    // holds the writer lock only for the copy, never for libass rendering.
    private var stills: MutableList<Slot>? = null

    @Synchronized
    fun beginStills(): Any? {
        if (restore == null || store == null || reading != null || ready.isNotEmpty() || writer.isLocked) return null
        return ArrayList<Slot>().also { stills = it }
    }

    fun saveStill(ticket: Any, ms: Long, pack: (ByteBuffer, Int, Int) -> Int): Boolean {
        if (!writer.tryLock()) return false
        try {
            synchronized(this) {
                val batch = stills ?: return false
                if (ticket !== batch || ready.isNotEmpty()) return false
                val offset = batch.lastOrNull()?.let { it.start + it.length } ?: 0
                val room = capacity - offset
                if (room == 0) return false
                val length = pack(checkNotNull(store), offset, room)
                if (length !in 1..room) return false
                batch.add(Slot(ms, offset, room).also { it.length = length })
                return true
            }
        } finally {
            writer.unlock()
        }
    }

    @Synchronized
    fun hasLaterStill(ms: Long): Boolean = (stills?.lastOrNull()?.ms ?: -1L) > ms

    @Synchronized
    fun restoreStill(spans: StaticAssSpans, ms: Long): Boolean {
        val batch = stills ?: return false
        val slot = batch.firstOrNull { spans.sameStill(it.ms, ms) } ?: return false
        return restore?.invoke(checkNotNull(store), slot.start, slot.length) == true
    }

    @Synchronized
    fun hasPreparedMasks(): Boolean = ready.any { it.usable }

    @Synchronized
    fun reset() {
        stills = null
        ready.clear()
        epoch++
        count = 0
        current = -1L
        pausedAt = -1L
        minSpace = 1
    }

    // Leave the borrowed bytes at the head of the ring during composition.
    // The writer may append and publish successors but cannot wrap into
    // this allocation, replace it on a timing correction or lend it to a still.
    private var reading: Slot? = null

    private fun borrow(ms: Long): Slot? {
        val slot = ready.firstOrNull() ?: return null
        if (!slot.usable || slot.ms != ms) return null
        replayChanged = slot.changed
        reading = slot
        return slot
    }

    // Only the surface calls read, serialized with texture upload. The
    // producer never takes the surface lock. Never wait for writer under this.
    fun read(ms: Long, valid: Boolean, use: (ByteBuffer, Int, Int) -> Boolean): Boolean {
        val slot = synchronized(this) {
            check(reading == null)
            if (valid) borrow(ms) else null
        } ?: writer.withLock {
            synchronized(this) {
                val hit = if (valid) borrow(ms) else null
                if (hit == null) {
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
                    record(ms)
                    return false
                }
                hit
            }
        }
        // Do not block the producer on the potentially expensive pixel blend.
        var accepted = false
        try {
            accepted = use(checkNotNull(store), slot.start, slot.length)
        } finally {
            synchronized(this) {
                reading = null
                if (ready.firstOrNull() !== slot) {
                    // A reset cancelled the loan while the bytes were in use.
                    accepted = false
                } else if (accepted) {
                    ready.removeFirst()
                    record(ms)
                } else {
                    reset()
                }
            }
        }
        return accepted
    }

    // A track, font or geometry change may win the native lock after read()
    // has returned a miss. Never transfer older slots to the new owner.
    @Synchronized
    fun discardPending() {
        if (ready.isNotEmpty() || stills != null) reset()
    }

    private fun record(ms: Long) {
        if (ms == current) return
        if (ms < current || ms - current > 43L) pausedAt = -1L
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
        if (inputs != null && inputs.next(ms) == null) return null
        return fill(-1L, pack)
    }

    // Only the paused output of a known 24000/1001 stream can supply
    // this origin. There may be no successor in MediaCodec yet. Keep
    // these estimates provisional until actual decoder times arrive.
    @Synchronized
    fun prime(timeUs: Long, pack: (Long, ByteBuffer, Int, Int) -> Int): (() -> Long?)? {
        if (disabled || inputs == null || timeUs < 0 || current != timeUs / 1000L) return null
        return fill(timeUs, pack)
    }

    private fun fill(originUs: Long, pack: (Long, ByteBuffer, Int, Int) -> Int): () -> Long? {
        val token = epoch
        return {
            val paused = originUs >= 0L
            val limit = if (paused) maxFrames else history.size
            for (i in 0 until limit) {
                if (!writeOne(token, originUs, paused && i == 0, pack)) break
            }
            null
        }
    }

    @Synchronized
    private fun reserve(token: Long, originUs: Long): Slot? {
        if (disabled || epoch != token) return null
        // reset() clears the ring but cannot reclaim a loan still in use.
        if (reading != null && reading !== ready.firstOrNull()) return null
        if (originUs >= 0L && current != originUs / 1000L) return null
        if (inputs != null) {
            for (slot in ready) {
                if (!slot.provisional || slot === reading) continue
                val observed = inputs.observed(slot.ms) ?: continue
                slot.provisional = false
                if (observed != slot.ms) {
                    // The writer owns this allocation until publication. Keep the
                    // old extent reserved even on failure. Never expose a partial
                    // replacement to the consumer or discard later exact slots.
                    slot.usable = false
                    return Slot(observed, slot.start, slot.reserved).also { it.replaces = slot }
                }
            }
        }
        // Let the first cycle drain after a pause. Filling it immediately
        // competes with the decoder at exactly the resume boundary.
        if (originUs >= 0L) pausedAt = current
        val stable = inputs != null && count > history.size &&
            (pausedAt < 0L || current - pausedAt > 1001L)
        val limit = if (originUs >= 0L || stable) maxFrames else history.size
        if (ready.size >= limit) return null
        val last = ready.lastOrNull()?.ms ?: current
        val submitted = inputs?.next(last)
        val next = submitted ?: run {
            val prediction = if (originUs >= 0L) {
                if (inputs?.canPrime(originUs, last) != true) return null
                // Keep sub-millisecond phase. Avoid multiplying a full
                // timestamp. Only decoded pairs may bridge reordered input.
                val delta = originUs % 1000L * 24L + (ready.size + 1) * 1_001_000L
                current + (delta + 12L) / 24_000L
            } else {
                if (count <= history.size || inputs?.atTail(current, last) == false) return null
                val cycle = 1 + ready.size / history.size
                history[(cursor + ready.size) % history.size] + cycle * 1001L
            }
            if (prediction - last !in 41L..43L) return null
            prediction
        }
        val head = ready.firstOrNull()?.start ?: 0
        val tail = ready.lastOrNull()?.let { it.start + it.reserved } ?: 0
        // Every slot, including an empty frame, owns at least one byte.
        // On wrapping, leave any unused suffix alone until the head moves.
        val slot = when {
            ready.isEmpty() -> Slot(next, 0, capacity)
            tail <= head -> Slot(next, tail, head - tail)
            head > capacity - tail -> Slot(next, 0, head)
            else -> Slot(next, tail, capacity - tail)
        }
        slot.provisional = inputs != null && submitted == null
        return if (slot.space >= minSpace) slot else null
    }

    private fun writeOne(
        token: Long,
        originUs: Long,
        waitForWriter: Boolean,
        pack: (Long, ByteBuffer, Int, Int) -> Int,
    ): Boolean {
        // Only the deferred worker may wait for an in-flight producer.
        // No surface or queue monitor is held here. Revalidate on entry.
        if (waitForWriter) {
            writer.lock()
        } else if (writer.hasQueuedThreads() || !writer.tryLock()) {
            return false
        }
        try {
            val slot = reserve(token, originUs) ?: return false
            synchronized(this) { stills = null }
            val bytes = store ?: try {
                ByteBuffer.allocateDirect(capacity).also { store = it }
            } catch (_: OutOfMemoryError) {
                synchronized(this) { disabled = true }
                return false
            }
            change[0] = 0
            val length = pack(slot.ms, bytes, slot.start, slot.space)
            synchronized(this) {
                if (epoch != token) return false
                if (length !in 1..slot.space) {
                    if (length == 0 && slot.replaces == null) minSpace = minOf(capacity, slot.space + 1)
                    return false
                }
                slot.length = length
                slot.changed = change[0] != 0
                val old = slot.replaces
                // A one-millisecond correction can change the width of
                // compressed rows. Leave a small margin only on estimates,
                // inside the existing byte budget. Replay the exact length.
                slot.reserved = when {
                    old != null -> old.reserved
                    slot.provisional -> length + minOf(length / 32, 4096, slot.space - length)
                    else -> length
                }
                if (old == null) {
                    ready.addLast(slot)
                } else {
                    // An unusable slot cannot be consumed while the writer is
                    // active. A reset would have changed the epoch above.
                    slot.replaces = null
                    ready[ready.indexOf(old)] = slot
                }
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
