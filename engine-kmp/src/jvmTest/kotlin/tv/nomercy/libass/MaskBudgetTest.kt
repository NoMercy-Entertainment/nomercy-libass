// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.test.runTest
import tv.nomercy.player.video.ass.busyFrame
import tv.nomercy.player.video.subtitles.AssFrame
import tv.nomercy.player.video.subtitles.AssRenderer
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.TestTimeSource

private const val TEST_MASK = "memory/frame-cap.ass"

class MaskBudgetTest {
	private val surface = Surface(screen, 1.0, screen, screen)

	@Test
	fun realMasksShrinkAtTheBoundaryWithoutChangingPresentationTime() {
		for ((limit, size) in listOf(40000 to Size(240, 135), 20000 to Size(160, 90))) {
			val native = nativeRenderer()
			val notices = mutableListOf<String>()
			val output = FrameOutput(native, { throw it }, { notices.add(it) }, MaskBudget(limit))
			val script = fixture(TEST_MASK)
			val model = Boundaries(script)
			try {
				native.loadTrack(script)
				output.setSurface(surface)
				val paused = PresentationTime(999, 0.0, 0)
				val first = assertIs<RenderedFrame.Frame>(output.render(1, model, paused))
				assertEquals(null, first.rasterSize)
				val next = paused.copy(mediaTimeMs = 1000)
				val frame = assertIs<RenderedFrame.Frame>(output.render(1, model, next))
				assertEquals(size, frame.rasterSize)
				assertEquals(2000L, frame.nextChangeAtMs)
				assertTrue(frame.images.sumOf { it.pixels.size } <= limit)
				assertEquals(setOf(0x00ff0000), frame.images.map { it.colour }.toSet())
				assertEquals(listOf("memory/frame-over-cap"), notices)
				assertIs<RenderedFrame.Unchanged>(output.render(1, model, next))
				assertIs<RenderedFrame.Empty>(output.render(1, model, paused.copy(mediaTimeMs = 2000)))
			} finally {
				native.release()
			}
		}
	}

	@Test
	fun exhaustionClearsTheOldCueOnceAndAllowsTheNextLoad() =
		runTest {
			val native = nativeRenderer()
			var attempts = 0
			val adapter =
				object : AssRenderer by native {
					override fun render(timeMillis: Long): AssFrame? {
						val frame = native.render(timeMillis) ?: return null
						if (timeMillis != 1000L) return frame
						attempts++
						val image = frame.images.first()
						val count = Defaults.MAX_FRAME_MASK_BYTES / image.pixels.size + 1
						return frame.copy(images = List(count) { image })
					}
				}
			val engine = LibassEngine(adapter) { _, _ -> error("Unexpected fetch") }
			val errors = mutableListOf<Failure>()
			engine.on { errors.add(it.failure) }
			val track = TrackInput("sign", TrackSource.Text(fixture(TEST_MASK)))
			val before = PresentationTime(999, 0.0, 0)
			try {
				engine.setSurface(surface)
				engine.loadTrack(track)
				assertIs<RenderedFrame.Frame>(engine.render(before))
				repeat(2) { assertIs<RenderedFrame.Empty>(engine.render(before.copy(mediaTimeMs = 1000))) }
				assertEquals(3, attempts)
				assertEquals(listOf(Failure.ENGINE_OUT_OF_MEMORY), errors)
				assertEquals(RendererState.Failed, engine.state())
				engine.loadTrack(track)
				assertEquals(null, assertIs<RenderedFrame.Frame>(engine.render(before)).rasterSize)
			} finally {
				engine.close()
			}
		}

	@Test
	fun busyRetryClearsTheOldCueAndCanRenderTheSamePausedTime() {
		val native = nativeRenderer()
		var attempts = 0
		val adapter =
			object : AssRenderer by native {
				override fun render(timeMillis: Long): AssFrame? {
					if (timeMillis == 1000L) attempts++
					if (attempts == 2) return busyFrame
					return native.render(timeMillis)
				}
			}
		val output = FrameOutput(adapter, { throw it }, {}, MaskBudget(40000))
		val script = fixture(TEST_MASK)
		val model = Boundaries(script)
		val next = PresentationTime(1000, 0.0, 0)
		try {
			native.loadTrack(script)
			output.setSurface(surface)
			assertIs<RenderedFrame.Frame>(output.render(1, model, next.copy(mediaTimeMs = 999)))
			assertIs<RenderedFrame.Empty>(output.render(1, model, next))
			val frame = assertIs<RenderedFrame.Frame>(output.render(1, model, next))
			assertEquals(Size(240, 135), frame.rasterSize)
			assertEquals(3, attempts)
			assertEquals(2L, output.frames)
		} finally {
			native.release()
		}
	}

	@Test
	fun recoveryWaitsAFullWindowBetweenSteps() {
		val clock = TestTimeSource()
		val budget = MaskBudget(clock = clock)
		budget.configure(1, screen)
		repeat(2) { assertTrue(budget.reduce()) }
		clock += (Defaults.STEP_UP_WINDOW_MS - 1).milliseconds
		assertEquals(null, budget.recover())
		clock += 1.milliseconds
		assertEquals(Size(240, 135), budget.recover())
		assertEquals(null, budget.recover())
		clock += Defaults.STEP_UP_WINDOW_MS.milliseconds
		assertEquals(screen, budget.recover())
		assertEquals(null, budget.raster)
	}
}
