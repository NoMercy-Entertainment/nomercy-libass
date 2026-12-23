// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import java.io.ByteArrayOutputStream

// StaticAssSpans has checked encoding, event format, times and line lengths.
// Keep only timing and assignment metadata. Copy the original text to each
// subtrack on a second pass so a large script is never retained as a String.
internal class AssDrawingScript private constructor() {
	data class Span(
		val layer: Int,
		val start: Long,
		val end: Long,
	)

	class Row(
		val span: Span,
		val drawing: Boolean,
	) {
		var part: Int = -1
	}

	val rows = ArrayList<Row>()
	private val header = ByteArrayOutputStream()
	private var events = false
	private var format = false
	private var styles = false
	private var ass = false

	private fun accept(line: String): Boolean {
		if (line.trimStart().startsWith('[') && !section(line)) return false
		if (!format) {
			if (line == "ScriptType: v4.00+") ass = true
			header.write(line.encodeToByteArray())
			header.write(LF)
			if (events && line.startsWith("Format: ")) format = true
			return header.size() <= MAX_HEADER
		}
		return !line.startsWith(DIALOGUE) || addRow(line)
	}

	private fun section(line: String): Boolean {
		if (events) return false
		when (line) {
			"[Script Info]", "[Aegisub Project Garbage]" -> Unit
			"[V4+ Styles]" -> styles = true
			"[Events]" -> events = styles && ass
			else -> return false
		}
		return line != "[Events]" || events
	}

	private fun addRow(line: String): Boolean {
		if (rows.size >= MAX_ROWS) return false
		val fields = line.split(',', limit = COLUMN_COUNT)
		val span = spanOf(fields) ?: return false
		val drawing = span.end - span.start in DRAWING_DURATION_MS && isMovingDrawing(fields)
		return rows.add(Row(span, drawing))
	}

	private fun spanOf(fields: List<String>): Span? {
		if (fields.size != COLUMN_COUNT) return null
		val layer =
			fields
				.first()
				.substringAfter(':')
				.trim()
				.toIntOrNull()
		if (layer == null || layer !in 0..MAX_LAYER) return null
		val start = StaticAssSpans.millis(fields[1])
		val end = StaticAssSpans.millis(fields[2])
		return if (start != null && end != null) Span(layer, start, end) else null
	}

	private fun isMovingDrawing(fields: List<String>): Boolean {
		val effect = fields[EFFECT]
		if (effect != "fx" && effect.isNotEmpty()) return false
		val text = fields.last()
		return move.containsMatchIn(text) && "\\p1}" in text
	}

	fun scripts(content: ByteArray): List<ByteArray>? {
		val parts = List(PART_COUNT) { ByteArrayOutputStream().also { header.writeTo(it) } }
		var bytes = PART_COUNT * header.size()
		var index = 0
		content.inputStream().bufferedReader(Charsets.UTF_8).useLines { lines ->
			val dialogue = lines.takeWhile { it != EXTRADATA }.filter { it.startsWith(DIALOGUE) }
			for (line in dialogue) {
				val part = rows.getOrNull(index++)?.part ?: return null
				if (part < 0) continue
				val encoded = line.encodeToByteArray()
				bytes += encoded.size + 1
				if (bytes > MAX_SCRIPT) return null
				parts[part].write(encoded)
				parts[part].write(LF)
			}
		}
		return if (index == rows.size) parts.map { it.toByteArray() } else null
	}

	companion object {
		private const val DIALOGUE = "Dialogue:"
		private const val EXTRADATA = "[Aegisub Extradata]"
		private const val MAX_ROWS = 16_384
		private const val MAX_HEADER = 32 * 1024
		private const val MAX_SCRIPT = 1024 * 1024
		private const val MAX_LAYER = 65_535
		private const val PART_COUNT = 3
		private const val COLUMN_COUNT = 10
		private const val EFFECT = 8
		private const val LF = 10
		private val DRAWING_DURATION_MS = 300L..650L
		private val move =
			Regex(
				"""^\{(?:\\(?:an[1-9]|(?:bord|blur)[0-9]{1,6}(?:\.[0-9]{1,8})?)){0,6}""" +
					"""\\move\(-?\d{1,6}(?:\.\d{1,8})?(?:,-?\d{1,6}(?:\.\d{1,8})?){3}\)""",
			)

		fun read(content: ByteArray): AssDrawingScript? {
			val script = AssDrawingScript()
			val valid =
				content.inputStream().bufferedReader(Charsets.UTF_8).useLines { lines ->
					lines.takeWhile { it != EXTRADATA }.all(script::accept)
				}
			return script.takeIf { valid && it.format }
		}
	}
}
