// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import org.junit.Test
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

private const val OVERLAP_COUNT = 8
private const val BASE_BUDGET_MIB = 15
private const val RAISED_BUDGET_MIB = 32
private const val STATIC_STEP_MS = 40L
private const val LAST_STATIC_SAMPLE_MS = 1480L
private const val PREVIEW_MS = 1500L
private const val FIRST_OVERLAP_MS = 2027L
private const val SECOND_OVERLAP_MS = 2069L
private const val GLYPH_LIMIT = 2500
private const val AFTER_OVERLAPS_MS = 3500L
private const val STATIC_FRAMES = 12L

class DirectSurfaceCacheTest : DirectSurfaceFixture() {
	@Test
	fun aLateFaceInvalidatesThePausedStaticSurface() {
		val width = PREVIEW_WIDTH
		val height = PREVIEW_HEIGHT
		val renderer = platformRenderer()
		try {
			renderer.configureFrame(width, height)
			val track = skeletonAss(TEST_SERIF).replace("Hello", """{\clip(0,0,1920,1080)}Hello""")
			assertTrue(assertNotNull(StaticAssSpans.index(track.encodeToByteArray())).sameStill(TWO_SECONDS_MS, TWO_SECONDS_MS))
			renderer.loadTrack(track)
			val surface = DirectAssSurface(width, height)
			val actual = IntArray(width * height)

			fun picture(): IntArray {
				surface.drawRows(renderer, TWO_SECONDS_MS, actual, width)
				assertTrue(actual.any { it != 0 })
				return actual.copyOf()
			}
			val fallback = picture()
			renderer.addFont(TEST_SERIF, serifBytes())
			val authored = picture()
			assertFalse(fallback.contentEquals(authored), "Paused cue kept its fallback pixels")
			assertTrue(authored.contentEquals(picture()))
			renderer.clearFonts()
			assertTrue(fallback.contentEquals(picture()))
		} finally {
			renderer.release()
		}
	}

	@Test
	fun cachePreviewLeavesTheOldTextureAloneUntilTheExactBoundary() {
		val width = PREVIEW_WIDTH
		val height = PREVIEW_HEIGHT
		val renderer = platformRenderer()
		try {
			renderer.configureFrame(width, height)
			renderer.loadTrack(
				skeletonAss() +
					"Dialogue: 1,0:00:02.00,0:00:03.00,Skeleton,,0,0,0,," +
					"""{\clip(0,0,400,400)\an7\pos(10,10)\p1}m 0 0 l 70 0 70 70 0 70""",
			)
			val surface = DirectAssSurface(width, height)
			val actual = IntArray(width * height)

			fun picture(ms: Long) = surface.drawRows(renderer, ms, actual, width).copyOf()
			val before = picture(PREVIEW_MS)
			val after = picture(TWO_SECONDS_MS)
			assertFalse(before.contentEquals(after))
			assertTrue(before.contentEquals(picture(PREVIEW_MS)))
			assertTrue(assertNotNull(surface.cachePreview(PREVIEW_MS)).invoke() == TWO_SECONDS_MS)
			assertTrue(surface.prepare(renderer, TWO_SECONDS_MS - 1))
			surface.upload { _, _, _ -> error("Premature upload") }
			assertTrue(after.contentEquals(picture(TWO_SECONDS_MS)))
			assertTrue(before.contentEquals(picture(TWO_SECONDS_MS - 1)))
			assertTrue(picture(END_MS).all { it == 0 })
		} finally {
			renderer.release()
		}
	}

	@Test
	fun largeOverlapsRaiseTheBudgetOnlyForLaterFramesAndLeavePixelsUnchanged() {
		val renderer = directTestRenderer(GLYPH_LIMIT)
		try {
			val width = SURFACE_WIDTH
			val height = SURFACE_HEIGHT
			renderer.frameSize(width, height)
			renderer.storageSize(width, height)
			renderer.loadTrack(largeOverlaps())
			val surface = DirectAssSurface(width, height, spareTexture = true, allowMotionCache = true)
			val actual = IntArray(width * height)

			fun picture(ms: Long) = surface.drawRows(renderer, ms, actual, width)
			val expected = picture(FIRST_OVERLAP_MS).copyOf()
			assertTrue(renderer.appliedMiB == BASE_BUDGET_MIB)
			picture(SECOND_OVERLAP_MS)
			assertTrue(renderer.appliedMiB == RAISED_BUDGET_MIB)
			val before = picture(CUE_START_MS).copyOf()
			assertTrue(renderer.appliedMiB == BASE_BUDGET_MIB)
			assertFalse(expected.contentEquals(before))
			for (i in 1L..STATIC_FRAMES) assertTrue(before.contentEquals(picture(CUE_START_MS + i * STATIC_STEP_MS)))
			assertTrue(assertNotNull(surface.cachePreview(LAST_STATIC_SAMPLE_MS)).invoke() == TWO_SECONDS_MS)
			assertTrue(renderer.appliedMiB == RAISED_BUDGET_MIB)
			assertTrue(before.contentEquals(picture(TWO_SECONDS_MS - 1)))
			assertTrue(expected.contentEquals(picture(FIRST_OVERLAP_MS)))
			assertTrue(before.contentEquals(picture(AFTER_OVERLAPS_MS)))
			assertTrue(renderer.appliedMiB == BASE_BUDGET_MIB)
			assertTrue(picture(END_MS).all { it == 0 })
		} finally {
			renderer.release()
		}
	}

	private fun largeOverlaps(): String =
		skeletonAss() +
			buildString {
				repeat(OVERLAP_COUNT) { i ->
					appendLine(
						"Dialogue: 1,0:00:02.00,0:00:03.00,Skeleton,,0,0,0,," +
							"""{\an7\clip(0,0,1920,1080)\bord0\shad0\move(0,$i,240,$i)\p1}m 0 0 l 800 0 800 300 0 300""",
					)
				}
			}
}
