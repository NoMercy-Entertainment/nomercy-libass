// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlin.test.assertEquals
import kotlin.test.assertTrue

private const val EVENTS_FORMAT = "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"
private const val TEXT_FIELDS = 10
private const val MILLIS_PER_SECOND = 1000L
private const val MILLIS_PER_CENTI = 10L
private const val SECONDS_PER_MINUTE = 60L
private const val PICTURE_WIDTH = 320
private const val PICTURE_HEIGHT = 180
private const val STEP_MS = 100L
private const val WINDOW_MS = 1000L

internal data class Parts(
	val header: String,
	val events: List<TrackEvent>,
) {
	val endMs: Long get() = events.maxOf { it.startMs + it.durationMs }

	// What the server gives for one window: every line that shows inside it.
	fun window(
		fromMs: Long,
		toMs: Long,
	): List<TrackEvent> =
		events
			.filter { it.startMs < toMs && it.startMs + it.durationMs > fromMs }
			.sortedBy { it.startMs }
}

private fun millis(time: String): Long {
	val (hours, minutes, rest) = time.trim().split(":")
	val (seconds, centis) = rest.split(".")
	val whole = (hours.toLong() * SECONDS_PER_MINUTE + minutes.toLong()) * SECONDS_PER_MINUTE + seconds.toLong()
	return whole * MILLIS_PER_SECOND + centis.toLong() * MILLIS_PER_CENTI
}

private fun event(
	number: Int,
	line: String,
): TrackEvent {
	val fields = line.substringAfter(':').trim().split(",", limit = TEXT_FIELDS)
	val start = millis(fields[1])
	val data = listOf(number.toString(), fields[0]) + fields.drop(3)
	return TrackEvent(number, start, millis(fields[2]) - start, data.joinToString(","))
}

/** Splits a whole script the way the server does, for scripts that use the usual field order. */
internal fun splitScript(script: String): Parts {
	val lines = script.replace("\r\n", "\n").trimEnd().lines()
	val events = lines.filter { it.startsWith("Dialogue:") }.mapIndexed(::event)
	val head = lines.filterNot { it.startsWith("Dialogue:") || it.startsWith("Comment:") }
	check(head.last() == EVENTS_FORMAT) { "Unexpected script layout: ${head.last()}" }
	return Parts(head.joinToString("\n", postfix = "\n"), events)
}

internal fun picture(images: List<SubtitleImage>): String =
	images.joinToString(";") { image ->
		// Without the row padding, the hash covers only what shows.
		val shown = ByteArray(image.width * image.height) { image.pixels[it / image.width * image.stride + it % image.width] }
		val hash = image.copy(stride = image.width, pixels = shown).hashCode()
		"${image.x},${image.y},${image.width},${image.height},$hash"
	}

/** Draws like a player does: an unchanged answer keeps the picture, an empty one clears it. */
internal class Screen(
	private val engine: TrackRenderer,
) {
	private var shown = ""

	suspend fun at(
		ms: Long,
		rate: Double = 1.0,
	): String {
		when (val frame = engine.render(PresentationTime(ms, rate, 0))) {
			is RenderedFrame.Frame -> shown = picture(frame.images)
			is RenderedFrame.Empty -> shown = ""
			is RenderedFrame.Unchanged -> Unit
			is RenderedFrame.Held -> error("Unexpected held frame")
		}
		return shown
	}
}

internal fun pictureSurface(): Surface {
	val size = Size(PICTURE_WIDTH, PICTURE_HEIGHT)
	return Surface(size, 1.0, size, size, VideoMatrix.Bt601, VideoRange.Tv)
}

internal suspend fun TrackRenderer.wholePictures(script: String): List<String> {
	setSurface(pictureSurface())
	loadTrack(TrackInput("whole", TrackSource.Text(script)))
	val screen = Screen(this)
	return (0..splitScript(script).endMs + STEP_MS step STEP_MS).map { screen.at(it) }
}

/** Plays [parts] window by window, dropping what is past, then returns every picture. */
internal suspend fun TrackRenderer.playWindows(parts: Parts): List<String> {
	val screen = Screen(this)
	var held = 0L
	return (0..parts.endMs + STEP_MS step STEP_MS).map { at ->
		while (at + WINDOW_MS / 2 >= held) {
			addEvents(parts.window(held, held + WINDOW_MS))
			held += WINDOW_MS
			dropEventsBefore(at)
		}
		screen.at(at)
	}
}

/** The whole file and the same file in parts draw the same pictures, also after a seek back to the start. */
internal suspend fun checkParts(
	whole: TrackRenderer,
	parts: TrackRenderer,
	name: String,
	script: String,
) {
	val expected = whole.wholePictures(script)
	assertTrue(expected.any { it.isNotEmpty() }, "$name draws nothing")
	val split = splitScript(script)
	parts.setSurface(pictureSurface())
	val loaded = parts.loadTrack(TrackInput("parts", TrackSource.Header(split.header)))
	assertEquals(0, loaded.events)
	assertEquals(expected, parts.playWindows(split), "$name first play")
	parts.clearEvents()
	assertEquals(expected, parts.playWindows(split), "$name after seek back")
}
