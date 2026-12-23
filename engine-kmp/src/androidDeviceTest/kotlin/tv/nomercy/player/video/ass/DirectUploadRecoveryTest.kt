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
import kotlin.test.assertTrue

private const val REGION_HEIGHT = 19
private const val REGION_WIDTH = 37
private const val RETRY_MS = 1001L
private const val CLEAR_PREVIEW_MS = 1200L
private const val UNCHANGED_MS = 1400L
private const val UPDATE_MS = 1500L
private const val ERASE_MS = 1600L
private const val REPEATED_ERASE_MS = 1700L
private const val NEXT_FRAME_MS = 1800L
private const val NEXT_CLEAR_MS = 1900L

class DirectUploadRecoveryTest : DirectSurfaceFixture() {
	@Test
	fun packedHistoryTracksSubmissionsAcrossClearPreviewAndFailedWrite() {
		val surface = DirectAssSurface(SMALL_WIDTH, SMALL_HEIGHT, false, true)
		val renderer = directTestRenderer()
		try {
			renderer.storageSize(SMALL_WIDTH, SMALL_HEIGHT)
			renderer.frameSize(SMALL_WIDTH, SMALL_HEIGHT)
			val shape =
				skeletonAss().substringBefore("Dialogue:") +
					"Dialogue: 1,0:00:00.00,0:00:03.00,Skeleton,,0,0,0,," +
					"""{\an7\pos(10,10)\p1\1c&HFF0000&}m 0 0 l 700 0 700 400 0 400"""
			renderer.loadTrack(shape)
			assertTrue(surface.prepare(renderer, CUE_START_MS))
			var pixels = 0
			surface.uploadPacked { _, _, w, h, _ -> pixels += w * h }
			assertTrue(pixels == SMALL_WIDTH * SMALL_HEIGHT)
			assertTrue(surface.prepare(null, CLEAR_PREVIEW_MS))
			assertTrue(surface.prepare(renderer, UNCHANGED_MS))
			surface.uploadPacked { _, _, _, _, _ -> error("Identical image uploaded again") }
			renderer.loadTrack(shape.replace("FF0000", "00FF00"))
			assertTrue(surface.prepare(renderer, UPDATE_MS))
			surface.preparePackedUpload()
			surface.interruptUpdate()
			surface.verifyErase()
			assertTrue(surface.prepare(renderer, NEXT_FRAME_MS))
			surface.preparePackedUpload()
			surface.upload { _, _, _ -> }
			assertTrue(surface.prepare(null, NEXT_CLEAR_MS))
			surface.preparePackedUpload()
			var changed = false
			surface.uploadPacked { _, _, _, _, _ -> changed = true }
			assertTrue(changed)
		} finally {
			renderer.release()
		}
	}

	private fun DirectAssSurface.interruptUpdate() {
		var attempted = false
		kotlin.test.assertFailsWith<IllegalStateException> {
			uploadPacked { _, _, _, _, _ ->
				attempted = true
				error("Interrupted colour update")
			}
		}
		assertTrue(attempted)
	}

	private fun DirectAssSurface.verifyErase() {
		assertTrue(prepare(null, ERASE_MS))
		var erased = 0
		uploadPacked { x, y, w, h, buffer ->
			assertTrue(x == 0 && y == 0)
			assertFalse(ByteArray(buffer.remaining()).also { buffer.get(it) }.any { it != 0.toByte() })
			erased += w * h
		}
		assertTrue(erased == SMALL_WIDTH * SMALL_HEIGHT)
		assertTrue(prepare(null, REPEATED_ERASE_MS))
		uploadPacked { _, _, _, _, _ -> error("Repeated clear") }
	}

	@Test
	fun failedPartialUploadRequiresFullRetryEvenWhenTheNextImageIsClear() {
		val surface = DirectAssSurface(REGION_WIDTH, REGION_HEIGHT)
		assertTrue(surface.prepare(null, 0))
		var calls = 0
		surface.uploadRegions { _, _, _, _, _ -> calls++ }
		assertTrue(calls == 1)
		val renderer = directTestRenderer()
		try {
			renderer.storageSize(REGION_WIDTH, REGION_HEIGHT)
			renderer.frameSize(REGION_WIDTH, REGION_HEIGHT)
			renderer.loadTrack(
				skeletonAss().substringBefore("Dialogue:") +
					"""Dialogue: 1,0:00:00.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(10,10)\p1}m 0 0 l 700 0 700 400 0 400""",
			)
			assertTrue(surface.prepare(renderer, CUE_START_MS))
			kotlin.test.assertFailsWith<IllegalStateException> {
				surface.uploadRegions { _, _, _, _, _ -> error("interrupted upload") }
			}
			assertTrue(surface.prepare(null, RETRY_MS))
			surface.uploadRegions { x, y, columns, count, buffer ->
				assertTrue(x == 0 && y == 0 && columns == REGION_WIDTH && count == REGION_HEIGHT)
				assertFalse(ByteArray(buffer.remaining()).also { buffer.get(it) }.any { it != 0.toByte() })
				calls++
			}
			assertTrue(calls == 2)
		} finally {
			renderer.release()
		}
	}
}
