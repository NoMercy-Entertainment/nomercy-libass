// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.test.runTest
import kotlin.math.roundToLong
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs

class FrameTimingTest {
	private suspend fun TrackRenderer.loadMotion() {
		setSurface(Surface(screen, 1.0, screen, screen))
		loadTrack(TrackInput("motion", TrackSource.Text(fixture("move.ass"))))
	}

	private fun timestamps(
		rate: Double,
		fps: Int,
	): List<Long> = List(2 * fps) { (1000.0 * rate * it / fps).roundToLong() }

	@Test
	fun twoSecondsOfPresentedFramesFollowTheScheduleAtEachSpeed() =
		runTest {
			val engine = renderer()
			try {
				engine.loadMotion()
				val rows = fixture("timing/schedule.txt").lines().filter { it.isNotBlank() && !it.startsWith("#") }
				assertEquals(8, rows.size)
				for (row in rows) {
					val fields = row.split(" ")
					assertEquals(5, fields.size)
					val (name, speed, cap) = fields
					val (presented, drawn) = fields.takeLast(2)
					val rate = speed.toDouble()
					engine.setTargetFps(cap.toDouble().takeIf { it > 0 })
					val actual = mutableListOf<Long>()
					for (ms in timestamps(rate, presented.toInt())) {
						val before = engine.stats().frames
						engine.render(PresentationTime(ms, rate, 0))
						if (engine.stats().frames > before) actual.add(ms)
					}
					assertEquals(timestamps(rate, drawn.toInt()), actual, "Schedule $name")
				}
			} finally {
				engine.close()
			}
		}

	@Test
	fun roundingAllowanceUsesWallTimeAndNeverSkipsASeek() =
		runTest {
			val engine = renderer()
			try {
				engine.loadMotion()
				engine.setTargetFps(30.0)
				engine.render(PresentationTime(0, 0.5, 0))
				engine.render(PresentationTime(16, 0.5, 0))
				assertEquals(1L, engine.stats().frames)
				engine.render(PresentationTime(17, 0.5, 0))
				engine.render(PresentationTime(18, 0.5, 1))
				assertEquals(3L, engine.stats().frames)
			} finally {
				engine.close()
			}
		}

	@Test
	fun sameTimeSkipsNativeWorkUntilSeekOrInvalidation() =
		runTest {
			val engine = renderer()
			try {
				val surface = Surface(screen, 1.0, screen, screen)
				engine.setSurface(surface)
				engine.loadTrack(TrackInput("cue", TrackSource.Text(fixture("static.ass"))))
				val playing = PresentationTime(2000, 1.0, 0)
				val paused = playing.copy(rate = 0.0)
				assertIs<RenderedFrame.Frame>(engine.render(playing))
				assertIs<RenderedFrame.Unchanged>(engine.render(playing))
				assertIs<RenderedFrame.Unchanged>(engine.render(paused))
				assertEquals(1L, engine.stats().frames)
				engine.setFontScale(1.25)
				assertIs<RenderedFrame.Frame>(engine.render(paused))
				engine.setSurface(surface)
				assertIs<RenderedFrame.Frame>(engine.render(paused))
				assertIs<RenderedFrame.Frame>(engine.render(paused.copy(discontinuity = 1)))
				assertEquals(4L, engine.stats().frames)
			} finally {
				engine.close()
			}
		}

	@Test
	fun fpsLimitCannotDelayAnEndOrKeepAnEmptyFrameAfterASeek() =
		runTest {
			val engine: TrackRenderer = renderer()
			try {
				engine.loadTrack(TrackInput("cue", TrackSource.Text(fixture("static.ass"))))
				engine.setSurface(Surface(screen, 1.0, screen, screen))
				engine.setTargetFps(1.0)
				val before = PresentationTime(9998, 1.0, 0)
				val first = assertIs<RenderedFrame.Frame>(engine.render(before))
				assertEquals(10000L, first.nextChangeAtMs)
				assertIs<RenderedFrame.Unchanged>(engine.render(before.copy(mediaTimeMs = 9999)))
				assertEquals(1L, engine.stats().frames)
				assertIs<RenderedFrame.Empty>(engine.render(before.copy(mediaTimeMs = 10000)))
				val back = assertIs<RenderedFrame.Frame>(engine.render(before.copy(discontinuity = 1)))
				assertEquals(first.images.size, back.images.size)
				assertEquals(RendererState.Ready, engine.state())
				assertEquals(3L, engine.stats().frames)
			} finally {
				engine.close()
			}
		}
}
