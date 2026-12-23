// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

/** Bound the handoff from font I/O to the thread holding the native lock. */
internal class NativeFontQueue {
	private val arrivals = mutableListOf<Pair<String, ByteArray>>()
	private var direct = false

	@Synchronized
	fun offer(
		name: String,
		data: ByteArray,
	): Boolean {
		if (!direct || arrivals.size >= MAX_ARRIVALS) return false
		if (data.size > MAX_ARRIVAL_BYTES - arrivals.sumOf { it.second.size }) return false
		arrivals.add(name to data.copyOf())
		return true
	}

	@Synchronized
	fun take(enabled: Boolean): List<Pair<String, ByteArray>> {
		direct = enabled
		if (arrivals.isEmpty()) return emptyList()
		return arrivals.toList().also { arrivals.clear() }
	}

	@Synchronized
	fun isEmpty(): Boolean = arrivals.isEmpty()

	@Synchronized
	fun clear() {
		direct = false
		arrivals.clear()
	}

	private companion object {
		const val MAX_ARRIVALS = 8
		const val MAX_ARRIVAL_BYTES = 2 * 1024 * 1024
	}
}
