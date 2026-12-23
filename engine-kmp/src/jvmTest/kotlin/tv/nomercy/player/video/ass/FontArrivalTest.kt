// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import kotlinx.coroutines.test.runTest
import tv.nomercy.libass.LibassEngine
import tv.nomercy.libass.TrackInput
import tv.nomercy.libass.TrackSource
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class FontArrivalTest {
	@Test
	fun fontArrivalsRepaintThePausedCueWithoutParsingAgain() {
		val lib = recordingBinding() ?: return
		runTest {
			val native = lib.createRenderer()
			val engine = LibassEngine(native) { _, _ -> error("Unexpected fetch") }

			fun pixels(): List<Int> {
				val frame = assertNotNull(native.render(2000))
				assertTrue(frame.images.isNotEmpty())
				return frame.images.map { it.pixels.contentHashCode() }
			}
			try {
				native.frameSize(1280, 720)
				engine.loadTrack(TrackInput("cue", TrackSource.Text(skeletonAss(SERIF_FAMILY))))
				val fallback = pixels()
				assertEquals(fallback, pixels())
				native.addFont(SANS_FAMILY, testFaceBytes(SANS_FACE))
				pixels()
				engine.addFontLate("DejaVuSerif.ttf", testFaceBytes(SERIF_FACE))
				val final = pixels()
				assertTrue(fallback != final)
				assertEquals(final, pixels())
				assertEquals(1, lib.history.count { it == PARSE_TRACK }, lib.history.toString())
				assertEquals(1, lib.history.count { it == "init" })
			} finally {
				engine.close()
			}
		}
	}

	@Test
	fun aFontCanArriveDuringDirectCompositionAndRepaintsTheSameTime() {
		val lib = recordingBinding() ?: return
		val native = lib.createRenderer()
		val worker = Executors.newSingleThreadExecutor()
		val id = Any()
		try {
			native.frameSize(640, 360)
			native.loadTrack(skeletonAss(SERIF_FAMILY))
			val serif = testFaceBytes(SERIF_FACE)
			val sans = testFaceBytes(SANS_FACE)
			var pictures = 0
			assertTrue(
				native.drawDirect(id, 2000) {
					pictures++
					// Another worker must be able to finish the fetch and move on
					// while this frame still owns the native image list.
					worker
						.submit {
							native.addFont(SANS_FAMILY, sans)
							native.addFont(SERIF_FAMILY, serif)
						}.get(3, TimeUnit.SECONDS)
					// addFont has always consumed its input before returning.
					serif.fill(0)
					sans.fill(0)
				},
			)
			assertTrue(native.drawDirect(id, 2000) { pictures++ })
			assertEquals(2, pictures)
			val actual = assertNotNull(native.render(2000)).images.map { it.pixels.contentHashCode() }
			assertTrue(actual.isNotEmpty())
			assertEquals(1, lib.history.count { it == PARSE_TRACK })
			native.clearFonts()
			native.addFont(SANS_FAMILY, testFaceBytes(SANS_FACE))
			native.addFont(SERIF_FAMILY, testFaceBytes(SERIF_FACE))
			assertEquals(actual, assertNotNull(native.render(2000)).images.map { it.pixels.contentHashCode() })
		} finally {
			worker.shutdownNow()
			native.release()
			assertTrue(worker.awaitTermination(5, TimeUnit.SECONDS))
		}
	}

	@Test
	fun directFontHandoffIsBoundedOrderedAndDiscardedOnClearAndRelease() {
		val lib = recordingBinding() ?: return
		val native = lib.createRenderer()
		val id = Any()
		try {
			native.frameSize(640, 360)
			native.loadTrack(skeletonAss())
			assertTrue(native.drawDirect(id, 2000) {})
			lib.captureOnly = true
			val serif = byteArrayOf(1)
			repeat(8) { native.addFont("first$it", serif) }
			assertTrue(lib.fonts.isEmpty())
			native.addFont("ninth", serif)
			assertEquals(List(8) { "first$it" } + "ninth", lib.fonts)
			assertTrue(native.drawDirect(id, 2000) {})
			native.addFont("pending", serif)
			native.addFont("large", serif.copyOf(2 * 1024 * 1024 + 1))
			assertEquals(listOf("pending", "large"), lib.fonts.takeLast(2))
			assertTrue(native.drawDirect(id, 2000) {})
			native.addFont("cleared", serif)
			native.clearFonts()
			assertTrue(native.drawDirect(id, 2000) {})
			native.addFont("released", serif)
		} finally {
			native.release()
		}
		assertEquals(11, lib.fonts.size)
	}

	@Test
	fun fontStorageOutlivesBothOfItsNativeConsumers() {
		val lib = recordingBinding() ?: return
		val native = lib.createRenderer()
		try {
			native.frameSize(1280, 720)
			native.addFont(SANS_FAMILY, testFaceBytes(SANS_FACE))
			native.loadTrack(skeletonAss(SANS_FAMILY))
			assertTrue(assertNotNull(native.render(2000)).images.isNotEmpty())
			lib.history.clear()
			native.clearFonts()
			assertEquals(listOf("free", "stop", "clear"), lib.history)
			assertTrue(assertNotNull(native.render(2000)).images.isNotEmpty())
		} finally {
			native.release()
		}
	}
}
