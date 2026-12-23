// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class MaskOwnerChangeTest {
	private val inputs =
		AssInputTimes().apply {
			offer(0)
			offer(41_708)
		}

	private val queue = MaskReadAhead(32, inputs)

	@Test
	fun ownerChangeCancelsDeferredWorkBeforeFirstPublication() {
		assertFalse(queue.read(0, true) { _, _, _ -> true })
		var called = false
		val work =
			assertNotNull(
				queue.task(0) { _, _, _, _ ->
					called = true
					1
				},
			)
		queue.discardPending()
		work()
		assertFalse(called)
		assertFalse(queue.hasPreparedMasks())
	}

	@Test
	fun ownerChangeWhilePackingTheFirstMaskCannotPublishOldBytes() {
		val entered = CountDownLatch(1)
		val release = CountDownLatch(1)
		assertFalse(queue.read(0, true) { _, _, _ -> true })
		val work =
			assertNotNull(
				queue.task(0) { _, bytes, start, _ ->
					entered.countDown()
					release.await(5, TimeUnit.SECONDS)
					bytes.put(start, 1)
					1
				},
			)
		val producer = thread { work() }
		try {
			assertTrue(entered.await(5, TimeUnit.SECONDS))
			queue.discardPending()
		} finally {
			release.countDown()
			producer.join(5000)
		}
		assertFalse(producer.isAlive)
		assertFalse(queue.hasPreparedMasks())
		assertFalse(queue.read(41, true) { _, _, _ -> error("stale mask") })
	}

	@Test
	fun firstDrawStillSeedsNewWorkAfterAnOwnerChange() {
		assertFalse(queue.read(0, false) { _, _, _ -> true })
		queue.discardPending()
		assertNotNull(queue.task(0) { _, _, _, _ -> 1 }).invoke()
		assertTrue(queue.read(41, true) { _, _, _ -> true })
	}
}
