// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import java.nio.ByteBuffer

// The single writer lazily allocates one direct buffer. A drained motion
// queue can lend it to a sequence of stills without another allocation.
// All batch operations run under the queue monitor.
internal class MaskByteStore(
	private val capacity: Int,
	private val restore: ((ByteBuffer, Int, Int) -> Boolean)?,
) {
	private class Still(
		val ms: Long,
		val start: Int,
		val length: Int,
	)

	private class Batch {
		val clips: MutableList<Still> = ArrayList()
	}

	private var stills: Batch? = null
	private var store: ByteBuffer? = null
	val pending: Boolean get() = stills != null
	val bytes: ByteBuffer get() = checkNotNull(store)

	@Volatile
	var disabled = false
		private set

	// Only the producer calls this. The reader acquires the monitor
	// after publication, so it sees the same allocation.
	fun packMask(
		slot: MaskRing.Slot,
		change: IntArray,
		pack: (Long, ByteBuffer, Int, Int) -> Int,
	): Int {
		val data = writable() ?: return -1
		change[0] = 0
		return pack(slot.ms, data, slot.start, slot.space)
	}

	private fun writable(): ByteBuffer? =
		store ?: try {
			ByteBuffer.allocateDirect(capacity).also { store = it }
		} catch (_: OutOfMemoryError) {
			disabled = true
			null
		}

	fun clearStills() {
		stills = null
	}

	fun beginStills(): Any? {
		if (restore == null || store == null) return null
		return Batch().also { stills = it }
	}

	fun saveStill(
		ticket: Any,
		ms: Long,
		pack: (ByteBuffer, Int, Int) -> Int,
	): Boolean {
		val batch = stills ?: return false
		if (ticket !== batch) return false
		val offset = batch.clips.lastOrNull()?.let { it.start + it.length } ?: 0
		val room = capacity - offset
		val length = if (room > 0) pack(bytes, offset, room) else 0
		return length in 1..room && batch.clips.add(Still(ms, offset, length))
	}

	fun hasLaterStill(ms: Long): Boolean = (stills?.clips?.lastOrNull()?.ms ?: -1L) > ms

	fun restoreStill(
		spans: StaticAssSpans,
		ms: Long,
	): Boolean {
		val batch = stills ?: return false
		val slot = batch.clips.firstOrNull { spans.sameStill(it.ms, ms) } ?: return false
		return restore?.invoke(bytes, slot.start, slot.length) == true
	}
}
