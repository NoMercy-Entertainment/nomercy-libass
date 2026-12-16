// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
package tv.nomercy.player.video.ass

import java.nio.ByteBuffer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class MaskReadAheadTest {
    private fun pts(index: Int) = index * 1001L / 24

    private fun store(ms: Long, bytes: ByteBuffer, start: Int, space: Int): Int {
        val n = 8 + (ms % 7).toInt()
        if (space < n) return 0
        bytes.putLong(start, ms)
        for (i in 8 until n) bytes.put(start + i, ms.toByte())
        return n
    }

    private fun consume(q: MaskReadAhead, ms: Long, valid: Boolean = true): Boolean =
        q.read(ms, valid) { bytes, start, n ->
            assertEquals(ms, bytes.getLong(start))
            assertEquals(8 + (ms % 7).toInt(), n)
            for (i in 8 until n) assertEquals(ms.toByte(), bytes.get(start + i))
            true
        }

    private fun prime(q: MaskReadAhead) {
        for (i in 0..24) {
            assertFalse(consume(q, pts(i)))
            if (i < 24) assertNull(q.task(pts(i), ::store))
        }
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
    fun exhaustedSpaceOrOneMillisecondErrorNeverSelectsAnotherImage() {
        val q = MaskReadAhead(7)
        prime(q)
        assertNotNull(q.task(pts(24), ::store)).invoke()
        assertFalse(consume(q, pts(25)))
        val normal = MaskReadAhead(500)
        prime(normal)
        assertNotNull(normal.task(pts(24), ::store)).invoke()
        assertFalse(consume(normal, pts(25) - 1))
        assertFalse(consume(normal, pts(26)))
        assertFalse(consume(normal, pts(2)))
        assertNull(normal.task(pts(2), ::store))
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

    @Test
    fun aCompletedFrameDoesNotWaitBehindTheProducerAndResetCancelsAnInFlightWrite() {
        val q = MaskReadAhead(128)
        prime(q)
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val task = assertNotNull(q.task(pts(24)) { ms, bytes, offset, length ->
            if (ms == pts(26)) {
                entered.countDown()
                release.await(5, TimeUnit.SECONDS)
            }
            store(ms, bytes, offset, length)
        })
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
