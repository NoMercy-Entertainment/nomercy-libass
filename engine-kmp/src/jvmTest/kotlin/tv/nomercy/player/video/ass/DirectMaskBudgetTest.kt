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
import kotlin.test.assertNotNull
import kotlin.test.assertNull

class DirectMaskBudgetTest {
	@Test
	fun overlappingLayersCannotOverflowThePixelComparison() {
		val cache = DirectMaskBudget(1920, 1080, spareTexture = true, allowMotionCache = true)
		cache.composed(1920 * 1080 * 350)
		assertEquals(cache.peakMiB, cache.limit(8, 0))
	}

	@Test
	fun thePeakAccountsForTextureMemoryAndRequiresHeadroomAndLargeMasks() {
		for (enabled in listOf(true, false)) {
			for (spare in listOf(true, false)) {
				checkPeak(enabled, spare)
			}
		}
		val small = DirectMaskBudget(1280, 720, true, true)
		small.composed(1280 * 720)
		assertEquals(11, small.limit(8, 42))
	}

	private fun checkPeak(
		enabled: Boolean,
		spare: Boolean,
	) {
		val cache = DirectMaskBudget(1920, 1080, spare, enabled)
		val small = if (spare) 15 else 8
		assertEquals(small, cache.limit(8, 0))
		cache.composed(1920 * 720 - 1)
		assertEquals(small, cache.limit(8, 10))
		cache.composed(1920 * 720)
		val peak = if (spare) 32 else 24
		assertEquals(if (enabled) peak else small, cache.limit(8, 20))
		assertEquals(16, cache.limit(16, 20))
		cache.composed(0)
		assertEquals(small, cache.limit(8, 30))
	}

	@Test
	fun shortIntegerWindowsDistinguishFilmRatesFromWholeFrames() {
		fun predict(
			times: List<Long>,
			target: Long,
		): List<Long> {
			val cache = DirectMaskBudget(1920, 1080, true, true)
			for (t in times) cache.observe(t, true)
			return assertNotNull(cache.samples(times.last(), target)).toList()
		}
		val frames = (0..12).map { it * 1000L / 24 }
		val film = (0..12).map { it * 1001L / 24 }
		assertEquals(frames.last(), film.last())
		assertEquals(listOf(1041L, 1083L, 1125L, 1166L), predict(frames, 1010))
		assertEquals(listOf(1042L, 1084L, 1126L, 1167L), predict(film, 1010))
		// Do not preview the frame immediately before an event.
		assertEquals(1084L, predict(film, 1084).first())
		assertEquals(1126L, predict(film, 1085).first())
	}

	@Test
	fun filmPhaseSurvivesRingWrapAndDuplicateDrawsAtAnOffset() {
		val cache = DirectMaskBudget(1920, 1080, true, true)
		val times =
			listOf(
				116409L,
				116451L,
				116492L,
				116534L,
				116576L,
				116618L,
				116659L,
				116701L,
				116743L,
				116784L,
				116826L,
				116868L,
				116909L,
			)
		cache.observe(times.first() - 42, true)
		for (t in times) repeat(2) { cache.observe(t, true) }
		assertEquals(
			listOf(119495L, 119537L, 119579L, 119621L),
			assertNotNull(cache.samples(times.last(), 119470)).toList(),
		)
		cache.observe(116000, true)
		assertNull(cache.samples(116000, 118000))
		for (i in 1..12) cache.observe(116000L + i * 45, true)
		assertEquals(
			listOf(117080L, 117125L, 117170L, 117215L),
			assertNotNull(cache.samples(116540, 117050)).toList(),
		)
	}

	@Test
	fun predictionsRequireAStableCadenceAndExpireOnDeparture() {
		val cache = DirectMaskBudget(1920, 1080, true, true)

		fun advance(t: Long) {
			cache.observe(t, true)
			cache.observe(t, true)
		}
		for (i in 0..11) advance(i * 1001L / 24)
		assertNull(cache.samples(458, 1050))
		advance(500)
		val pts = assertNotNull(cache.samples(500, 1010))
		assertEquals(listOf(1042L, 1084L, 1126L, 1167L), pts.toList())
		assertNull(cache.samples(499, 1010))
		cache.retain(1167)
		advance(800)
		assertEquals(32, cache.limit(8, 800))
		advance(1168)
		assertEquals(15, cache.limit(8, 1168))
		cache.retain(2300)
		advance(300)
		assertEquals(15, cache.limit(8, 300))
		assertNull(cache.samples(300, 1000))
		for (i in 1..13) advance(300 + i * 40L + (i % 2) * 5)
		assertNull(cache.samples(825, 1400))
	}
}
