// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import com.sun.management.OperatingSystemMXBean
import java.lang.management.ManagementFactory
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread
import kotlin.math.max
import kotlin.test.Test
import kotlin.test.assertTrue
import kotlin.time.measureTime

private const val FRAME_WIDTH = 854
private const val FRAME_HEIGHT = 480
private const val MEBIBYTE = 1024L * 1024L
private const val GROWTH_LIMIT_MEBIBYTES = 384L
private const val FRAME_LIMIT_MILLISECONDS = 2_000L
private val MOMENTS = longArrayOf(0L, 1_500L, 5_500L, 9_500L, 12_000L, 36_000L)

// The two scripts the fuzzer found (issue 13): both declare a picture three pixels wide.
class TinyPictureSizeLimitTest {
	@Test
	fun theFirstFuzzScriptStaysInsideTheLimits() = assertInsideLimits("/memory/tiny-play-res-1.bin")

	@Test
	fun theSecondFuzzScriptStaysInsideTheLimits() = assertInsideLimits("/memory/tiny-play-res-2.bin")

	private fun assertInsideLimits(resource: String) {
		val script = checkNotNull(javaClass.getResourceAsStream(resource)).use { it.readBytes() }
		val renderer = LibassRequirement.rendererOrSkip() as ByteTrackRenderer? ?: return
		val peak = AtomicLong()
		var slowest = 0L
		val base = committedBytes()
		var watching = true
		val watcher =
			thread {
				while (watching) {
					peak.accumulateAndGet(committedBytes(), ::max)
					Thread.sleep(2)
				}
			}
		try {
			val frames = renderer as AssRenderer
			frames.frameSize(FRAME_WIDTH, FRAME_HEIGHT)
			renderer.loadTrackBytes(script)
			for (moment in MOMENTS) {
				slowest = max(slowest, measureTime { frames.render(moment) }.inWholeMilliseconds)
				peak.accumulateAndGet(committedBytes(), ::max)
			}
		} finally {
			watching = false
			watcher.join()
			(renderer as AssRenderer).release()
		}
		val grown = (peak.get() - base) / MEBIBYTE
		println("$resource grew ${grown}MiB, slowest frame ${slowest}ms")
		assertTrue(grown < GROWTH_LIMIT_MEBIBYTES, "grew ${grown}MiB")
		assertTrue(slowest < FRAME_LIMIT_MILLISECONDS, "slowest frame ${slowest}ms")
	}

	private fun committedBytes(): Long =
		(ManagementFactory.getOperatingSystemMXBean() as OperatingSystemMXBean).committedVirtualMemorySize
}
