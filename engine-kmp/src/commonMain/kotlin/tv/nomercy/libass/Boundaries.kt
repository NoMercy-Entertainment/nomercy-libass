// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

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

	private val format = AssEventFormat()

	init {
		var info = false
		for (raw in lines) {
			val line = raw.removePrefix("\uFEFF").trimStart()
			when {
				line.startsWith('[') -> info = line.trimEnd().equals("[Script Info]", ignoreCase = true)
				info && line.startsWith("YCbCr Matrix:", ignoreCase = true) ->
					tv601 = line.substringAfter(':').trim().equals("TV.601", ignoreCase = true)
				line.startsWith("Format:", ignoreCase = true) -> format.readFormat(line)
				line.startsWith("Dialogue:", ignoreCase = true) -> readDialogue(line)
			}
		}
		times.sort(0, size)
	}

	/** The lines of a track in parts change; its header, and so [tv601], stays. */
	fun replace(lines: Collection<TrackEvent>) {
		times = LongArray(maxOf(1, lines.size * 2))
		size = 0
		for (line in lines) {
			times[size++] = line.startMs
			times[size++] = line.startMs + line.durationMs
		}
		times.sort(0, size)
	}

	private fun readDialogue(line: String) {
		val start = format.start(line) ?: return
		val end = format.end(line) ?: return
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
