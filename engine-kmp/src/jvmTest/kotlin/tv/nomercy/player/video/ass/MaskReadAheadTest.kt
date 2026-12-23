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

internal class MaskReadAheadTest : MaskQueueFixture() {
	@Test
	fun stillStorageRequiresAnIdleQueueAndExpiresOnResetOrMotion() {
		val inputs = AssInputTimes()
		var restored = -1L
		val q =
			MaskReadAhead(32, inputs) { data, offset, length ->
				assertEquals(8, length)
				restored = data.getLong(offset)
				true
			}
		val spans = clipSpans()
		assertNull(q.beginStills())
		inputs.offer(0)
		inputs.offer(41000)
		assertFalse(consume(q, 0))
		assertNotNull(q.task(0, ::store)).invoke()
		assertNull(q.beginStills())
		assertTrue(consume(q, 41))
		val ticket = assertNotNull(q.beginStills())
		saveClip(q, ticket)
		assertFalse(q.saveStill(ticket, 2000) { _, _, room -> room + 1 })
		assertFalse(q.restoreStill(spans, 999))
		assertTrue(q.restoreStill(spans, 1000))
		assertTrue(q.restoreStill(spans, 1999))
		assertEquals(42L, restored)
		assertFalse(q.restoreStill(spans, 2000))
		inputs.offer(83000)
		assertNotNull(q.task(41, ::store)).invoke()
		assertFalse(q.restoreStill(spans, 1000))
		assertFalse(q.saveStill(ticket, 1000) { _, _, _ -> error("stale writer") })
		assertTrue(consume(q, 83))
		val next = assertNotNull(q.beginStills())
		q.reset()
		assertFalse(q.saveStill(next, 1000) { _, _, _ -> error("reset writer") })
	}

	@Test
	fun variableSizesWrapSafelyWhileEarlierFramesAreStillBeingRead() {
		val q = MaskReadAhead(65)
		prime(q)
		for (i in 24..4096) {
			assertNotNull(q.task(pts(i), ::store)).invoke()
			assertTrue(consume(q, pts(i + 1)), "miss after $i")
		}
	}

	@Test
	fun aNearlyFullQueueWaitsForRoomBeforeRenderingAnotherLargeFrame() {
		val q = MaskReadAhead(64)
		prime(q)
		val attempts = mutableListOf<Long>()

		fun fill(i: Int) {
			assertNotNull(
				q.task(pts(i)) { ms, _, _, space ->
					attempts.add(ms)
					if (space >= 30) 30 else 0
				},
			).invoke()
		}
		fill(24)
		assertEquals(listOf(pts(25), pts(26)), attempts)
		assertTrue(q.read(pts(25), true) { _, _, size -> size == 30 })
		fill(25)
		assertEquals(listOf(pts(25), pts(26), pts(27)), attempts)
	}

	@Test
	fun anOwnerChangeAfterACorrectedTimestampRevokesTheRemainingSlots() {
		val q = MaskReadAhead(500)
		prime(q)
		val work = assertNotNull(q.task(pts(24), ::store))
		work()
		assertFalse(consume(q, pts(25) - 1))
		q.discardPending()
		work()
		assertFalse(consume(q, pts(26)))
		assertNull(q.task(pts(26), ::store))
	}

	@Test
	fun exhaustedSpaceOrOneMillisecondErrorNeverSelectsAnotherImage() {
		val q = MaskReadAhead(7)
		prime(q)
		assertNotNull(q.task(pts(24), ::store)).invoke()
		assertFalse(consume(q, pts(25)))
		val normal = MaskReadAhead(500)
		prime(normal)
		assertNotNull(normal.task(pts(24), ::store)).invoke()
		assertFalse(consume(normal, pts(25) - 1))
		// The rejected image must not evict other exact images.
		assertTrue(consume(normal, pts(26)))
		assertFalse(consume(normal, pts(2)))
		assertNull(normal.task(pts(2), ::store))
	}

	private fun clipSpans(): StaticAssSpans {
		val script =
			skeletonAss().substringBefore("Dialogue:") +
				"""Dialogue: 0,0:00:01.00,0:00:02.00,Skeleton,,0,0,0,,{\clip(0,0,100,100)}A"""
		return assertNotNull(StaticAssSpans.index(script.encodeToByteArray()))
	}

	private fun saveClip(
		q: MaskReadAhead,
		ticket: Any,
	) {
		assertTrue(
			q.saveStill(ticket, 1000) { data, offset, room ->
				assertEquals(32, room)
				data.putLong(offset, 42L)
				8
			},
		)
	}
}
