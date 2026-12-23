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
import kotlin.test.assertTrue

private const val CUE_COUNT = 200
private const val FIRST_MS = 30L
private const val DURATION_MS = 60L
private const val PERIOD_MS = 110L
private const val FIRST_X = 10

class CueBoundaryReplayTest {
	private val samples =
		fixture("timing/presentation.txt")
			.lineSequence()
			.filter { it.isNotBlank() && !it.startsWith("#") }
			.map { row -> row.split(" ").map(String::toLong) }
			.toList()

	@Test
	fun allShortCuesStartAndClearAtEverySpeedAndAfterSeeks() =
		runTest {
			val engine = renderer()
			try {
				engine.setSurface(Surface(screen, 1.0, screen, screen))
				engine.loadTrack(TrackInput("short", TrackSource.Text(fixture("timing/short-lines.ass"))))
				val times = samples.first().runningFold(0L, Long::plus)
				val seeks = samples.last()
				assertEquals(50, seeks.size)
				assertEquals(listOf(FIRST_MS, FIRST_MS + DURATION_MS), seeks.take(2))
				for ((epoch, rate) in listOf(0.5, 1.0, 1.5, 2.0).withIndex()) {
					val playback = times.map { PresentationTime(it, rate, epoch.toLong()) }
					val shown = replay(engine, playback)
					assertEquals((FIRST_X until FIRST_X + CUE_COUNT).toList(), shown)
				}
				replay(engine, seeks.mapIndexed { i, at -> PresentationTime(at, 0.0, 10L + i) })
			} finally {
				engine.close()
			}
		}

	private suspend fun replay(
		engine: TrackRenderer,
		timeline: List<PresentationTime>,
	): List<Int> {
		var visible: Int? = null
		val shown = mutableListOf<Int>()
		var cap = 0.0
		for (time in timeline) {
			val limit = if (time.mediaTimeMs % 8000 < 4000) 5.0 else 10.0
			if (cap != limit) {
				engine.setTargetFps(limit)
				cap = limit
			}
			val prior = visible
			visible =
				when (val frame = engine.render(time)) {
					is RenderedFrame.Unchanged -> prior
					is RenderedFrame.Empty -> null
					is RenderedFrame.Held -> error("Frame held at $time")
					is RenderedFrame.Frame -> {
						val mask = frame.images.single()
						// Signed bytes below zero have coverage >= 128. Ignore padded edges.
						val first = mask.pixels.indexOfFirst { it < 0 }
						assertTrue(first >= 0, "Blank mask at $time")
						mask.x + first % mask.stride
					}
				}
			assertEquals(expectedX(time.mediaTimeMs), visible, time.toString())
			if (visible != null && prior != visible) shown.add(visible)
		}
		return shown
	}

	private fun expectedX(time: Long): Int? {
		val elapsed = time - FIRST_MS
		val cue = elapsed / PERIOD_MS
		if (elapsed < 0 || cue >= CUE_COUNT) return null
		if (elapsed % PERIOD_MS >= DURATION_MS) return null
		return FIRST_X + cue.toInt()
	}
}
