// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import org.junit.Test
import kotlin.test.assertTrue

private const val LEFT_PATCH = 100
private const val LEFT_PATCH_SAMPLE = 150
private const val LEFT_BAR = 160
private const val LEFT_BAR_SAMPLE = 180
private const val BAR_ROW = 300
private const val LEFT_PATCH_BOUND = 320
private const val LEFT_BOUND = 480
private const val CENTRE_SAMPLE = 870
private const val PATCH_ROW = 930
private const val RIGHT_BOUND = 1440
private const val RIGHT_PATCH_BOUND = 1536
private const val RIGHT_BAR = 1600
private const val RIGHT_BAR_SAMPLE = 1620
private const val RIGHT_PATCH = 1640
private const val RIGHT_PATCH_SAMPLE = 1690
private const val BARS_GONE_MS = 3100L
private const val RECOLOURED_MS = 2100L
private const val CLEARED_MS = 4100L

class DirectRegionTest : DirectSurfaceFixture() {
	@Test
	fun separatedDrawingsDoNotUploadTheEmptyMiddleWhenTheyDisappear() {
		val renderer = directTestRenderer()
		try {
			checkSeparatedBars(renderer)
		} finally {
			renderer.release()
		}
	}

	private fun checkSeparatedBars(renderer: NativeAssRenderer) {
		renderer.configureStorageFirst()
		renderer.loadTrack(separatedDrawings())
		val surface = DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT, false, true)
		assertTrue(surface.prepare(null, 0))
		surface.uploadPacked { _, _, _, _, _ -> }
		val image = IntArray(SURFACE_WIDTH * SURFACE_HEIGHT)
		for (ms in listOf(VISIBLE_MS, BARS_GONE_MS)) {
			assertTrue(surface.prepare(renderer, ms))
			surface.preparePackedUpload()
			surface.readSeparated(image)
			if (ms == VISIBLE_MS) {
				assertTrue(
					image[BAR_ROW * SURFACE_WIDTH + LEFT_BAR_SAMPLE] != 0 && image[BAR_ROW * SURFACE_WIDTH + RIGHT_BAR_SAMPLE] != 0,
				)
			} else {
				assertTrue(image.all { it == 0 })
			}
		}
	}

	private fun separatedDrawings(): String =
		skeletonAss().substringBefore("Dialogue:") +
			buildString {
				for (x in listOf(LEFT_BAR, RIGHT_BAR)) {
					appendLine(
						"Dialogue: 1,0:00:01.00,0:00:03.00,Skeleton,,0,0,0,," +
							"""{\an7\pos($x,100)\bord0\shad0\p1}m 0 0 l 96 0 96 600 0 600""",
					)
				}
			}

	private fun DirectAssSurface.readSeparated(image: IntArray) {
		uploadPacked { x, y, columns, rows, buffer ->
			assertTrue(x + columns <= LEFT_BOUND || x >= RIGHT_BOUND)
			PackedRegion(x, y, columns, rows).copyInto(image, buffer)
		}
	}

	@Test
	fun unchangedPixelsBetweenTwoRecolouredDrawingsNeedNoUpload() {
		val renderer = directTestRenderer()
		try {
			checkEdgeColours(renderer)
		} finally {
			renderer.release()
		}
	}

	private fun checkEdgeColours(renderer: NativeAssRenderer) {
		renderer.configureStorageFirst()
		renderer.loadTrack(recolouredEdges())
		val surface = DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT, false, true)
		val image = IntArray(SURFACE_WIDTH * SURFACE_HEIGHT)
		var original = 0
		for (ms in listOf(VISIBLE_MS, RECOLOURED_MS, BARS_GONE_MS, CLEARED_MS)) {
			assertTrue(surface.prepare(renderer, ms))
			surface.preparePackedUpload()
			surface.readChanges(image, ms)
			val edge = image[PATCH_ROW * SURFACE_WIDTH + LEFT_PATCH_SAMPLE]
			if (ms == VISIBLE_MS) original = edge
			if (ms == CLEARED_MS) {
				assertTrue(image.all { it == 0 })
			} else {
				assertTrue(original != 0 && image[PATCH_ROW * SURFACE_WIDTH + CENTRE_SAMPLE] == original)
				assertTrue(edge == image[PATCH_ROW * SURFACE_WIDTH + RIGHT_PATCH_SAMPLE])
				assertTrue((edge != original) == (ms == RECOLOURED_MS))
			}
		}
	}

	private fun recolouredEdges(): String =
		skeletonAss().substringBefore("Dialogue:") +
			buildString {
				appendLine(
					"Dialogue: 0,0:00:01.00,0:00:04.00,Skeleton,,0,0,0,," +
						"""{\an7\pos(100,880)\bord0\shad0\p1}m 0 0 l 1640 0 1640 100 0 100""",
				)
				for (x in listOf(LEFT_PATCH, RIGHT_PATCH)) {
					appendLine(
						"Dialogue: 1,0:00:02.00,0:00:03.00,Skeleton,,0,0,0,," +
							"""{\an7\pos($x,880)\bord0\shad0\1c&H00FF00&\p1}m 0 0 l 100 0 100 100 0 100""",
					)
				}
			}

	private fun DirectAssSurface.readChanges(
		image: IntArray,
		ms: Long,
	) {
		uploadPacked { x, y, columns, rows, buffer ->
			if (ms == RECOLOURED_MS || ms == BARS_GONE_MS) assertTrue(x + columns <= LEFT_PATCH_BOUND || x >= RIGHT_PATCH_BOUND)
			PackedRegion(x, y, columns, rows).copyInto(image, buffer)
		}
	}
}
