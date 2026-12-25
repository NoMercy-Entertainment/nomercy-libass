// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlin.test.Test
import kotlin.test.assertNull

private const val FRAME_WIDTH = 1920
private const val FRAME_HEIGHT = 1080

// F2 against the real native library (NOMERCY_REQUIRE_LIBASS=1), not a fake.
class MalformedAssContentSurvivesRealLibassTest {
	private fun rendererOrSkip(): AssRenderer? = LibassRequirement.rendererOrSkip()

	@Test
	fun truncatedGarbageAfterTheHeaderDoesNotCrashTheProcess() {
		val renderer: AssRenderer = rendererOrSkip() ?: return
		try {
			renderer.frameSize(FRAME_WIDTH, FRAME_HEIGHT)
			renderer.loadTrack(truncatedGarbageAss())
			renderer.render(0L)
		} finally {
			renderer.release()
		}
	}

	@Test
	fun malformedEventFieldCountsDoNotCrashTheProcess() {
		val renderer: AssRenderer = rendererOrSkip() ?: return
		try {
			renderer.frameSize(FRAME_WIDTH, FRAME_HEIGHT)
			renderer.loadTrack(wrongFieldCountAss())

			renderer.render(500L)
		} finally {
			renderer.release()
		}
	}

	@Test
	fun contentThatFailsTheStructuralGateNeverReachesTheNativeCallAtAll() {
		val renderer: AssRenderer = rendererOrSkip() ?: return
		try {
			renderer.frameSize(FRAME_WIDTH, FRAME_HEIGHT)
			renderer.loadTrack("This is not a subtitle file, just some corrupted download bytes.")

			assertNull(renderer.render(0L), "content with no ASS structure at all should load nothing")
		} finally {
			renderer.release()
		}
	}
}

// Passes the structural gate, garbage after that.
private fun truncatedGarbageAss(): String =
	"""
	[Script Info]
	Title: Truncated
	PlayResX: 1920
	PlayResY: 1080

	[V4+ Styles]
	Format: Name, Fontname, Fonts

	[Events]
	Format: Layer, Start, End, S
	##CORRUPT##${"\u0000".repeat(8)}garbage-not-a-real-dialogue-line
	""".trimIndent()

// Real Dialogue: line with far too few fields for its own Format: line.
private fun wrongFieldCountAss(): String =
	"""
	[Script Info]
	Title: Wrong Field Count

	[V4+ Styles]
	Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
	Style: Default,Arial,20

	[Events]
	Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
	Dialogue: 0,0:00:00.00
	""".trimIndent()
