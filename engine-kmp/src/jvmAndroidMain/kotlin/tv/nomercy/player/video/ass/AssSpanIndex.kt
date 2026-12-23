// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import java.util.TreeMap

// Reject layouts whose event timing we cannot prove. This index only
// authorizes mask reuse. The original bytes always go to libass.
internal class AssSpanIndex private constructor() {
	private val changes = TreeMap<Long, Int>()
	private val clips = HashSet<Long>()
	private val blurred = HashSet<Long>()
	private val moves = HashMap<Long, Int>()
	private val drawings = HashMap<Long, Int>()
	private var events = false
	private var formatSeen = false

	private fun accept(line: String): Boolean =
		when {
			'\u0000' in line || '\uFFFD' in line -> false
			line.startsWith('[') -> enterSection(line)
			!events -> outsideEvents(line.trimStart())
			line.isBlank() || line.startsWith("Comment:") -> true
			line.startsWith(';') -> true
			line == FORMAT && !formatSeen -> {
				formatSeen = true
				true
			}

			!formatSeen -> false
			else -> line.startsWith("Dialogue:") && dialogue(line)
		}

	private fun enterSection(line: String): Boolean {
		val duplicate = events || formatSeen
		if (duplicate && line.equals(EVENTS, ignoreCase = true)) return false
		events = line == EVENTS
		return true
	}

	private fun outsideEvents(line: String): Boolean =
		!line.startsWith("Dialogue:", ignoreCase = true) && !line.startsWith("Timer:", ignoreCase = true)

	private fun dialogue(line: String): Boolean {
		val fields = line.split(',', limit = COLUMN_COUNT)
		if (fields.size != COLUMN_COUNT) return false
		val start = StaticAssSpans.millis(fields[1])
		val end = StaticAssSpans.millis(fields[2])
		if (start == null || end == null) return false
		if (end > start) record(start, end, fields[EFFECT].isNotBlank(), fields[TEXT])
		return end >= start && changes.size <= MAX_BOUNDARIES
	}

	private fun record(
		start: Long,
		end: Long,
		effect: Boolean,
		text: String,
	) {
		// Effect covers banner/scroll. The tag prefixes cover karaoke
		// (including kt), transforms, motion and both forms of fade.
		val dynamic = if (effect || timedTag.containsMatchIn(text)) 1 else 0
		changes[start] = (changes[start] ?: 0) + dynamic
		changes[end] = (changes[end] ?: 0) - dynamic
		recordClip(start, text, dynamic == 0)
		if ("\\move(" in text && drawing.containsMatchIn(text)) recordMove(start, end, effect)
	}

	private fun recordClip(
		start: Long,
		text: String,
		still: Boolean,
	) {
		if ("\\iclip(" in text || "\\clip(" in text) {
			clips.add(start)
			if (still && isBlurredDrawing(text)) blurred.add(start)
		}
	}

	private fun recordMove(
		start: Long,
		end: Long,
		effect: Boolean,
	) {
		drawings[start] = (drawings[start] ?: 0) + 1
		if (end - start >= SUSTAINED_MS && !effect) moves[start] = (moves[start] ?: 0) + 1
	}

	private fun isBlurredDrawing(text: String): Boolean = drawing.containsMatchIn(text) && heavyBlur.containsMatchIn(text)

	private fun spans(): StaticAssSpans? {
		if (clips.isEmpty()) return null
		val dense = HashMap<Long, Int>()
		var active = 0
		val keys = changes.keys.toLongArray()
		val animated =
			BooleanArray(keys.size) { i ->
				active += changes.getValue(keys[i])
				// Rank simultaneous starts by total active animated layers.
				if ((moves[keys[i]] ?: 0) >= GROUP_SIZE) dense[keys[i]] = active
				active != 0
			}
		val bursts = keys.filter { (drawings[it] ?: 0) >= GROUP_SIZE }.toLongArray()
		return StaticAssSpans(keys, animated, BooleanArray(keys.size) { keys[it] in clips }, blurred, dense, bursts)
	}

	companion object {
		private const val EVENTS = "[Events]"
		private const val COLUMN_COUNT = 10
		private const val EFFECT = 8
		private const val TEXT = 9
		private const val GROUP_SIZE = 8
		private const val SUSTAINED_MS = 1000L
		private const val CR: Byte = 13
		private const val LF: Byte = 10

		// Keep large scripts (including per-frame measurement tracks) on the
		// existing byte-only path. Never make a second whole-script string.
		private const val MAX_BYTES = 4 * 1024 * 1024
		private const val MAX_BOUNDARIES = 32768
		private const val MAX_LINE_BYTES = 65536
		private const val FORMAT = "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"
		private val timedTag = Regex("""\\(?:k|t|move|fad)""", RegexOption.IGNORE_CASE)

		private val drawing = Regex("""\\p[1-9]""")
		private val heavyBlur = Regex("""\\blur(?:[89]|[1-9][0-9])""")

		fun read(content: ByteArray): StaticAssSpans? {
			if (content.size > MAX_BYTES || !boundedLines(content)) return null
			val index = AssSpanIndex()
			val valid = content.inputStream().bufferedReader(Charsets.UTF_8).useLines { it.all(index::accept) }
			return if (valid) index.spans() else null
		}

		// Bound readLine even on a malformed script without newlines.
		private fun boundedLines(content: ByteArray): Boolean {
			var length = 0
			for (byte in content) {
				length = if (byte == LF || byte == CR) 0 else length + 1
				if (length > MAX_LINE_BYTES) return false
			}
			return true
		}
	}
}
