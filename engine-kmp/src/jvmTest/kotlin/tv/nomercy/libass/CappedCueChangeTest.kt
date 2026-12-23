// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.test.runTest
import tv.nomercy.player.video.ass.createRenderer
import tv.nomercy.player.video.ass.recordingBinding
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit.SECONDS
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class CappedCueChangeTest {
	private val script =
		"""
		[Script Info]
		ScriptType: v4.00+
		PlayResX: 320
		PlayResY: 180
		[V4+ Styles]
		Style: Default,Arial,24
		[Events]
		Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
		Dialogue: 0,0:00:01.00,0:00:02.01,Default,,0,0,0,,{\an7\pos(10,10)\p1}m 0 0 l 20 0 20 20 0 20
		Dialogue: 0,0:00:02.01,0:00:02.03,Default,,0,0,0,,{\an7\pos(200,10)\p1}m 0 0 l 20 0 20 20 0 20
		""".trimIndent()

	@Test
	fun boundaryIndexReadsReorderedTimesWithoutSplittingTheDrawing() {
		val drawing = "m 0 0 l 20 0 20 20 0 20 ".repeat(3000)
		val index =
			Boundaries(
				sequenceOf(
					"Format: Layer, End, Start, Text",
					"Dialogue: 0,0:00:02.03,0:00:02.01,{\\p1}$drawing",
					"Dialogue: 0,0:00:03.01",
					"Dialogue: 0,0:00:01.00,0:00:02.01,invalid",
				),
			)
		assertEquals(1, index.events)
		assertEquals(2010L, index.nextBoundaryAfter(2009))
		assertEquals(2030L, index.nextBoundaryAfter(2010))
	}

	@Test
	fun rateLimitCannotKeepAnOldCueOrMissItsErase() =
		runTest {
			val engine = renderer()
			try {
				engine.setSurface(Surface(screen, 1.0, screen, screen))
				engine.loadTrack(TrackInput("boundary", TrackSource.Text(script)))
				engine.setTargetFps(24.0)
				val first = assertIs<RenderedFrame.Frame>(engine.render(PresentationTime(2009, 1.0, 0)))
				assertTrue(first.images.isNotEmpty() && first.images.all { it.x < 100 })
				val next = assertIs<RenderedFrame.Frame>(engine.render(PresentationTime(2010, 1.0, 0)))
				assertTrue(next.images.isNotEmpty() && next.images.all { it.x > 100 })
				assertIs<RenderedFrame.Empty>(engine.render(PresentationTime(2030, 1.0, 0)))
			} finally {
				engine.close()
			}
		}

	@Test
	fun aBusyRendererCannotKeepThePreviousCueOrConsumeThePausedRetry() =
		runTest {
			val binding = assertNotNull(recordingBinding())
			val native = binding.createRenderer()
			val engine = LibassEngine(native) { _, _ -> error("Unexpected fetch") }
			val entered = CountDownLatch(1)
			val release = CountDownLatch(1)
			val executor = Executors.newSingleThreadExecutor()
			try {
				engine.setSurface(Surface(screen, 1.0, screen, screen))
				engine.loadTrack(TrackInput("short", TrackSource.Text(script)))
				val left = assertIs<RenderedFrame.Frame>(engine.render(PresentationTime(2009, 1.0, 0)))
				assertTrue(left.images.all { it.x < 100 })
				binding.beforeRender = { _, _ ->
					entered.countDown()
					assertTrue(release.await(5, SECONDS))
				}
				val busy = executor.submit { native.render(2030) }
				assertTrue(entered.await(5, SECONDS))
				val paused = PresentationTime(2010, 0.0, 0)
				val missed = engine.render(paused)
				val retry = engine.render(paused)
				release.countDown()
				busy.get(5, SECONDS)
				assertEquals(2L, native.droppedRenders())
				assertIs<RenderedFrame.Empty>(missed)
				assertIs<RenderedFrame.Empty>(retry)
				assertEquals(1L, engine.stats().frames)
				val right = assertIs<RenderedFrame.Frame>(engine.render(paused))
				assertTrue(right.images.isNotEmpty() && right.images.all { it.x > 100 })
				assertIs<RenderedFrame.Unchanged>(engine.render(paused))
			} finally {
				release.countDown()
				executor.shutdownNow()
				engine.close()
				assertTrue(executor.awaitTermination(5, SECONDS))
			}
		}
}
