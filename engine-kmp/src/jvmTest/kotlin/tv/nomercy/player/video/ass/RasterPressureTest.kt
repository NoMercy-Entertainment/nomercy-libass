// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import kotlin.test.Test

class RasterPressureTest {
	@Test
	fun peakWindowDoesNotWrapIntoThePast() {
		val owner = Any()
		val pressure = RasterPressure()
		for (offset in 3L downTo 1L) pressure.observe(owner, Long.MAX_VALUE - offset, 20_000_000L, true)
		check(pressure.keepPeak(owner, Long.MAX_VALUE, true))
		pressure.replayed(owner, Long.MAX_VALUE, animated = true)
		check(pressure.covers(owner, Long.MAX_VALUE))
		check(!pressure.observe(owner, 0L, 20_000_000L, true))
		check(!pressure.covers(owner, 0L))
	}

	@Test
	fun replaysMaintainWarmMotionButCannotStartANewPeak() {
		val opening = RasterPressure()
		val track = Any()
		for (i in 0L..2L) opening.observe(track, 160_034 + i * 42, 42_000_000, true)
		for (i in 3L..960L) {
			val pts = 160_034 + i * 42
			check(opening.keepPeak(track, pts, true)) { "Unnecessary eviction at $pts" }
			if (i % 2 == 0L) {
				opening.replayed(track, pts, animated = true)
			} else {
				check(!opening.observe(track, pts, 1_000_000, true))
			}
		}
		val lastMotion = 160_034L + 960 * 42
		for (i in 1L..48L) opening.replayed(track, lastMotion + i * 42)
		check(!opening.keepPeak(track, lastMotion + 49 * 42, true))
		for (i in 49L..100L) opening.replayed(track, lastMotion + i * 42, animated = true)
		check(!opening.keepPeak(track, lastMotion + 101 * 42, true))
	}

	@Test
	fun onlyContinuousDistinctFramesExtendTheWindow() {
		val p = RasterPressure()
		val first = Any()
		val other = Any()
		// Synthetic sequence around the 8010 opening sample. Repeated reads of one prepared PTS are one sample.
		check(!p.observe(first, 58_600, 68_718_582, true))
		check(!p.observe(first, 58_600, 68_718_582, true))
		check(!p.observe(first, 58_641, 41_700_000, true))
		check(p.observe(first, 58_683, 68_718_582, true))
		check(p.covers(first, 58_683) && p.covers(first, 60_683))
		check(!p.covers(first, 58_682) && !p.covers(first, 60_684))
		check(!p.covers(other, 58_683))
		check(!p.keepPeak(first, 58_784, true)) // No matching replay between draws.
		check(!p.keepPeak(other, 58_725, true))
		check(!p.keepPeak(first, 58_725, false))
		p.replayed(first, 58_725)
		check(p.keepPeak(first, 58_766, true))
		p.replayed(first, 58_766)
		p.replayed(first, 58_808)
		check(p.keepPeak(first, 58_850, true))
		check(!p.observe(first, 58_850, 50_000_000, true))
		check(p.covers(first, 58_891))
		for (i in 1L..43L) p.replayed(first, 58_850 + i * 42)
		check(p.keepPeak(first, 60_683, true))
		check(!p.keepPeak(first, 60_684, true))
		check(!p.keepPeak(first, 58_725, true))
		check(!p.observe(null, 58_725, 70_000_000, true))
		check(!p.covers(first, 58_725))
	}

	@Test
	fun memoryCostAndOwnerChangesGateThePeak() {
		val p = RasterPressure()
		val first = Any()
		val other = Any()
		for (i in 0L..30L) {
			check(!p.observe(null, i * 42, 135_200_000, true))
		}
		for (i in 0L..30L) {
			check(!p.observe(first, i * 42, 68_718_582, false))
		}
		for (i in 0L..30L) {
			check(!p.observe(first, i * 42, 4_400_000, true))
		}
		for (i in 0L..3L) {
			val elapsed = if (i == 1L) 1_000L else 20_000_000L
			check(p.observe(first, i * 42, elapsed, true) == (i == 3L))
		}
		check(!p.observe(other, 168, 42_000_000, true))
		check(!p.covers(first, 168))
		check(!p.observe(other, 210, 42_000_000, true))
		check(!p.observe(other, 2_000, 42_000_000, true))
		check(!p.observe(other, 42, 42_000_000, true))
		check(!p.covers(other, 42))
	}
}
