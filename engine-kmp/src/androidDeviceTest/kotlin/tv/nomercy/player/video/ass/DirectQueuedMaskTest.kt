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

private const val OVERLAPPING_MASKS = 12
private const val CUE_FRAME = 24
private const val SEEK_END = 29
private const val EARLY_FRAME = 30
private const val LAST_INPUT = 32
private const val RESUME_END = 48
private const val FONT_PRIMED = 57
private const val LAST_FONT_FRAME = 58
private const val EMPTY_TRACK_FRAME = 59
private const val LAST_FRAME = 62
private const val OTHER_FPS = 25f
private const val FPS_NUMERATOR = 24000f
private const val FPS_DENOMINATOR = 1001f

class DirectQueuedMaskTest : DirectSurfaceFixture() {
	@Test
	fun queuedMasksMatchEveryPixelAcrossMotionSeekFontTrackChangeAndClear() {
		val renderer = directTestRenderer()
		val control = directTestRenderer()
		try {
			QueuedMasks(renderer, control).verify(motionScript())
		} finally {
			renderer.release()
			control.release()
		}
	}

	private fun motionScript(): String =
		skeletonAss(TEST_SERIF).substringBefore("Dialogue:") +
			buildString {
				appendLine(
					"""Dialogue: 3,0:00:00.00,0:00:02.30,Skeleton,,0,0,0,,{\an7\pos(40,40)\clip(0,0,1920,1080)}Text""",
				)
				// Repeated intermediate coverage over non-empty pixels.
				// Cross 128-byte packet boundaries and leave an old region
				// behind when the narrow mask moves to the opposite edge.
				appendLine(
					"Dialogue: 0,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,," +
						"""{\an7\pos(7,50)\bord0\shad0\1c&HCD7208&\p1}m 0 0 l 531 0 531 24 0 24""",
				)
				appendLine(
					"Dialogue: 2,0:00:01.00,0:00:02.20,Skeleton,,0,0,0,," +
						"""{\an7\move(7,50,1899,50)\bord0\shad0\alpha&H76&\1c&H3793DC&\p1}m 0 0 l 389 0 389 21 0 21""",
				)
				// A long solid span and a transparent centre cross the
				// packet boundary, including the final unpadded bitmap row.
				appendLine(
					"Dialogue: 1,0:00:01.00,0:00:02.30,Skeleton,,0,0,0,," +
						"""{\an7\pos(7,50)\p1}m 0 0 l 560 0 560 16 0 16 m 70 3 l 70 13 490 13 490 3""",
				)
				repeat(OVERLAPPING_MASKS) { i ->
					val color = if (i % 2 == 0) "00FF00" else "0000FF"
					appendLine(
						"Dialogue: 2,0:00:01.00,0:00:02.50,Skeleton,,0,0,0,," +
							"""{\an7\move($i,10,75,400)\1c&H$color&\alpha&H80&\p1}m 0 0 l 0 100 80 20""",
					)
				}
			}

	private inner class QueuedMasks(
		private val renderer: NativeAssRenderer,
		private val control: NativeAssRenderer,
	) {
		private val candidates = listOf(renderer, control)
		private val actual = IntArray(SURFACE_WIDTH * SURFACE_HEIGHT)
		private val expected = IntArray(actual.size)
		private var surface = DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT, true, true).apply { enableReadAhead() }
		private val reference = DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT, true, true)
		private var narrower = false

		private fun compare(
			ms: Long,
			hit: Boolean,
		) {
			assertTrue(surface.prepare(renderer, ms))
			surface.preparePackedUpload()
			surface.uploadPacked { x, y, columns, count, buffer ->
				narrower = narrower || columns < SURFACE_WIDTH
				PackedRegion(x, y, columns, count).copyInto(actual, buffer)
			}
			reference.drawRows(control, ms, expected, SURFACE_WIDTH)
			assertTrue(surface.replayed == hit, "Unexpected read-ahead result at $ms")
			assertTrue(actual.contentEquals(expected), "Wrong pixels at $ms")
			surface.cachePreview(ms)?.invoke()
		}

		fun verify(script: String) {
			loadCandidates(candidates, script)
			checkSeekAndFont()
			checkReorderedInputs(script)
			assertTrue(narrower)
		}

		private fun pts(i: Int) = i * FRAME_INTERVAL_NUMERATOR / FRAME_INTERVAL_DENOMINATOR

		private fun checkSeekAndFont() {
			for (i in 0..LAST_FRAME) compare(pts(i), i > CUE_FRAME)
			assertFalse(actual.any { it != 0 })
			for (i in 0..SEEK_END) compare(pts(i), i > CUE_FRAME)
			compare(pts(EARLY_FRAME) - 1, false)
			compare(pts(EARLY_FRAME + 1), true)
			compare(pts(LAST_INPUT), true)
			val face = serifBytes()
			for (r in candidates) r.addFont(TEST_SERIF, face)
			for (i in (LAST_INPUT + 1)..LAST_FONT_FRAME) compare(pts(i), i > FONT_PRIMED)
			for (r in candidates) r.loadTrack(skeletonAss().substringBefore("Dialogue:"))
			compare(pts(EMPTY_TRACK_FRAME), false)
			assertFalse(actual.any { it != 0 })
		}

		private fun checkReorderedInputs(script: String) {
			for (r in candidates) r.loadTrack(script)
			val inputs = AssInputTimes()
			surface.cancelReadAhead()
			surface = DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT, true, true).apply { enableReadAhead(inputs) }

			fun sample(i: Int) = if (i == EARLY_FRAME) pts(i) - 1L else pts(i)
			for (i in LAST_INPUT downTo CUE_FRAME) inputs.offer(sample(i) * MICROS_PER_MILLI + (MICROS_PER_MILLI - 1))
			for (i in CUE_FRAME..LAST_INPUT) compare(sample(i), i > CUE_FRAME)
			inputs.reset()
			surface.cancelReadAhead()
			checkResume(inputs)
		}

		private fun checkResume(inputs: AssInputTimes) {
			// Resume with only a paused decoder output. A different rate
			// must not enable prediction, even when the script is moving.
			val origin = pts(CUE_FRAME) * MICROS_PER_MILLI
			inputs.offer(origin)
			compare(pts(CUE_FRAME), false)
			assertTrue(surface.pausedPreview(origin, OTHER_FPS) == null)
			assertTrue(surface.pausedPreview(origin, Float.NaN) == null)
			assertNotNull(surface.pausedPreview(origin, FPS_NUMERATOR / FPS_DENOMINATOR)).invoke()
			for (i in (CUE_FRAME + 1)..RESUME_END) compare(pts(i), true)
			inputs.reset()
			surface.cancelReadAhead()
		}
	}
}
