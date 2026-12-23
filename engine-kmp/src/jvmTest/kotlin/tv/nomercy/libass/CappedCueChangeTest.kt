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
import kotlin.test.assertIs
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
}
