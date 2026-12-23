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

class FrameTimingTest {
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
