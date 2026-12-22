// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import tv.nomercy.player.video.ass.timing.AssTrackModel

/** A sorted time index. Keeping dialogue text here duplicates libass's entire track. */
internal class Boundaries(
	lines: Sequence<String>,
) {
	constructor(script: String) : this(script.lineSequence())

	private var times = LongArray(128)
	private var size = 0
	val events: Int get() = size / 2

	init {
		var start = 1
		var end = 2
		for (raw in lines) {
			val line = raw.trimStart()
			if (line.startsWith("Format:", ignoreCase = true)) {
				val fields = line.substringAfter(':').split(',').map { it.trim().lowercase() }
				if ("start" in fields && "end" in fields) {
					start = fields.indexOf("start")
					end = fields.indexOf("end")
				}
				continue
			}
			if (!line.startsWith("Dialogue:", ignoreCase = true)) continue
			val fields = line.substringAfter(':').split(',', limit = maxOf(start, end) + 2)
			val a = fields.getOrNull(start)?.let(AssTrackModel::parseTime) ?: continue
			val b = fields.getOrNull(end)?.let(AssTrackModel::parseTime) ?: continue
			if (b < a) continue
			if (size == times.size) times = times.copyOf(size * 2)
			times[size++] = a
			times[size++] = b
		}
		times.sort(0, size)
	}

	fun nextBoundaryAfter(at: Long): Long? {
		var low = 0
		var high = size
		while (low < high) {
			val middle = (low + high) ushr 1
			if (times[middle] <= at) low = middle + 1 else high = middle
		}
		return if (low < size) times[low] else null
	}
}
