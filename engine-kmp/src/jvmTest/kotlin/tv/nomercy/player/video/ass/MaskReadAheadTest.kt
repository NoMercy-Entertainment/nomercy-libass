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

    @Test
    fun stillStorageRequiresAnIdleQueueAndExpiresOnResetOrMotion() {
        val inputs = AssInputTimes()
        var restored = -1L
        val q = MaskReadAhead(32, inputs) { data, offset, length ->
            assertEquals(8, length)
            restored = data.getLong(offset)
            true
        }
        val script = skeletonAss().substringBefore("Dialogue:") +
            """Dialogue: 0,0:00:01.00,0:00:02.00,Skeleton,,0,0,0,,{\clip(0,0,100,100)}A"""
        val spans = assertNotNull(StaticAssSpans.index(script.encodeToByteArray()))
        assertNull(q.beginStills())
        inputs.offer(0)
        inputs.offer(41000)
        assertFalse(consume(q, 0))
        assertNotNull(q.task(0, ::store)).invoke()
        assertNull(q.beginStills())
        assertTrue(consume(q, 41))
        val ticket = assertNotNull(q.beginStills())
        assertTrue(q.saveStill(ticket, 1000) { data, offset, room ->
            assertEquals(32, room)
            data.putLong(offset, 42L)
            8
        })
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

    @Test
    fun pauseCanContinuePastAnActiveWriterAndDelayRefillUntilTheSecondCycle() {
        val inputs = AssInputTimes()
        for (i in 0..50) inputs.offer(pts(i) * 1000L)
        val q = MaskReadAhead(800, inputs)
        assertFalse(consume(q, pts(0)))
        val started = CountDownLatch(1)
        val finish = CountDownLatch(1)
        val worker = thread {
            q.task(pts(0)) { ms, data, pos, space ->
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
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
            while (deferred.isAlive && deferred.state != Thread.State.WAITING && System.nanoTime() < deadline) {
                Thread.sleep(1)
            }
            finish.countDown()
            deferred.join(5000)
            assertFalse(deferred.isAlive)
        } finally {
            finish.countDown()
            worker.join(5000)
        }
        assertFalse(worker.isAlive)
        for (i in 1..24) {
            assertTrue(consume(q, pts(i)))
            q.task(pts(i)) { _, _, _, _ -> error("early refill during playback") }?.invoke()
        }
        for (i in 25..48) assertTrue(consume(q, pts(i)))
        assertFalse(consume(q, pts(49)))
    }

    @Test
    fun decodedPairCanPrimeAcrossReorderedCompressedSamples() {
        val origin = 50091708L
        val inputs = AssInputTimes()
        val q = MaskReadAhead(1024, inputs)
        inputs.offer(origin)
        inputs.offer(origin + 125125L)
        assertTrue(inputs.confirmPaused(origin - 41708L, origin))
        assertFalse(consume(q, origin / 1000L))
        assertNotNull(q.prime(origin, ::store)).invoke()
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
        assertTrue(inputs.confirmPaused(origin - 41708L, origin))
        assertFalse(consume(q, origin / 1000L))
        assertNotNull(q.prime(origin, ::store)).invoke()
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

    @Test
    fun stalePausedWorkCannotFillAfterAnotherDrawOrResetToTheSameTime() {
        for (reset in listOf(true, false)) {
            val inputs = AssInputTimes()
            val q = MaskReadAhead(500, inputs)
            inputs.offer(50051500L)
            assertFalse(consume(q, 50051L))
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
            val q = MaskReadAhead(500, inputs)
            inputs.offer(50051500L)
            assertFalse(consume(q, 50051L))
            val work = assertNotNull(q.prime(50051500L, ::store))
            work()
            inputs.offer(50092000L)
            if (refill) work()
            assertEquals(refill, consume(q, 50092L))
            assertTrue(consume(q, 50134L))
        }
    }

    private fun prime(q: MaskReadAhead) {
        for (i in 0..24) {
            assertFalse(consume(q, pts(i)))
            if (i < 24) assertNull(q.task(pts(i), ::store))
        }
    }

    @Test
    fun decoderTimesStartImmediatelyInPresentationOrderAndKeepSubMillisecondTruncation() {
        val inputs = AssInputTimes()
        val q = MaskReadAhead(inputs = inputs)
        val times = listOf(50050L, 50091L, 50133L, 50175L, 50216L)
        for (i in listOf(0, 3, 1, 2, 1, 4)) inputs.offer(times[i] * 1000L + 999L)
        assertFalse(consume(q, times.first(), valid = false))
        val jobs = mutableListOf<Long>()
        assertNotNull(q.task(times.first()) { ms, bytes, start, space ->
            jobs.add(ms)
            store(ms, bytes, start, space)
        }).invoke()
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
                q.task(pts(index)) { ms, bytes, start, space ->
                    assertTrue(space >= 8)
                    work.add(ms)
                    bytes.putLong(start, ms)
                    8
                }?.invoke()
            }
            fun draw(ms: Long): Boolean = q.read(ms, true) { data, offset, _ ->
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
            q.task(pts(i)) { t, data, start, space ->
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
            assertTrue(q.read(ms, true) { data, offset, length ->
                assertEquals(if (ms == corrected) 132 else 128, length)
                assertEquals(ms, data.getLong(offset))
                assertEquals(ms, data.getLong(offset + length - 8))
                true
            })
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
        assertNotNull(q.task(pts(24)) { ms, bytes, pos, space ->
            assertEquals(real, ms)
            bytes.putLong(pos, -1L)
            assertTrue(space in 8..14)
            0
        }).invoke()
        for (i in 25..27) assertTrue(consume(q, pts(i)))
        assertFalse(consume(q, real))
        assertTrue(consume(q, pts(29)))
    }

    @Test
    fun inputClockDoesNotExtrapolateAcrossKnownGapsOrAfterReset() {
        val inputs = AssInputTimes()
        val q = MaskReadAhead(inputs = inputs)
        for (i in 0..26) inputs.offer(pts(i) * 1000)
        inputs.offer(pts(29) * 1000)
        for (i in 0..24) consume(q, pts(i))
        val queued = mutableListOf<Long>()
        assertNotNull(q.task(pts(24)) { ms, _, _, _ -> queued.add(ms); 8 }).invoke()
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
    fun producerCanPublishWhileThePreviousMaskIsBeingBlended() {
        val q = MaskReadAhead(64)
        prime(q)
        val entered = CountDownLatch(1)
        val publish = CountDownLatch(1)
        val published = CountDownLatch(1)
        val task = assertNotNull(q.task(pts(24)) { ms, bytes, offset, length ->
            if (ms == pts(26)) {
                entered.countDown()
                publish.await(5, TimeUnit.SECONDS)
            }
            if (ms == pts(27)) published.countDown()
            store(ms, bytes, offset, length)
        })
        val worker = thread { task() }
        try {
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            assertTrue(q.read(pts(25), true) { data, offset, _ ->
                publish.countDown()
                assertTrue(published.await(2, TimeUnit.SECONDS))
                assertEquals(pts(25), data.getLong(offset))
                true
            })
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
        assertFalse(q.read(pts(25), true) { data, offset, _ ->
            q.reset()
            assertNull(q.beginStills())
            assertEquals(pts(25), data.getLong(offset))
            true
        })
        assertNotNull(q.beginStills())
        assertFalse(consume(q, pts(26)))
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
