// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass.bench

import kotlin.test.Test
import kotlin.test.assertEquals

class BenchmarkSamplesTest {
	@Test
	fun oneMinuteIncludesBothEndpointsAtTheRequestedRate() {
		val scenario = Scenario("cue", "sample", 123, 60123)
		for (fps in listOf(60, 120)) {
			val samples = BenchmarkSamples(scenario, fps)
			assertEquals(60 * fps + 1, samples.count)
			assertEquals(123L, samples.timeMs(0))
			assertEquals(1123L, samples.timeMs(fps))
			assertEquals(60123L, samples.timeMs(samples.count - 1))
			assertEquals(1_000_000_000L / fps, samples.budgetNs)
		}
	}

	@Test
	fun intervalRoundingDoesNotProduceAnExtraFrame() {
		val scenario = Scenario("cue", "sample", 0, 999)
		val samples = BenchmarkSamples(scenario, 60)
		assertEquals(60, samples.count)
		assertEquals(983L, samples.timeMs(samples.count - 1))
	}
}
