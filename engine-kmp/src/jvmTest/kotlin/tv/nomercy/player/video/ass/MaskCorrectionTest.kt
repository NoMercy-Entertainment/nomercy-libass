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

internal class MaskCorrectionTest : MaskQueueFixture() {
	@Test
	fun decoderTimesStartImmediatelyInPresentationOrderAndKeepSubMillisecondTruncation() {
		val inputs = AssInputTimes()
		val q = MaskReadAhead(inputs = inputs)
		val times = listOf(50050L, 50091L, 50133L, 50175L, 50216L)
		for (i in listOf(0, 3, 1, 2, 1, 4)) inputs.offer(times[i] * 1000L + 999L)
		assertFalse(consume(q, times.first(), valid = false))
		val jobs = mutableListOf<Long>()
		assertNotNull(
			q.task(times.first()) { ms, bytes, start, space ->
				jobs.add(ms)
				store(ms, bytes, start, space)
			},
		).invoke()
		assertEquals(times.drop(1), jobs)
		for (ms in times.drop(1)) assertTrue(consume(q, ms))
		assertNull(q.task(times.last(), ::store))
	}

	@Test
	fun submittedTimesNeverRoundToTheExtrapolatedClockEvenAfterOneFullCycle() {
		val inputs = AssInputTimes()
		val q = MaskReadAhead(280, inputs)
		// The TV decoder submitted 62.353 s when the learned clock said 62.354 s.
		val times = (0..96).map { if (it == 48) 62353L else 60352L + it * 1001L / 24 }
		for (ms in times.take(16)) inputs.offer(ms * 1000)
		for ((i, ms) in times.withIndex()) {
			times.getOrNull(i + 16)?.let { inputs.offer(it * 1000) }
			assertEquals(i > 0, consume(q, ms), "miss at $ms")
			q.task(ms, ::store)?.invoke()
		}
		assertNull(q.task(times.last(), ::store))
	}

	@Test
	fun producerExtendsTheInputTailAndRepairsAOneMillisecondSlipBeforeUse() {
		for (error in listOf(-1L, 1L)) {
			val inputs = AssInputTimes()
			val q = MaskReadAhead(24 * 8, inputs)
			val work = mutableListOf<Long>()

			fun fill(index: Int) {
				q
					.task(pts(index)) { ms, bytes, start, space ->
						assertTrue(space >= 8)
						work.add(ms)
						bytes.putLong(start, ms)
						8
					}?.invoke()
			}

			fun draw(ms: Long): Boolean =
				q.read(ms, true) { data, offset, _ ->
					assertEquals(ms, data.getLong(offset))
					true
				}
			for (i in 0..28) inputs.offer(pts(i) * 1000)
			for (i in 0..24) {
				assertEquals(i > 0, draw(pts(i)))
				fill(i)
			}
			assertTrue(pts(48) in work)
			val real = pts(30) + error
			inputs.offer(real * 1000)
			inputs.offer(pts(29) * 1000)
			fill(24)
			assertEquals(1, work.count { it == real })
			assertEquals(1, work.count { it == pts(30) })
			for (i in 25..48) assertTrue(draw(if (i == 30) real else pts(i)))
		}
	}

	@Test
	fun correctionCanGrowInsideTheRingWithoutReplayingPadding() {
		val inputs = AssInputTimes()
		val q = MaskReadAhead(24 * 132, inputs)
		val corrected = pts(31) - 1
		val work = mutableListOf<Long>()

		fun fill(i: Int) {
			q
				.task(pts(i)) { t, data, start, space ->
					val length = if (t == corrected) 132 else 128
					assertTrue(space >= length)
					work.add(t)
					data.putLong(start, t)
					data.putLong(start + length - 8, t)
					length
				}?.invoke()
		}
		for (i in 0..28) inputs.offer(pts(i) * 1000)
		for (i in 0..24) {
			q.read(pts(i), true) { _, _, _ -> true }
			fill(i)
		}
		assertTrue(pts(31) in work)
		inputs.offer(corrected * 1000)
		fill(24)
		for (i in 25..48) {
			val ms = if (i == 31) corrected else pts(i)
			assertTrue(
				q.read(ms, true) { data, offset, length ->
					assertEquals(if (ms == corrected) 132 else 128, length)
					assertEquals(ms, data.getLong(offset))
					assertEquals(ms, data.getLong(offset + length - 8))
					true
				},
			)
		}
	}

	@Test
	fun oversizedCorrectionCannotPublishPartialBytesOrDamageTheFollowingMask() {
		val inputs = AssInputTimes()
		val q = MaskReadAhead(24 * 16, inputs)
		for (i in 0..26) inputs.offer(pts(i) * 1000)
		for (i in 0..24) {
			assertEquals(i > 0, consume(q, pts(i)))
			q.task(pts(i), ::store)?.invoke()
		}
		val real = pts(28) - 1
		inputs.offer(real * 1000)
		assertNotNull(
			q.task(pts(24)) { ms, bytes, pos, space ->
				assertEquals(real, ms)
				bytes.putLong(pos, -1L)
				assertTrue(space in 8..14)
				0
			},
		).invoke()
		for (i in 25..27) assertTrue(consume(q, pts(i)))
		assertFalse(consume(q, real))
		assertTrue(consume(q, pts(29)))
	}
}
