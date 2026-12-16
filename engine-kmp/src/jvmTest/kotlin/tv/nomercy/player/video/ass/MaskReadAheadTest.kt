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
    fun aNearlyFullQueueWaitsForRoomBeforeRenderingAnotherLargeFrame() {
        val q = MaskReadAhead(64)
        prime(q)
        val attempts = mutableListOf<Long>()
        fun fill(i: Int) {
            assertNotNull(q.task(pts(i)) { ms, _, _, space ->
                attempts.add(ms)
                if (space >= 30) 30 else 0
            }).invoke()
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

    @Test
    fun firstPredictionCycleKeepsTheObservedNokiaPhaseAfterResume() {
        // The capture starts partway through a frame. Its 38th timestamp
        // is 51634 ms instead of 51635. Frame 62 must still use 52636.
        val q = MaskReadAhead(500)
        val misses = mutableListOf<Long>()
        for (i in 0..95) {
            val ms = if (i == 37) 51634L else 50091L + (19L + i * 1001L) / 24
            if (!consume(q, ms) && i > 24) misses.add(ms)
            q.task(ms, ::store)?.invoke()
        }
        assertEquals(listOf(51634L), misses)
    }

    @Test
    fun anIrregularTrainingCycleDoesNotOverrideLaterClockCorrections() {
        val q = MaskReadAhead(500)
        val misses = mutableListOf<Long>()
        for (i in 0..95) {
            val ms = if (i == 12) 50591L else 50091L + (19L + i * 1001L) / 24
            if (!consume(q, ms) && i > 24) misses.add(ms)
            q.task(ms, ::store)?.invoke()
        }
        assertEquals(listOf(51593L), misses)
    }

    @Test
    fun firstCycleToleratesAnIsolatedSlipForEveryStartingPhase() {
        for (phase in 0..23) {
            for (error in listOf(-1L, 1L)) {
                val q = MaskReadAhead(500)
                for (i in 0..95) {
                    val ms = (phase + i * 1001L) / 24 + if (i == 37) error else 0
                    assertEquals(i > 24 && i != 37, consume(q, ms), "phase=$phase error=$error i=$i")
                    q.task(ms, ::store)?.invoke()
                }
            }
        }
    }

    @Test
    fun isolatedClockSlipDoesNotRepeatOneSecondLater() {
        for (error in listOf(-1L, 1L)) {
            val q = MaskReadAhead(500)
            prime(q)
            for (i in 24..94) {
                val time = pts(i) + if (i == 61) error else 0
                if (i > 24) assertEquals(i != 61, consume(q, time), "at $i")
                q.task(time, ::store)?.invoke()
            }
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
