// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AssInputTimesTest {
	@Test
	fun missingOriginIsNeverAConfirmedPause() {
		val inputs = AssInputTimes()
		assertFalse(inputs.canPrime(-1, 0))
		assertTrue(inputs.confirmPaused(0, 41_708))
		assertTrue(inputs.canPrime(41_708, 41))
		inputs.reset()
		assertFalse(inputs.canPrime(-1, 0))
		assertFalse(inputs.canPrime(41_708, 41))
	}

	@Test
	fun missingTimestampCannotMatchTheFirstSample() {
		val inputs = AssInputTimes()
		inputs.offer(0)
		assertNull(inputs.observed(-1))
		assertFalse(inputs.canPrime(-1, 0))
		assertTrue(inputs.canPrime(0, 0))
	}
}
