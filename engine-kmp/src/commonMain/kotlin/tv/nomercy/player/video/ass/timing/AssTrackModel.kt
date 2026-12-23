// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass.timing

import kotlin.math.roundToLong

/** Style metadata for font loading and control placement. libass handles drawing. */
public data class AssStyle(
	val name: String,
	val fontName: String,
	val alignment: Int,
)

public data class AssCue(
	val index: Int,
	val layer: Int,
	val startMs: Long,
	val endMs: Long,
	val text: String,
	// Karaoke, transforms, movement and fades all change what is on screen
	// between one boundary and the next, so a renderer cannot cache them for the
	// cue's duration the way it can a static line.
	val isDynamic: Boolean,
)

/** Shared cue metadata for scheduling without a native renderer. */
public class AssTrackModel private constructor(
	public val playResX: Int,
	public val playResY: Int,
	public val styles: List<AssStyle>,
	public val cues: List<AssCue>,
) {
	/** Include overlapping cues and exclude cues ending at this instant. */
	public fun activeCuesAt(timeMs: Long): List<AssCue> = cues.filter { timeMs >= it.startMs && timeMs < it.endMs }

	/** A start or end can change the visible subtitles. */
	public fun nextBoundaryAfter(timeMs: Long): Long? {
		var next: Long? = null
		for (cue in cues) {
			// Start times are sorted. Earlier overlapping cues can end first.
			if (cue.startMs > timeMs) return minOf(cue.startMs, next ?: cue.startMs)
			if (cue.endMs > timeMs) next = minOf(cue.endMs, next ?: cue.endMs)
		}
		return next
	}

	private class Formats {
		var styles: List<String> = emptyList()
		var events: List<String> = emptyList()

		fun accept(line: String) {
			val fields = line.substringAfter(':').split(',').map { it.trim() }
			if (fields.any { it.equals("Fontname", ignoreCase = true) }) styles = fields
			if (fields.any { it.equals("Start", ignoreCase = true) }) events = fields
		}
	}

	public companion object {
		public fun parse(assText: String): AssTrackModel {
			var playResX = 0
			var playResY = 0
			val styles: MutableList<AssStyle> = mutableListOf()
			val cues: MutableList<AssCue> = mutableListOf()
			val formats = Formats()

			for (raw in assText.lineSequence()) {
				val line: String = raw.trim()
				when {
					line.startsWith("PlayResX:", ignoreCase = true) ->
						playResX = line.substringAfter(':').trim().toIntOrNull() ?: 0

					line.startsWith("PlayResY:", ignoreCase = true) ->
						playResY = line.substringAfter(':').trim().toIntOrNull() ?: 0

					line.startsWith("Format:", ignoreCase = true) -> formats.accept(line)

					line.startsWith("Style:", ignoreCase = true) ->
						parseStyle(line, formats.styles)?.let(styles::add)

					line.startsWith("Dialogue:", ignoreCase = true) ->
						parseDialogue(line, formats.events, cues.size)?.let(cues::add)
				}
			}

			return AssTrackModel(
				playResX = playResX,
				playResY = playResY,
				styles = styles,
				// By start then layer, which is the order they are drawn in and
				// the order a scheduler walks. Sorting by end time instead is
				// the bug that turns karaoke white: the wrong cue wins the
				// lookup and its style is applied to the line being sung.
				cues = cues.sortedWith(compareBy({ it.startMs }, { it.layer })),
			)
		}

		// Karaoke, transform, movement, fade. Anything here changes between
		// boundaries, so a renderer cannot hold one frame for the cue.
		private val DYNAMIC = Regex("""\\(?:k[fot]?\d|t\(|move\(|fad[e]?\()""", RegexOption.IGNORE_CASE)

		private fun parseStyle(
			line: String,
			format: List<String>,
		): AssStyle? {
			val values: List<String> = line.substringAfter(':').split(',').map { it.trim() }
			if (values.isEmpty()) return null

			fun at(field: String): String? =
				format
					.indexOfFirst { it.equals(field, ignoreCase = true) }
					.takeIf { it >= 0 && it < values.size }
					?.let(values::get)

			return AssStyle(
				name = at("Name") ?: values.firstOrNull().orEmpty(),
				fontName = at("Fontname").orEmpty(),
				alignment = at("Alignment")?.toIntOrNull() ?: 0,
			)
		}

		private fun parseDialogue(
			line: String,
			format: List<String>,
			index: Int,
		): AssCue? {
			val body: String = line.substringAfter(':')
			val textField: Int =
				format
					.indexOfFirst { it.equals("Text", ignoreCase = true) }
					.takeIf { it >= 0 } ?: LAST_FIELD

			// Split only up to the text field. The text itself contains commas
			// constantly — override tags are full of them — and splitting it
			// would truncate every styled line at its first tag.
			val values: List<String> = body.split(',', limit = textField + 1).map { it.trim() }
			if (values.size <= textField) return null

			fun at(field: String): String? =
				format
					.indexOfFirst { it.equals(field, ignoreCase = true) }
					.takeIf { it >= 0 && it < values.size }
					?.let(values::get)

			val start = at("Start")?.let(::parseTime)
			val end = at("End")?.let(::parseTime)
			if (start == null || end == null) return null
			val text: String = values[textField]

			return AssCue(
				index = index,
				layer = at("Layer")?.toIntOrNull() ?: 0,
				startMs = start,
				endMs = end,
				text = text,
				isDynamic = movingEffect(at("Effect")) || DYNAMIC.containsMatchIn(text),
			)
		}

		private fun movingEffect(effect: String?): Boolean =
			effect?.substringBefore(';')?.trim()?.lowercase() in MOVING_EFFECTS

		private val MOVING_EFFECTS = setOf("banner", "scroll up", "scroll down")

		// h:mm:ss.cc — hours unpadded, centiseconds not milliseconds. Reading
		// the fraction as milliseconds makes every cue a tenth of its length.
		internal fun parseTime(value: String): Long? {
			val parts: List<String> = value.split(':')
			if (parts.size != TIME_PARTS) return null

			val hours = parts[0].trim().toLongOrNull()
			val minutes = parts[1].trim().toLongOrNull()
			if (hours == null || minutes == null) return null
			val seconds = parts[2].trim().toDoubleOrNull()
			// Truncating 2.01 * 1000 yields 2009. With a frame-rate cap that
			// can hide the actual transition at 2010 from the next draw.
			return seconds?.takeIf { it.isFinite() }?.let {
				hours * MS_PER_HOUR + minutes * MS_PER_MINUTE + (it * MS_PER_SECOND).roundToLong()
			}
		}

		private const val TIME_PARTS = 3
		private const val LAST_FIELD = 9
		private const val MS_PER_SECOND = 1_000
		private const val MS_PER_MINUTE = 60 * MS_PER_SECOND
		private const val MS_PER_HOUR = 60 * MS_PER_MINUTE
	}
}
