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

	var tv601 = true
		private set

	private var startField = 1
	private var endField = 2

	init {
		var info = false
		for (raw in lines) {
			val line = raw.removePrefix("\uFEFF").trimStart()
			when {
				line.startsWith('[') -> info = line.trimEnd().equals("[Script Info]", ignoreCase = true)
				info && line.startsWith("YCbCr Matrix:", ignoreCase = true) ->
					tv601 = line.substringAfter(':').trim().equals("TV.601", ignoreCase = true)
				line.startsWith("Format:", ignoreCase = true) -> readFormat(line)
				line.startsWith("Dialogue:", ignoreCase = true) -> readDialogue(line)
			}
		}
		times.sort(0, size)
	}

	private fun readFormat(line: String) {
		val fields = line.substringAfter(':').split(',').map { it.trim().lowercase() }
		val start = fields.indexOf("start")
		val end = fields.indexOf("end")
		if (start >= 0 && end >= 0) {
			startField = start
			endField = end
		}
	}

	// Read just the two timestamps. The remaining text may contain a
	// multi-kilobyte vector drawing and must not be copied by split().
	private fun timestamp(
		line: String,
		field: Int,
	): Long? {
		var start = line.indexOf(':') + 1
		repeat(field) {
			start = line.indexOf(',', start) + 1
			if (start == 0) return null
		}
		val comma = line.indexOf(',', start)
		val stop = if (comma < 0) line.length else comma
		return AssTrackModel.parseTime(line.substring(start, stop))
	}

	private fun readDialogue(line: String) {
		val start = timestamp(line, startField) ?: return
		val end = timestamp(line, endField) ?: return
		if (end < start) return
		if (size == times.size) times = times.copyOf(size * 2)
		times[size++] = start
		times[size++] = end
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
