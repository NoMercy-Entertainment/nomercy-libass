// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

// Layer, Style, Name, three margins, Effect and Text follow the number.
private const val DATA_COMMAS = 8
private val styleSections = setOf("[v4+ styles]", "[v4 styles]")
private val eventFields = listOf("layer", "start", "end")

/**
 * The lines libass holds for an open track, kept to open it again and to know when the
 * picture changes. It follows libass: a number it has is skipped, a line is past once it ended.
 */
internal class HeldEvents {
	private val events = LinkedHashMap<Int, TrackEvent>()
	val all: Collection<TrackEvent> get() = events.values

	fun add(added: List<TrackEvent>) {
		for (event in added) events.getOrPut(event.number) { event }
	}

	fun dropBefore(positionMs: Long) {
		events.values.removeAll { it.startMs + it.durationMs < positionMs }
	}

	fun clear() = events.clear()
}

/** The lines as a script would hold them, for the readers of a whole script. */
internal fun List<TrackEvent>.dialogueLines(): Sequence<String> = asSequence().map { "Dialogue: " + it.data }

private fun problem(event: TrackEvent): String? =
	when {
		event.number < 0 -> "number-invalid"
		event.startMs < 0 -> "start-invalid"
		event.durationMs < 1 -> "duration-invalid"
		event.data.any { it == '\u0000' || it == '\n' || it == '\r' } -> "data-invalid"
		!event.data.startsWith("${event.number},") -> "number-mismatch"
		event.data.count { it == ',' } < DATA_COMMAS -> "fields-missing"
		else -> null
	}

/** Refuses the whole batch before libass sees any of it. */
internal fun checkEvents(events: List<TrackEvent>) {
	events.forEachIndexed { index, event ->
		val reason = problem(event) ?: return@forEachIndexed
		val facts =
			mapOf(
				"index" to index,
				"number" to event.number,
				"startMs" to event.startMs,
				"durationMs" to event.durationMs,
			)
		throw RendererError(Failure.TRACK_EVENT_INVALID, reason, facts)
	}
}

/** A header must name a style and the field order of the lines that follow it. */
internal fun checkHeader(lines: Sequence<String>) {
	var section = ""
	var styled = false
	var ordered = false
	for (raw in lines) {
		val line = raw.removePrefix("\uFEFF").trim()
		if (line.startsWith('[')) section = line.lowercase()
		if (section in styleSections && line.startsWith("Style:", ignoreCase = true)) styled = true
		if (section == "[events]" && line.startsWith("Format:", ignoreCase = true)) {
			val fields = line.substringAfter(':').split(',').map { it.trim().lowercase() }
			ordered = fields.take(eventFields.size) == eventFields
		}
	}
	if (!styled) throw RendererError(Failure.TRACK_INVALID, "styles-missing")
	if (!ordered) throw RendererError(Failure.TRACK_INVALID, "event-format-missing")
}
