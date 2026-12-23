// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

// Metadata for a fixed-size buffer. Access only under the queue monitor.
// The single producer owns the reserved extent until it publishes a length.
internal class MaskRing(
	private val capacity: Int,
	private val inputs: AssInputTimes?,
) {
	class Slot(
		val ms: Long,
		val start: Int,
		val space: Int,
	) {
		var length = 0
		var changed = false
		var reserved = 0
		var provisional = false
		var usable = true
		var replaces: Slot? = null
	}

	private val ready = ArrayDeque<Slot>()
	private var reading: Slot? = null
	private var minSpace = 1

	val idle: Boolean get() = reading == null && ready.isEmpty()
	val pending: Boolean get() = ready.isNotEmpty()

	fun hasPreparedMasks(): Boolean = ready.any { it.usable }

	fun reset() {
		ready.clear()
		minSpace = 1
	}

	// Leave borrowed bytes at the head during composition. Even a reset
	// cannot lend them to a new producer until the reader returns.
	fun borrow(ms: Long): Slot? {
		check(reading == null)
		val slot = ready.firstOrNull() ?: return null
		if (!slot.usable || slot.ms != ms) return null
		reading = slot
		return slot
	}

	fun release(slot: Slot): Boolean {
		reading = null
		if (ready.firstOrNull() !== slot) return false
		ready.removeFirst()
		return true
	}

	fun reject(
		ms: Long,
		cadence: MaskCadence,
	) {
		val predicted = ready.firstOrNull()?.ms
		if (predicted != null && cadence.isolatedSlip(ms, predicted)) {
			// Later slots still have independent exact timestamps.
			ready.removeFirst()
		} else {
			ready.clear()
		}
	}

	fun reserve(
		originUs: Long,
		cadence: MaskCadence,
	): Slot? {
		if (reading != null && reading !== ready.firstOrNull()) return null
		return correction() ?: append(originUs, cadence)
	}

	private fun correction(): Slot? {
		val times = inputs ?: return null
		for (slot in ready) {
			if (!slot.provisional || slot === reading) continue
			val replacement = replacement(slot, times)
			if (replacement != null) return replacement
		}
		return null
	}

	private fun replacement(
		slot: Slot,
		times: AssInputTimes,
	): Slot? {
		val observed = times.observed(slot.ms) ?: return null
		slot.provisional = false
		if (observed == slot.ms) return null
		// Reserve the old extent even on failure. A partial replacement
		// must never be readable, nor displace later exact slots.
		slot.usable = false
		return Slot(observed, slot.start, slot.reserved).also { it.replaces = slot }
	}

	private fun append(
		originUs: Long,
		cadence: MaskCadence,
	): Slot? {
		if (ready.size >= cadence.limit(originUs >= 0L)) return null
		val last = ready.lastOrNull()?.ms ?: cadence.current
		val submitted = inputs?.next(last)
		val next = submitted ?: cadence.predict(originUs, last, ready.size) ?: return null
		val slot = freeSpace(next)
		slot.provisional = inputs != null && submitted == null
		return slot.takeIf { it.space >= minSpace }
	}

	private fun freeSpace(next: Long): Slot {
		val head = ready.firstOrNull()?.start ?: 0
		val tail = ready.lastOrNull()?.let { it.start + it.reserved } ?: 0
		// When wrapping leave the unused suffix alone until the head moves.
		return when {
			ready.isEmpty() -> Slot(next, 0, capacity)
			tail <= head -> Slot(next, tail, head - tail)
			head > capacity - tail -> Slot(next, 0, head)
			else -> Slot(next, tail, capacity - tail)
		}
	}

	fun publish(
		slot: Slot,
		length: Int,
		changed: Boolean,
	): Boolean {
		if (length !in 1..slot.space) {
			if (length == 0 && slot.replaces == null) minSpace = minOf(capacity, slot.space + 1)
			return false
		}
		slot.length = length
		slot.changed = changed
		val old = slot.replaces
		if (old == null) {
			slot.reserved = allocation(slot)
			ready.addLast(slot)
		} else {
			slot.reserved = old.reserved
			slot.replaces = null
			ready[ready.indexOf(old)] = slot
		}
		// Avoid rendering into a tiny free suffix on every frame.
		minSpace = length
		return true
	}

	// A correction can grow compressed rows slightly. Only estimates
	// reserve padding inside the byte budget. Replay the exact length.
	private fun allocation(slot: Slot): Int {
		val length = slot.length
		if (!slot.provisional) return length
		return length + minOf(length / PADDING_DIVISOR, MAX_PADDING, slot.space - length)
	}

	private companion object {
		const val PADDING_DIVISOR = 32
		const val MAX_PADDING = 4096
	}
}
