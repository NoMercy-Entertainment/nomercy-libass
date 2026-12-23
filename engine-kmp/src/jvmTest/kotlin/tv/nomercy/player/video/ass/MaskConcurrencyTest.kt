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
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

internal class MaskConcurrencyTest : MaskQueueFixture() {
	@Test
	fun pauseCanContinuePastAnActiveWriterAndDelayRefillUntilTheSecondCycle() {
		val inputs = AssInputTimes()
		for (i in 0..50) inputs.offer(pts(i) * 1000L)
		val q = MaskReadAhead(800, inputs)
		assertFalse(consume(q, pts(0)))
		val started = CountDownLatch(1)
		val finish = CountDownLatch(1)
		val worker =
			thread {
				q
					.task(pts(0)) { ms, data, pos, space ->
						if (ms == pts(1)) {
							started.countDown()
							finish.await(5, TimeUnit.SECONDS)
						}
						store(ms, data, pos, space)
					}?.invoke()
			}
		try {
			assertTrue(started.await(5, TimeUnit.SECONDS))
			val job = assertNotNull(q.prime(0L, ::store))
			val deferred = thread { job() }
			waitUntilBlocked(deferred)
			finish.countDown()
			deferred.join(5000)
			assertFalse(deferred.isAlive)
		} finally {
			finish.countDown()
			worker.join(5000)
		}
		assertFalse(worker.isAlive)
		checkFirstCycle(q)
	}

	private fun waitUntilBlocked(deferred: Thread) {
		val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
		while (deferred.isAlive && deferred.state != Thread.State.WAITING) {
			if (System.nanoTime() >= deadline) break
			Thread.sleep(1)
		}
	}

	private fun checkFirstCycle(q: MaskReadAhead) {
		for (i in 1..24) {
			assertTrue(consume(q, pts(i)))
			q.task(pts(i)) { _, _, _, _ -> error("early refill during playback") }?.invoke()
		}
		for (i in 25..48) assertTrue(consume(q, pts(i)))
		assertFalse(consume(q, pts(49)))
	}

	private fun pausedProducer(
		q: MaskReadAhead,
		entered: CountDownLatch,
		resume: CountDownLatch,
		published: CountDownLatch? = null,
	) = assertNotNull(
		q.task(pts(24)) { ms, bytes, offset, length ->
			if (ms == pts(26)) {
				entered.countDown()
				resume.await(5, TimeUnit.SECONDS)
			}
			if (ms == pts(27)) published?.countDown()
			store(ms, bytes, offset, length)
		},
	)

	@Test
	fun producerCanPublishWhileThePreviousMaskIsBeingBlended() {
		val q = MaskReadAhead(64)
		prime(q)
		val entered = CountDownLatch(1)
		val publish = CountDownLatch(1)
		val published = CountDownLatch(1)
		val task = pausedProducer(q, entered, publish, published)
		val worker = thread { task() }
		try {
			assertTrue(entered.await(5, TimeUnit.SECONDS))
			assertTrue(
				q.read(pts(25), true) { data, offset, _ ->
					publish.countDown()
					assertTrue(published.await(2, TimeUnit.SECONDS))
					assertEquals(pts(25), data.getLong(offset))
					true
				},
			)
		} finally {
			publish.countDown()
			worker.join(5000)
		}
		assertFalse(worker.isAlive)
		assertTrue(consume(q, pts(26)))
		assertTrue(consume(q, pts(27)))
	}

	@Test
	fun resetDuringReplayInvalidatesTheResultAndCannotRecycleTheBorrowedBytes() {
		val q = MaskReadAhead(128, restore = { _, _, _ -> true })
		prime(q)
		assertNotNull(q.task(pts(24), ::store)).invoke()
		assertFalse(
			q.read(pts(25), true) { data, offset, _ ->
				q.reset()
				assertNull(q.beginStills())
				assertEquals(pts(25), data.getLong(offset))
				true
			},
		)
		assertNotNull(q.beginStills())
		assertFalse(consume(q, pts(26)))
	}

	@Test
	fun aCompletedFrameDoesNotWaitBehindTheProducerAndResetCancelsAnInFlightWrite() {
		val q = MaskReadAhead(128)
		prime(q)
		val entered = CountDownLatch(1)
		val release = CountDownLatch(1)
		val task = pausedProducer(q, entered, release)
		val worker = thread { task() }
		try {
			assertTrue(entered.await(5, TimeUnit.SECONDS))
			assertTrue(consume(q, pts(25)))
			assertTrue(worker.isAlive)
			q.reset()
		} finally {
			release.countDown()
			worker.join(5000)
		}
		assertFalse(worker.isAlive)
		assertFalse(consume(q, pts(26)))
	}
}
