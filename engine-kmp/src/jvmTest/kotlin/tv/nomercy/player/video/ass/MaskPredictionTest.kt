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

internal class MaskPredictionTest : MaskQueueFixture() {
	@Test
	fun establishedInputCanPrepareTwoCyclesWithoutRepeatingTheFirstCycle() {
		for (phase in 0..23) {
			fun stamp(i: Int) = pts(phase + i)
			val inputs = AssInputTimes()
			val q = MaskReadAhead(1024, inputs)
			for (i in 0..24) {
				inputs.offer(stamp(i) * 1000)
				assertFalse(consume(q, stamp(i)))
			}
			inputs.offer(stamp(25) * 1000)
			repeat(3) { assertNotNull(q.task(stamp(24), ::store)).invoke() }
			for (i in 25..72) assertTrue(consume(q, stamp(i)), "phase=$phase i=$i")
			assertFalse(consume(q, stamp(73)))
		}
	}

	@Test
	fun inputClockDoesNotExtrapolateAcrossKnownGapsOrAfterReset() {
		val inputs = AssInputTimes()
		val q = MaskReadAhead(inputs = inputs)
		for (i in 0..26) inputs.offer(pts(i) * 1000)
		inputs.offer(pts(29) * 1000)
		for (i in 0..24) consume(q, pts(i))
		val queued = mutableListOf<Long>()
		assertNotNull(
			q.task(pts(24)) { ms, _, _, _ ->
				queued.add(ms)
				8
			},
		).invoke()
		assertEquals(listOf(pts(25), pts(26)), queued)
		val job = assertNotNull(q.task(pts(24), ::store))
		inputs.reset()
		job()
		assertNull(q.task(pts(24), ::store))
		assertFalse(inputs.atTail(pts(24), pts(26)))
		inputs.offer(pts(25) * 1000)
		inputs.offer(pts(25) * 1000 + 1000)
		assertNull(inputs.observed(pts(25)))
	}

	@Test
	fun staleOrMissingSamplesCannotAuthorizeAnotherDraw() {
		val inputs = AssInputTimes()
		val q = MaskReadAhead(inputs = inputs)
		inputs.offer(0)
		inputs.offer(83000)
		assertFalse(consume(q, 0))
		assertNull(q.task(0, ::store))
		inputs.offer(41000)
		val stale = assertNotNull(q.task(0, ::store))
		inputs.reset()
		stale()
		assertFalse(consume(q, 41))
		inputs.offer(41000)
		inputs.offer(83000)
		assertNotNull(q.task(41, ::store)).invoke()
		assertFalse(consume(q, 82))
		assertNull(q.task(82, ::store))
		inputs.offer(82000)
		assertNull(q.task(82, ::store))
		inputs.reset()
		inputs.offer(-1L)
		inputs.offer(41000)
		assertNull(inputs.next(0L))
	}

	@Test
	fun inputWindowEvictsOldTimesAndStopsAtGapsOrRateChanges() {
		val inputs = AssInputTimes()
		for (i in 0..127) inputs.offer(pts(i) * 1000L)
		assertNull(inputs.next(pts(1)))
		assertEquals(pts(127), inputs.next(pts(126)))
		inputs.offer((pts(127) + 33) * 1000L)
		assertNull(inputs.next(pts(127)))
		inputs.offer((pts(127) + 42) * 1000L)
		assertNull(inputs.next(pts(127)))
	}

	private fun missesAfterSlip(
		index: Int,
		slippedMs: Long,
	): List<Long> {
		val q = MaskReadAhead(500)
		val misses = mutableListOf<Long>()
		for (i in 0..95) {
			val ms = if (i == index) slippedMs else 50091L + (19L + i * 1001L) / 24
			if (!consume(q, ms) && i > 24) misses.add(ms)
			q.task(ms, ::store)?.invoke()
		}
		return misses
	}

	@Test
	fun firstPredictionCycleKeepsTheObservedNokiaPhaseAfterResume() {
		// The capture starts partway through a frame. Its 38th timestamp
		// is 51634 ms instead of 51635. Frame 62 must still use 52636.
		val misses = missesAfterSlip(37, 51634L)
		assertEquals(listOf(51634L), misses)
	}

	@Test
	fun anIrregularTrainingCycleDoesNotOverrideLaterClockCorrections() {
		val misses = missesAfterSlip(12, 50591L)
		assertEquals(listOf(51593L), misses)
	}

	@Test
	fun firstCycleToleratesAnIsolatedSlipForEveryStartingPhase() {
		for (phase in 0..23) {
			for (error in listOf(-1L, 1L)) {
				checkPhase(phase, error)
			}
		}
	}

	@Test
	fun isolatedClockSlipDoesNotRepeatOneSecondLater() {
		for (error in listOf(-1L, 1L)) {
			checkSecondCycle(error)
		}
	}

	@Test
	fun aSeekAndAnInvalidReaderDiscardAllLaterMasks() {
		for (badRead in listOf(true, false)) {
			val q = MaskReadAhead(500)
			prime(q)
			assertNotNull(q.task(pts(24), ::store)).invoke()
			if (badRead) {
				assertFalse(q.read(pts(25), true) { _, _, _ -> false })
			} else {
				assertFalse(consume(q, pts(2)))
			}
			assertFalse(consume(q, pts(26)))
		}
	}

	@Test
	fun otherFrameRatesAndInvalidOwnersNeverReuseThePrediction() {
		val q = MaskReadAhead(500)
		for (i in 0L..100L) {
			assertFalse(consume(q, i * 40L))
			assertNull(q.task(i * 40L, ::store))
		}
		prime(q)
		val work = assertNotNull(q.task(pts(24), ::store))
		work()
		assertFalse(consume(q, pts(25), valid = false))
		work()
		assertFalse(consume(q, pts(26)))
		assertNull(q.task(pts(26), ::store))
	}

	private fun checkPhase(
		phase: Int,
		error: Long,
	) {
		val q = MaskReadAhead(500)
		for (i in 0..95) {
			val ms = (phase + i * 1001L) / 24 + if (i == 37) error else 0
			assertEquals(i > 24 && i != 37, consume(q, ms), "phase=$phase error=$error i=$i")
			q.task(ms, ::store)?.invoke()
		}
	}

	private fun checkSecondCycle(error: Long) {
		val q = MaskReadAhead(500)
		prime(q)
		for (i in 24..94) {
			val time = pts(i) + if (i == 61) error else 0
			if (i > 24) assertEquals(i != 61, consume(q, time), "at $i")
			q.task(time, ::store)?.invoke()
		}
	}
}
