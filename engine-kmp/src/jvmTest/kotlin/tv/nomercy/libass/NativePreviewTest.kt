// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

private const val DRAWING = """Dialogue: 1,0:00:02.00,0:00:03.00,Skeleton,,0,0,0,,{\clip(0,0,400,400)"""

class NativePreviewTest {
	private val clipped = skeletonAss() + DRAWING + """\an7\pos(10,10)\p1}m 0 0 l 70 0 70 70 0 70"""

	@Test
	fun warmingDoesNotBlockTheCurrentStillOrSwallowTheFirstNewPicture() {
		val lib = recordingBinding() ?: return
		val native = lib.createRenderer()
		val worker = Executors.newSingleThreadExecutor()
		val entered = CountDownLatch(1)
		val resume = CountDownLatch(1)
		val id = Any()
		try {
			native.frameSize(640, 360)
			native.loadTrack(clipped)
			assertTrue(native.drawDirect(id, 1500) {})
			val preview = assertNotNull(native.cachePreview(id, 1500))
			lib.beforeRender = { ms, speculative ->
				if (speculative) {
					assertEquals(2000L, ms)
					entered.countDown()
					assertTrue(resume.await(5, TimeUnit.SECONDS))
				}
			}
			val result = worker.submit<Long?> { preview() }
			assertTrue(entered.await(5, TimeUnit.SECONDS))
			assertTrue(native.drawDirect(id, 1999) { error("Still replaced early") })
			resume.countDown()
			assertEquals(2000L, result.get(5, TimeUnit.SECONDS))
			assertNull(preview())
			assertNull(native.cachePreview(id, 1600))
			verifyStillTransition(native, id)
		} finally {
			resume.countDown()
			worker.shutdownNow()
			native.release()
			assertTrue(worker.awaitTermination(5, TimeUnit.SECONDS))
		}
	}

	@Test
	fun aPictureDrawnAheadDoesNotOutliveAChangeOfLines() {
		val lib = recordingBinding() ?: return
		val native = lib.createRenderer()
		val id = Any()
		val line = TrackEvent(0, 2000, 1000, """0,1,Skeleton,,0,0,0,,{\an7\pos(10,10)\p1}m 0 0 l 70 0 70 70 0 70""")
		val changes =
			listOf(
				{ native.addEvents(listOf(line.copy(number = 1))) },
				{ native.dropEventsBefore(4000) },
				{ native.clearEvents() },
			)
		try {
			native.frameSize(640, 360)
			native.loadHeader(skeletonAss().substringBefore("Dialogue:").encodeToByteArray())
			for ((index, change) in changes.withIndex()) {
				native.addEvents(listOf(line))
				assertTrue(native.drawDirect(id, 2500) {})
				assertTrue(native.acceptsMasks(id))
				change()
				assertFalse(native.acceptsMasks(id), "change $index kept the old owner")
				var pictures = 0
				assertTrue(native.drawDirect(id, 2500) { pictures++ })
				assertEquals(1, pictures, "change $index did not redraw")
			}
		} finally {
			native.release()
		}
	}

	private fun verifyStillTransition(
		native: NativeAssRenderer,
		id: Any,
	) {
		assertTrue(native.drawDirect(id, 1999) { error("Still replaced early") })
		var pictures = 0
		assertTrue(native.drawDirect(id, 2000) { pictures++ })
		assertTrue(native.drawDirect(id, 2100) { error("Duplicate upload") })
		assertTrue(native.drawDirect(id, 1999) { pictures++ })
		assertEquals(2, pictures)
		assertEquals(0L, native.droppedRenders())
	}

	@Test
	fun staleWorkCannotCrossSeeksTracksFontsGeometryOwnersOrRelease() {
		val lib = recordingBinding() ?: return
		val native = lib.createRenderer()
		val id = Any()

		fun job(): () -> Long? {
			assertTrue(native.drawDirect(id, 1500) {})
			return assertNotNull(native.cachePreview(id, 1500))
		}
		try {
			native.frameSize(640, 360)
			native.loadTrack(clipped)
			lib.beforeRender = { _, speculative -> assertTrue(!speculative) }
			val seek = job()
			native.drawDirect(id, 3000) {}
			assertNull(seek())
			val track = job()
			native.loadTrack(clipped)
			native.drawDirect(id, 1500) {}
			assertNull(track())
			val resized = job()
			native.frameSize(320, 180)
			assertNull(resized())
			val owner = job()
			native.drawDirect(Any(), 1500) {}
			assertNull(owner())
			val font = job()
			native.addFont(SERIF_FAMILY, testFaceBytes(SERIF_FACE))
			assertNull(font())
			val release = job()
			native.release()
			assertNull(release())
		} finally {
			native.release()
		}
	}

	private fun withMotionPreview(
		check: (RecordingLibAss, NativeAssRenderer, Any, DirectMaskBudget, () -> Long?) -> Unit,
	) {
		val lib = recordingBinding() ?: return
		val native = lib.createRenderer()
		val cache = DirectMaskBudget(1920, 1080, true, true)
		val id = Any()
		try {
			native.frameSize(1920, 1080)
			native.loadTrack(moving())
			for (i in 0L..12L) assertTrue(native.drawDirect(id, 1000 + i * 40, cache) {})
			check(lib, native, id, cache, assertNotNull(native.cachePreview(id, 1480, cache)))
			assertEquals(15, native.appliedMiB)
		} finally {
			native.release()
		}
	}

	private fun moving() =
		skeletonAss() +
			buildString {
				repeat(8) {
					appendLine(DRAWING + """\move(0,0,100,100)\p1}m 0 0 l 70 0 70 70 0 70""")
				}
			}

	@Test
	fun motionPreviewWarmsOnlyMasksAndTheActualDrawUsesTheActualPts() {
		val lib = recordingBinding() ?: return
		val native = lib.createRenderer()
		val cache = DirectMaskBudget(1920, 1080, true, true)
		val id = Any()
		val actual = mutableListOf<Long>()
		val warm = mutableListOf<Long>()
		try {
			native.frameSize(1920, 1080)
			native.loadTrack(moving())
			lib.beforeRender = { ms, speculative -> (if (speculative) warm else actual).add(ms) }
			for (i in 0L..12L) assertTrue(native.drawDirect(id, 1000 + i * 40, cache) {})
			assertEquals(15, native.appliedMiB)
			assertNull(native.cachePreview(id, 1480))
			assertEquals(2000L, assertNotNull(native.cachePreview(id, 1480, cache))())
			assertEquals(32, native.appliedMiB)
			assertTrue(warm.isNotEmpty())
			assertEquals(listOf(2000L, 2040L, 2080L, 2120L).take(warm.size), warm)
			assertTrue(native.drawDirect(id, 1900, cache) { error("Preview became visible") })
			var pictures = 0
			assertTrue(native.drawDirect(id, 2027, cache) { pictures++ })
			assertEquals(1, pictures)
			assertEquals(listOf(1000L, 2027L), actual)
			assertTrue(native.drawDirect(id, 2160, cache) {})
			assertEquals(15, native.appliedMiB)
			native.render(2180)
			assertEquals(8, native.appliedMiB)
		} finally {
			native.release()
		}
	}

	@Test
	fun queuedMotionPreviewDoesNotStartAfterAdvancingEvenWithinTheStill() {
		withMotionPreview { lib, native, id, cache, preview ->
			assertTrue(native.drawDirect(id, 1800, cache) {})
			lib.beforeRender = { _, speculative -> assertTrue(!speculative) }
			assertNull(preview())
		}
	}

	@Test
	fun arrivingFontsStopAdditionalSpeculativeRenders() {
		withMotionPreview { lib, native, id, cache, preview ->
			val font = testFaceBytes(SERIF_FACE)
			var calls = 0
			lib.beforeRender = { _, speculative ->
				if (speculative) {
					calls++
					native.addFont(SERIF_FAMILY, font)
				}
			}
			preview()
			assertEquals(1, calls)
			assertTrue(native.drawDirect(id, 1600, cache) {})
		}
	}
}
