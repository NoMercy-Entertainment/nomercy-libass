// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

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
	capacity: Int = DEFAULT_CAPACITY,
	inputs: AssInputTimes? = null,
	restore: ((ByteBuffer, Int, Int) -> Boolean)? = null,
) {
	private val ring = MaskRing(capacity, inputs)
	private val cadence = MaskCadence(inputs)
	private val store = MaskByteStore(capacity, restore)
	private val writer = ReentrantLock(true)
	private var epoch = 0L

	// Only the writer passes change to libass. Each slot snapshots it.
	val change = IntArray(1)
	var replayChanged = false
		private set

	@Synchronized
	fun beginStills(): Any? = if (ring.idle && !writer.isLocked) store.beginStills() else null

	fun saveStill(
		ticket: Any,
		ms: Long,
		pack: (ByteBuffer, Int, Int) -> Int,
	): Boolean {
		if (!writer.tryLock()) return false
		try {
			return synchronized(this) { ring.idle && store.saveStill(ticket, ms, pack) }
		} finally {
			writer.unlock()
		}
	}

	@Synchronized
	fun hasLaterStill(ms: Long): Boolean = store.hasLaterStill(ms)

	@Synchronized
	fun restoreStill(
		spans: StaticAssSpans,
		ms: Long,
	): Boolean = store.restoreStill(spans, ms)

	@Synchronized
	fun hasPreparedMasks(): Boolean = ring.hasPreparedMasks()

	@Synchronized
	fun reset() {
		store.clearStills()
		ring.reset()
		epoch++
		cadence.reset()
	}

	// Only the surface calls read, serialized with texture upload. Never
	// hold this monitor while waiting for the producer or blending pixels.
	fun read(
		ms: Long,
		valid: Boolean,
		use: (ByteBuffer, Int, Int) -> Boolean,
	): Boolean {
		val slot = borrow(ms, valid) ?: return false
		replayChanged = slot.changed
		var accepted = false
		try {
			accepted = use(store.bytes, slot.start, slot.length)
		} finally {
			synchronized(this) {
				if (!ring.release(slot)) {
					// A reset cancelled the loan while the bytes were in use.
					accepted = false
				} else if (accepted) {
					cadence.record(ms)
				} else {
					reset()
				}
			}
		}
		return accepted
	}

	private fun borrow(
		ms: Long,
		valid: Boolean,
	): MaskRing.Slot? {
		val hit = synchronized(this) { if (valid) ring.borrow(ms) else null }
		if (hit != null) return hit
		writer.withLock {
			synchronized(this) {
				if (valid) {
					ring.borrow(ms)?.let { return it }
					epoch++
					ring.reject(ms, cadence)
				} else {
					reset()
				}
				cadence.record(ms)
			}
		}
		return null
	}

	// A track, font or geometry change can win the native lock after a miss.
	// Invalidate outstanding writers even when the first slot is still being
	// packed. Preserve the observed time for the new owner's first preview.
	@Synchronized
	fun discardPending() {
		if (ring.pending || store.pending) reset() else epoch++
	}

	@Synchronized
	fun task(
		ms: Long,
		pack: (Long, ByteBuffer, Int, Int) -> Int,
	): (() -> Long?)? = if (store.disabled || !cadence.canStart(ms)) null else fill(-1L, pack)

	// A paused stream can supply an origin before its successor arrives.
	// Estimates remain provisional until actual input timestamps arrive.
	@Synchronized
	fun prime(
		timeUs: Long,
		pack: (Long, ByteBuffer, Int, Int) -> Int,
	): (() -> Long?)? {
		if (store.disabled || timeUs < 0L) return null
		return if (cadence.matchesPause(timeUs)) fill(timeUs, pack) else null
	}

	private fun fill(
		originUs: Long,
		pack: (Long, ByteBuffer, Int, Int) -> Int,
	): () -> Long? {
		val token = epoch
		return {
			val paused = originUs >= 0L
			val limit = if (paused) MaskCadence.MAX_FRAMES else MaskCadence.CYCLE_FRAMES
			for (i in 0 until limit) {
				if (!writeOne(token, originUs, paused && i == 0, pack)) break
			}
			null
		}
	}

	@Synchronized
	private fun reserve(
		token: Long,
		originUs: Long,
	): MaskRing.Slot? {
		if (store.disabled || epoch != token) return null
		if (originUs >= 0L && !cadence.matchesPause(originUs)) return null
		return ring.reserve(originUs, cadence)?.also { store.clearStills() }
	}

	private fun writeOne(
		token: Long,
		originUs: Long,
		waitForWriter: Boolean,
		pack: (Long, ByteBuffer, Int, Int) -> Int,
	): Boolean {
		// Only the deferred worker may wait for an in-flight producer.
		if (waitForWriter) {
			writer.lock()
		} else if (writer.hasQueuedThreads() || !writer.tryLock()) {
			return false
		}
		try {
			val slot = reserve(token, originUs) ?: return false
			val length = store.packMask(slot, change, pack)
			return synchronized(this) { epoch == token && ring.publish(slot, length, change[0] != 0) }
		} finally {
			writer.unlock()
		}
	}

	private companion object {
		const val DEFAULT_CAPACITY = 8 * 1024 * 1024
	}
}
