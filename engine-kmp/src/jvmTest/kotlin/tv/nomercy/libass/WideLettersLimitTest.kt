// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue

// libass holds its 384 MiB, and the frame is copied out of it twice.
private const val GROWTH_LIMIT_MEBIBYTES = 2_048L

// A picture far wider than the libass bitmap limit holds (issue 13).
class WideLettersLimitTest {
	@Test
	fun staysInsideTheMemoryLimitAndSaysWhatWasLeftOut() {
		val script =
			checkNotNull(javaClass.getResourceAsStream("/memory/wide-letters.bin")).use { it.readBytes() }
		val renderer = LibassRequirement.rendererOrSkip() ?: return
		assertIs<ByteTrackRenderer>(renderer)
		val notices = mutableListOf<String>()
		val output = FrameOutput(renderer, { throw it }, { notices.add(it) }, MaskBudget(Int.MAX_VALUE))
		val size = Size(854, 480)
		val grown =
			try {
				committedGrowthMebibytes {
					output.setSurface(Surface(size, 1.0, size, size))
					renderer.loadTrackBytes(script)
					output.render(1, Boundaries(script.decodeToString()), PresentationTime(1_500, 0.0, 0))
				}
			} finally {
				renderer.release()
			}

		assertTrue(grown < GROWTH_LIMIT_MEBIBYTES, "grew ${grown}MiB")
		assertEquals(listOf("memory/frame-over-cap"), notices)
	}
}
