// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass.timing

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class AssCueBoundaryTest {
	@Test
	fun everyCentisecondKeepsItsExactMillisecond() {
		for (cs in 0 until 6000) {
			val fraction = (cs % 100).toString().padStart(2, '0')
			val seconds = (cs / 100).toString().padStart(2, '0')
			val time = "1:03:$seconds.$fraction"
			assertEquals(3_780_000L + cs * 10L, AssTrackModel.parseTime(time), time)
		}
	}

	@Test
	fun animationWakeupNeverSkipsAnEarlierCueBoundary() {
		val model = script("""{\move(0,0,20,20)}A""")
		assertEquals(2010L, RenderScheduler.nextRenderTime(model, 2009))
		assertEquals(2030L, RenderScheduler.nextRenderTime(model, 2010))
		assertEquals(listOf("B"), model.activeCuesAt(2010).map { it.text })
	}

	@Test
	fun scrollingAndBannerEffectsKeepUpdating() {
		for (effect in listOf("Banner;5", "Scroll up;0;50;5")) {
			val model = script("A", effect)
			assertTrue(model.cues.first().isDynamic)
			assertEquals(1042L, RenderScheduler.nextRenderTime(model, 1000))
		}
	}

	private fun script(
		text: String,
		effect: String = "",
	): AssTrackModel =
		AssTrackModel.parse(
			"""
			[Events]
			Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
			Dialogue: 0,0:00:01.00,0:00:02.01,Default,,0,0,0,$effect,$text
			Dialogue: 0,0:00:02.01,0:00:02.03,Default,,0,0,0,,B
			""".trimIndent(),
		)
}
