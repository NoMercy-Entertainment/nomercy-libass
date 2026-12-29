// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

private const val HEADER = """[Script Info]
ScriptType: v4.00+
PlayResX: 320
PlayResY: 180

[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Default,Arial,20

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""

private fun line(
	number: Int,
	startMs: Long,
	durationMs: Long = 1000,
	text: String = "Line $number",
) = TrackEvent(number, startMs, durationMs, "$number,0,Default,,0,0,0,,$text")

class PartsTest {
	private suspend fun withTrack(test: suspend (LibassEngine, Screen) -> Unit) {
		val renderer = newTestRenderer() ?: return
		val engine = LibassEngine(renderer) { _, _ -> error("Unexpected fetch") }
		try {
			engine.setSurface(pictureSurface())
			engine.loadTrack(TrackInput("parts", TrackSource.Header(HEADER)))
			test(engine, Screen(engine))
		} finally {
			engine.close()
		}
	}

	@Test
	fun aNumberAddedTwiceIsDrawnOnce() =
		runTest {
			withTrack { engine, screen ->
				engine.addEvents(listOf(line(0, 0)))
				val once = screen.at(500)
				assertTrue(once.isNotEmpty())
				engine.addEvents(listOf(line(0, 0)))
				assertEquals(once, screen.at(500))
				engine.addEvents(listOf(line(1, 0, text = "Line 0")))
				assertNotEquals(once, screen.at(500), "a second number with the same text is a second line")
			}
		}

	@Test
	fun aNewLineAtThePausedMomentIsDrawnAndADroppedOneIsGone() =
		runTest {
			withTrack { engine, screen ->
				assertEquals("", screen.at(500, rate = 0.0))
				engine.addEvents(listOf(line(0, 0)))
				assertTrue(screen.at(500, rate = 0.0).isNotEmpty())
				engine.clearEvents()
				assertEquals("", screen.at(500, rate = 0.0))
			}
		}

	@Test
	fun aDroppedLineIsGoneAndCanComeBackAfterASeekBack() =
		runTest {
			withTrack { engine, screen ->
				engine.addEvents(listOf(line(0, 0), line(1, 5000)))
				val first = screen.at(500)
				val later = screen.at(5500)
				engine.dropEventsBefore(3000)
				assertEquals("", screen.at(500))
				assertEquals(later, screen.at(5500))
				engine.addEvents(listOf(line(0, 0)))
				assertEquals(first, screen.at(500))
			}
		}

	@Test
	fun aLineThatStillShowsIsNotDropped() =
		runTest {
			withTrack { engine, screen ->
				engine.addEvents(listOf(line(0, 0, durationMs = 8000)))
				val shown = screen.at(7000)
				engine.dropEventsBefore(7000)
				assertEquals(shown, screen.at(7500))
			}
		}

	@Test
	fun aBadEventNamesItsReasonAndFactsAndAddsNothing() =
		runTest {
			val bad =
				mapOf(
					"number-invalid" to line(-1, 0),
					"start-invalid" to line(2, -5),
					"duration-invalid" to line(2, 0, durationMs = 0),
					"number-mismatch" to TrackEvent(2, 0, 1000, "3,0,Default,,0,0,0,,x"),
					"fields-missing" to TrackEvent(2, 0, 1000, "2,0,Default,x"),
					"data-invalid" to line(2, 0, text = "a\nb"),
				)
			withTrack { engine, screen ->
				for ((reason, event) in bad) {
					val error = assertFailsWith<RendererError>(reason) { engine.addEvents(listOf(line(0, 0), event)) }
					assertEquals(Failure.TRACK_EVENT_INVALID, error.failure, reason)
					assertEquals(reason, error.reason)
					assertEquals(1, error.facts["index"], reason)
					assertEquals(event.number, error.facts["number"], reason)
				}
				assertEquals("", screen.at(500))
				val error = assertFailsWith<RendererError> { engine.dropEventsBefore(-1) }
				assertEquals("position-invalid", error.reason)
			}
		}

	@Test
	fun aHeaderWithoutStylesOrFormatIsRefused() =
		runTest {
			val bad =
				mapOf(
					"styles-missing" to HEADER.replace("Style: Default,Arial,20\n", ""),
					"event-format-missing" to HEADER.substringBefore("Format: Layer"),
				)
			val renderer = newTestRenderer() ?: return@runTest
			val engine = LibassEngine(renderer) { _, _ -> error("Unexpected fetch") }
			for ((reason, header) in bad) {
				val error =
					assertFailsWith<RendererError>(reason) {
						engine.loadTrack(TrackInput("bad", TrackSource.Header(header)))
					}
				assertEquals(Failure.TRACK_INVALID, error.failure, reason)
				assertEquals(reason, error.reason)
			}
			engine.close()
		}

	@Test
	fun aCallWithoutAHeaderTrackOrAfterCloseIsRefused() =
		runTest {
			withTrack { engine, _ ->
				engine.clearTrack()
				val calls =
					listOf<suspend () -> Unit>(
						{ engine.addEvents(listOf(line(0, 0))) },
						{ engine.dropEventsBefore(0) },
						{ engine.clearEvents() },
					)
				for (call in calls) {
					val error = assertFailsWith<RendererError> { call() }
					assertEquals(Failure.TRACK_NOT_OPEN, error.failure)
					assertEquals("no-header-track", error.reason)
				}
				engine.close()
				for (call in calls) {
					val error = assertFailsWith<RendererError> { call() }
					assertEquals(Failure.ENGINE_CLOSED, error.failure)
					assertEquals("engine-closed", error.reason)
				}
			}
		}

	@Test
	fun aLineSurvivesAFontReset() =
		runTest {
			val renderer = newTestRenderer() ?: return@runTest
			val engine = LibassEngine(renderer) { _, _ -> error("Unexpected fetch") }
			engine.setSurface(pictureSurface())
			engine.loadTrack(TrackInput("parts", TrackSource.Header(HEADER)))
			engine.addEvents(listOf(line(0, 0)))
			val before = Screen(engine).at(500)
			renderer.clearFonts()
			engine.setSurface(pictureSurface())
			assertEquals(before, Screen(engine).at(500))
			engine.close()
		}
}
