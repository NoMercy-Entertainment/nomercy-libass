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

private const val SAMPLE_COUNT = 48
private const val TRACK_MS = 6400L
private const val SEEK_STEP_MS = 977L
private const val PREVIEW_LEAD_MS = 80L
private const val SEEK_CYCLE = 4

/** Compare mixed preview and direct writes against a full-row texture. */
class DirectMixedUploadTest : DirectSurfaceFixture() {
	@Test
	fun pendingPixelsNeverLeakAcrossReverseSeeksOrDiscardedPreviews() {
		val source = directTestRenderer()
		val control = directTestRenderer()
		try {
			loadCandidates(listOf(source, control), movingSigns())
			compareUploads(source, control)
		} finally {
			control.release()
			source.release()
		}
	}

	private fun compareUploads(
		source: NativeAssRenderer,
		control: NativeAssRenderer,
	) {
		val actual = IntArray(SURFACE_WIDTH * SURFACE_HEIGHT) { -1 }
		val expected = IntArray(actual.size)
		val surface = DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT, true, true)
		val reference = DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT)
		surface.enableReadAhead()
		repeat(SAMPLE_COUNT) { step ->
			val ms = step * SEEK_STEP_MS % TRACK_MS
			if (step % SEEK_CYCLE == 0) {
				assertTrue(surface.prepare(source, ms + PREVIEW_LEAD_MS))
				surface.preparePackedUpload()
			}
			assertTrue(surface.prepare(source, ms))
			assertTrue(reference.prepare(control, ms))
			reference.readRows(expected, SURFACE_WIDTH)
			if (step % 2 == 0) surface.preparePackedUpload()
			if (step % SEEK_CYCLE == 1) {
				surface.readRows(actual, SURFACE_WIDTH)
			} else {
				surface.uploadPacked { x, y, columns, rows, buffer ->
					PackedRegion(x, y, columns, rows).copyInto(actual, buffer)
				}
			}
			assertTrue(expected.contentEquals(actual), "Incorrect pixels at $ms ms after step $step")
			assertTrue(surface.visible == (ms in CUE_START_MS until END_MS))
		}
	}

	private fun movingSigns(): String =
		skeletonAss().substringBefore("Dialogue:") +
			"""
			Dialogue: 1,0:00:01.00,0:00:05.00,Skeleton,,0,0,0,,{\an7\move(0,0,800,400)\p1}m 0 0 l 880 0 880 550 0 550
			Dialogue: 2,0:00:02.00,0:00:03.00,Skeleton,,0,0,0,,{\an7\pos(1500,730)\p1}m 0 0 l 90 0 90 90 0 90
			""".trimIndent()
}
