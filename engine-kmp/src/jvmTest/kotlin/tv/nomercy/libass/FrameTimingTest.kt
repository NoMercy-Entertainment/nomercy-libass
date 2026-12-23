// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.test.runTest
import tv.nomercy.player.video.subtitles.AssFrame
import tv.nomercy.player.video.subtitles.AssRenderer
import kotlin.math.roundToLong
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue

class FrameTimingTest {
	private val staticCue = TrackInput("cue", TrackSource.Text(fixture("static.ass")))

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
				engine.loadTrack(staticCue)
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
				engine.loadTrack(staticCue)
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

	@Test
	fun smallSurfaceReportsOnceAndThePausedMaskReturnsAtTheMinimum() =
		runTest {
			val engine = renderer()
			val notices = mutableListOf<Failure>()
			engine.on { notices.add(it.failure) }
			val paused = PresentationTime(2000, 0.0, 0)
			val size = Size(32, Defaults.MIN_SURFACE_PX)
			val small = Surface(screen, 1.0, size.copy(height = size.height - 1), screen)
			try {
				engine.loadTrack(staticCue)
				assertIs<RenderedFrame.Held>(engine.render(paused))
				assertTrue(notices.isEmpty())
				repeat(3) {
					engine.setSurface(small)
					assertEquals(HoldReason.SurfaceTooSmall, assertIs<RenderedFrame.Held>(engine.render(paused)).reason)
				}
				assertEquals(listOf(Failure.SURFACE_TOO_SMALL), notices)
				assertEquals(0L, engine.stats().frames)
				engine.setSurface(small.copy(screen = size))
				val restored = assertIs<RenderedFrame.Frame>(engine.render(paused))
				assertTrue(restored.images.any { image -> image.pixels.any { it.toInt() != 0 } })
				engine.setSurface(small)
				assertIs<RenderedFrame.Held>(engine.render(paused))
				assertEquals(2, notices.size)
			} finally {
				engine.close()
			}
		}

	@Test
	fun unchangedNativeResultKeepsTheCueOnlyWhileItsTrackAndIntervalAreCurrent() =
		runTest {
			val native = nativeRenderer()
			val adapter =
				object : AssRenderer by native {
					override fun render(timeMillis: Long): AssFrame? = if (timeMillis == 2000L) native.render(timeMillis) else null
				}
			val engine = LibassEngine(adapter) { _, _ -> error("Unexpected fetch") }
			try {
				val initial = PresentationTime(2000L, 1.0, 0)
				engine.setSurface(Surface(screen, 1.0, screen, screen))
				engine.loadTrack(staticCue)
				assertIs<RenderedFrame.Frame>(engine.render(initial))
				assertIs<RenderedFrame.Unchanged>(engine.render(initial.copy(mediaTimeMs = 2010L)))
				assertIs<RenderedFrame.Empty>(engine.render(initial.copy(mediaTimeMs = 10000L)))
				assertIs<RenderedFrame.Frame>(engine.render(initial))
				native.loadTrack("")
				assertIs<RenderedFrame.Empty>(engine.render(initial.copy(mediaTimeMs = 2020L)))
			} finally {
				engine.close()
			}
		}
}
