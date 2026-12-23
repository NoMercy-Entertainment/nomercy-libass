// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

internal class MaskPauseTest : MaskQueueFixture() {
	@Test
	fun pausedOriginKeepsItsFractionalPhaseWithoutInventingDecoderSamples() {
		for (phase in listOf(0L, 167L, 500L, 999L)) {
			val inputs = AssInputTimes()
			val q = MaskReadAhead(800, inputs)
			val us = 50051000L + phase
			assertFalse(consume(q, us / 1000L))
			inputs.offer(us)
			assertNull(q.task(50051L, ::store))
			assertNotNull(q.prime(us, ::store)).invoke()
			assertNull(inputs.next(50051L))
			for (i in 1..48) {
				val expected = (us + (i * 1_001_000L + 12L) / 24L) / 1000L
				assertTrue(consume(q, expected), "phase=$phase i=$i")
			}
			val beyond = (us + (49L * 1_001_000L + 12L) / 24L) / 1000L
			assertFalse(consume(q, beyond))
		}
	}

	private fun primePausedPair(
		q: MaskReadAhead,
		inputs: AssInputTimes,
		origin: Long,
	) {
		assertTrue(inputs.confirmPaused(origin - 41708L, origin))
		assertFalse(consume(q, origin / 1000L))
		assertNotNull(q.prime(origin, ::store)).invoke()
	}

	@Test
	fun decodedPairCanPrimeAcrossReorderedCompressedSamples() {
		val origin = 50091708L
		val inputs = AssInputTimes()
		val q = MaskReadAhead(1024, inputs)
		inputs.offer(origin)
		inputs.offer(origin + 125125L)
		primePausedPair(q, inputs, origin)
		assertNull(inputs.next(origin / 1000L))
		for (i in 1..48) {
			val ms = (origin + (i * 1001000L + 12L) / 24L) / 1000L
			assertTrue(consume(q, ms))
		}
	}

	@Test
	fun pausedPairCannotOverrideADifferentTimestampOrSurviveReset() {
		val origin = 50091708L
		val inputs = AssInputTimes()
		val q = MaskReadAhead(1024, inputs)
		primePausedPair(q, inputs, origin)
		assertFalse(consume(q, 50134L))
		assertTrue(consume(q, 50175L))
		inputs.reset()
		assertFalse(inputs.canPrime(origin, 50091L))
	}

	@Test
	fun pausedPairRejectsDifferentCadenceLargeGapsAndStaleAnchors() {
		val us = 50091708L
		for (gap in listOf(100000L, 208542L, 5005000L)) {
			val inputs = AssInputTimes()
			inputs.offer(us)
			inputs.offer(us + gap)
			assertTrue(inputs.confirmPaused(us - 41708L, us))
			assertFalse(inputs.canPrime(us, us / 1000L))
		}
		val inputs = AssInputTimes()
		assertFalse(inputs.confirmPaused(us - 40000L, us))
		assertFalse(inputs.canPrime(us, us / 1000L))
		assertTrue(inputs.confirmPaused(us - 41708L, us))
		assertFalse(inputs.canPrime(us + 1L, us / 1000L))
		assertFalse(inputs.confirmPaused(us, us))
		assertFalse(inputs.canPrime(us, us / 1000L))
	}

	@Test
	fun pauseCannotCrossAKnownGapOrAnAbsentOrigin() {
		for (anchor in listOf(true, false)) {
			val inputs = AssInputTimes()
			val q = MaskReadAhead(500, inputs)
			val us = 50051500L
			if (anchor) {
				inputs.offer(us)
				inputs.offer(us + 125125L)
			}
			assertFalse(consume(q, 50051L))
			assertNotNull(q.prime(us) { _, _, _, _ -> error("unconfirmed origin or known gap") }).invoke()
			assertFalse(consume(q, 50093L))
		}
	}

	private fun pausedQueue(inputs: AssInputTimes): MaskReadAhead {
		val q = MaskReadAhead(500, inputs)
		inputs.offer(50051500L)
		assertFalse(consume(q, 50051L))
		return q
	}

	@Test
	fun stalePausedWorkCannotFillAfterAnotherDrawOrResetToTheSameTime() {
		for (reset in listOf(true, false)) {
			val inputs = AssInputTimes()
			val q = pausedQueue(inputs)
			val work = assertNotNull(q.prime(50051500L) { _, _, _, _ -> error("stale work") })
			if (reset) q.reset()
			assertFalse(consume(q, if (reset) 50051L else 50093L))
			work()
		}
	}

	@Test
	fun lateInputOverridesAPausedPredictionAndWrongBytesNeverReachTheConsumer() {
		for (refill in listOf(true, false)) {
			val inputs = AssInputTimes()
			val q = pausedQueue(inputs)
			val work = assertNotNull(q.prime(50051500L, ::store))
			work()
			inputs.offer(50092000L)
			if (refill) work()
			assertEquals(refill, consume(q, 50092L))
			assertTrue(consume(q, 50134L))
		}
	}
}
