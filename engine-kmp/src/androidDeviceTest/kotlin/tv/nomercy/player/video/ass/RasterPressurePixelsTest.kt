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
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

private const val PRESSURE_CACHE_MIB = 24
private const val EXPENSIVE_DRAW_NS = 25_000_000L
private const val LAST_INPUT_FRAME = 20L
private const val WARMUP_END_FRAME = 3L
private const val FIRST_REPLAY_FRAME = 4L
private const val WARMUP_END_MS = 125L
private const val AFTER_QUEUE_MS = 875L
private const val AFTER_TRACK_MS = 917L
private const val SMALL_STYLE_MS = 583L
private const val LARGE_STYLE_MS = 250L
private const val MIN_HEIGHT_RATIO = 1.7
private const val INLINE_SIZE_MS = 750L
private const val GAP_MS = 500L
private const val MOTION_MS = 83L
private const val AFTER_SEEK_MS = 1_100L
private const val REPLACEMENT_MS = 166L
private const val NEXT_MOTION_MS = 208L

// An unavailable family forces fallback. Compare a style with an inline
// size override and keep partial uploads on the previous texture.
private val sampleTrack =
	"""
	[Script Info]
	ScriptType: v4.00+
	PlayResX: 1920
	PlayResY: 1080
	[V4+ Styles]
	Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
	Style: Large,MissingTestFace,80,&H00FFFFFF,&H000020F0,&H00101010,&H40000000,0,0,0,0,100,100,0,0,1,1,0,5,0,0,0,1
	Style: Small,MissingTestFace,40,&H00FFFFFF,&H000020F0,&H00101010,&H40000000,0,0,0,0,100,100,0,0,1,1,0,5,0,0,0,1
	[Events]
	Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
	Dialogue: 0,0:00:00.00,0:00:00.25,Large,,0,0,0,,{\move(300,120,1600,320)\blur2\kf25}Moving
	Dialogue: 0,0:00:00.25,0:00:00.42,Large,,0,0,0,,{\pos(960,840)}Sample
	Dialogue: 0,0:00:00.54,0:00:00.75,Small,,0,0,0,,{\pos(960,840)}Sample
	Dialogue: 0,0:00:00.75,0:00:00.90,Large,,0,0,0,,{\pos(960,840)\fs40}Sample
	""".trimIndent() + "\n"

class RasterPressurePixelsTest {
	@Test
	fun exactMasksSurviveSeekAndTrackReplacementWithThreeTextures() {
		assertTrue(DirectAssSurface.available)
		val lib = LibAss.load("ass")
		// Simulate expensive draws without sleeping. All masks come from native libass.
		var clock = 0L
		val direct =
			NativeAssRenderer(lib, assertNotNull(lib.assLibraryInit()), TEST_GLYPHS, TEST_CACHE_MIB) {
				clock += EXPENSIVE_DRAW_NS
				clock
			}
		try {
			val control = directTestRenderer()
			try {
				val comparison = Comparison(direct, control)
				comparison.checkMotionAndFallback()
				comparison.checkTrackChange()
			} finally {
				control.release()
			}
		} finally {
			direct.release()
		}
	}

	private class Comparison(
		val direct: NativeAssRenderer,
		val reference: NativeAssRenderer,
	) {
		private val surface =
			DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT, spareTexture = false, allowMotionCache = true)
		private val times = AssInputTimes()
		private val texture = IntArray(SURFACE_WIDTH * SURFACE_HEIGHT) { -1 }
		private val referencePixels = AssFrameCompositor()

		init {
			surface.enableReadAhead(times)
			direct.frameSize(SURFACE_WIDTH, SURFACE_HEIGHT)
			reference.frameSize(SURFACE_WIDTH, SURFACE_HEIGHT)
			load(sampleTrack)
		}

		private fun load(script: String) {
			direct.loadTrack(script)
			reference.loadTrack(script)
			assertTrue(direct.hasTrack() && reference.hasTrack())
			assertTrue(!surface.validPreview(direct))
		}

		private fun compare(
			ms: Long,
			replay: Boolean = false,
		): Int {
			assertTrue(surface.prepare(direct, ms))
			assertEquals(replay, surface.replayed, "Unexpected replay at $ms")
			surface.preparePackedUpload()
			surface.uploadPacked { x, y, w, h, bytes -> PackedRegion(x, y, w, h).copyInto(texture, bytes) }
			val expected = referencePixels.referencePixels(reference, ms, SURFACE_WIDTH, SURFACE_HEIGHT)
			assertTrue(expected.contentEquals(texture), "Different pixels at $ms")
			val top = texture.indexOfFirst { it != 0 }
			if (top < 0) return 0
			return texture.indexOfLast { it != 0 } / SURFACE_WIDTH - top / SURFACE_WIDTH + 1
		}

		private fun prime() {
			for (i in 0L..LAST_INPUT_FRAME) {
				times.offer(i * FRAME_INTERVAL_NUMERATOR * MICROS_PER_MILLI / FRAME_INTERVAL_DENOMINATOR)
			}
			for (i in 0L..WARMUP_END_FRAME) compare(i * FRAME_INTERVAL_NUMERATOR / FRAME_INTERVAL_DENOMINATOR)
			assertEquals(PRESSURE_CACHE_MIB, direct.appliedMiB)
			assertNotNull(surface.cachePreview(WARMUP_END_MS)).invoke()
			assertTrue(surface.hasPreparedMasks())
		}

		fun checkMotionAndFallback() {
			prime()
			val heights =
				(FIRST_REPLAY_FRAME..LAST_INPUT_FRAME).associate { i ->
					val ms = i * FRAME_INTERVAL_NUMERATOR / FRAME_INTERVAL_DENOMINATOR
					ms to compare(ms, replay = true)
				}
			assertTrue(!surface.hasPreparedMasks())
			compare(AFTER_QUEUE_MS)
			assertEquals(PRESSURE_CACHE_MIB, direct.appliedMiB)
			assertEquals(0, compare(AFTER_TRACK_MS))
			val small = heights.getValue(SMALL_STYLE_MS)
			assertTrue(small > 0 && heights.getValue(LARGE_STYLE_MS) > small * MIN_HEIGHT_RATIO)
			assertEquals(small, heights.getValue(INLINE_SIZE_MS))
			surface.cancelReadAhead()
			times.reset()
			compare(LARGE_STYLE_MS)
			assertEquals(TEST_CACHE_MIB, direct.appliedMiB)
			assertEquals(0, compare(GAP_MS))
			compare(MOTION_MS)
			assertEquals(0, compare(AFTER_SEEK_MS))
		}

		fun checkTrackChange() {
			prime()
			// Discard the pending upload and replace the track at that exact timestamp.
			assertTrue(surface.prepare(direct, REPLACEMENT_MS) && surface.replayed)
			surface.preparePackedUpload()
			load(sampleTrack.replace("Moving", "Another").replace("Sample", "Replacement"))
			compare(REPLACEMENT_MS)
			assertEquals(TEST_CACHE_MIB, direct.appliedMiB)
			compare(NEXT_MOTION_MS)
			compare(LARGE_STYLE_MS)
			load(sampleTrack.replace("Sample", ""))
			assertEquals(0, compare(LARGE_STYLE_MS))
			load(sampleTrack)
			assertTrue(compare(LARGE_STYLE_MS) > 0)
			assertEquals(0, compare(GAP_MS))
		}
	}
}
