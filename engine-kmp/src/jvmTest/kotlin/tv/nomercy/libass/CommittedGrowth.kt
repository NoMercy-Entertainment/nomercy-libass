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

private const val MEBIBYTE = 1024L * 1024L
private const val SAMPLE_MILLISECONDS = 2L

private fun committedBytes(): Long =
	(ManagementFactory.getOperatingSystemMXBean() as OperatingSystemMXBean).committedVirtualMemorySize

/** How far the memory of the process rose while the block ran, sampled from a second thread. */
internal fun committedGrowthMebibytes(block: () -> Unit): Long {
	val base = committedBytes()
	val peak = AtomicLong(base)
	var watching = true
	val watcher =
		thread {
			while (watching) {
				peak.accumulateAndGet(committedBytes(), ::max)
				Thread.sleep(SAMPLE_MILLISECONDS)
			}
		}
	try {
		block()
		peak.accumulateAndGet(committedBytes(), ::max)
	} finally {
		watching = false
		watcher.join()
	}
	return (peak.get() - base) / MEBIBYTE
}
