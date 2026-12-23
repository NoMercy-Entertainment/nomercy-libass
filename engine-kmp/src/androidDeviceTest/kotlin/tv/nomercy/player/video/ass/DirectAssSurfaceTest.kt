// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import org.junit.Test
import tv.nomercy.player.video.subtitles.AssFrameCompositor
import kotlin.test.assertFalse
import kotlin.test.assertTrue

private const val MASK_STEP_X = 19
private const val ROW_SPACING = 200
private const val FIRST_MASK_X = 450
private const val INITIAL_MS = 1750L
private const val NEAR_END_MS = 4321L
private const val OVERLAP_MS = 2010L
private const val RESTORE_MS = 1300L

private const val BLOCK_WIDTH = 325
private const val LAST_SHORT_ROW = 327

class DirectAssSurfaceTest : DirectSurfaceFixture() {
	@Test
	fun exactColoursOverlapsSeeksAndClear() =
		compareWithReference(
			PREVIEW_WIDTH - 1,
			PREVIEW_HEIGHT - 1,
			skeletonAss().replace(
				"Hello from libass",
				"""{\c&H1188FF&\3c&H12EF34&\bord4\alpha&H3A&\move(20,280,1700,920)}Colour""",
			) +
				"""Dialogue: 1,0:00:02.00,0:00:03.00,Skeleton,,0,0,0,,{\c&HFA1234&\alpha&H64&\pos(600,500)}Overlap""",
		)

	@Test
	fun solidBlocksOverwriteOnlyAtFullCoverageAndOpacity() {
		val script =
			skeletonAss() +
				buildString {
					// Previous colour under each test rectangle. A near-opaque
					// source must still preserve the exact destination contribution.
					appendLine(
						"Dialogue: 1,0:00:01.00,0:00:05.00,Skeleton,,0,0,0,," +
							"""{\an7\pos(0,0)\bord0\shad0\c&HFFFFFF&\p1}m 0 0 l 1920 0 1920 1080 0 1080""",
					)
					for ((i, alpha) in listOf("00", "01", "80", "FE", "FF").withIndex()) {
						val y = i * ROW_SPACING
						appendLine(
							"Dialogue: 2,0:00:01.00,0:00:05.00,Skeleton,,0,0,0,," +
								"""{\an7\pos(13,$y)\bord0\shad0\c&HED4008&\alpha&H$alpha&\p1}m 0 0 l 1805 0 1773 177 0 172""",
						)
					}
				}
		compareWithReference(BLOCK_WIDTH, SMALL_HEIGHT + 1, script)
	}

	@Test
	fun blendedChannelsMatchAtAlphaExtremesAndAcrossShortRows() {
		val script =
			skeletonAss().replace("Hello from libass", "Background") +
				buildString {
					for ((i, alpha) in listOf("00", "01", "7F", "80", "FE", "FF").withIndex()) {
						val x = FIRST_MASK_X + i * MASK_STEP_X
						appendLine(
							"Dialogue: 1,0:00:01.00,0:00:05.00,Skeleton,,0,0,0,," +
								"""{\bord0\shad0\an7\pos($x,380)\1c&H81F73D&\alpha&H$alpha&\p1}m 0 0 l 825 1 800 254 20 258""",
						)
					}
				}
		for (width in SMALL_WIDTH..LAST_SHORT_ROW) compareWithReference(width, SMALL_HEIGHT + 1, script)
	}

	private fun compareWithReference(
		width: Int,
		height: Int,
		script: String,
	) {
		val renderer = platformRenderer()
		try {
			renderer.configureFrame(width, height)
			renderer.loadTrack(script)
			val first = DirectAssSurface(width, height)
			val second = DirectAssSurface(width, height)
			val actual = IntArray(width * height) { -1 }
			val compositor = AssFrameCompositor()

			fun upload() {
				first.readRows(actual, width)
			}
			for (ms in listOf(0L, CUE_START_MS, TWO_AND_HALF_SECONDS_MS, NEAR_END_MS, END_MS, OVERLAP_MS, RESTORE_MS)) {
				assertTrue(first.prepare(renderer, INITIAL_MS))
				assertTrue(second.prepare(renderer, ms))
				assertTrue(first.prepare(renderer, ms))
				upload()
				val expected = compositor.referencePixels(renderer, ms, width, height)
				assertTrue(expected.contentEquals(actual), "RGBA mismatch at $ms")
				assertTrue(first.visible == (ms in CUE_START_MS until END_MS))
			}
			assertTrue(first.prepare(null, RESTORE_MS))
			upload()
			assertFalse(first.visible)
			assertTrue(actual.all { it == 0 })
			assertTrue(first.prepare(renderer, RESTORE_MS))
			upload()
			assertTrue(actual.any { it != 0 })
			renderer.loadTrack("")
			assertTrue(first.prepare(renderer, RESTORE_MS))
			upload()
			assertTrue(actual.all { it == 0 })
		} finally {
			renderer.release()
		}
	}
}
