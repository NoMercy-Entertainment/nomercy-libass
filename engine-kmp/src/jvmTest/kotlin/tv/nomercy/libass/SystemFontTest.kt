// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue

private const val CASE = "font-timeline/system-only-family.ass"
private const val SLOT = "@SYSTEM_FAMILY@"

/** fonts/system-only-family-never-used: an installed family draws like one nobody has. */
class SystemFontTest {
	@Test
	fun anInstalledFamilyDrawsAsTheFallback() =
		runTest {
			val fallback = drawn("No Such Family")
			assertTrue(fallback.isNotEmpty())
			for (family in listOf("Arial", "DejaVu Sans", "Times New Roman")) {
				assertEquals(fallback, drawn(family), family)
			}
		}

	private suspend fun drawn(family: String): List<SubtitleImage> {
		val engine = renderer()
		try {
			engine.setSurface(Surface(screen, 1.0, screen, screen))
			engine.loadTrack(TrackInput("id", TrackSource.Text(fixture(CASE).replace(SLOT, family))))
			return assertIs<RenderedFrame.Frame>(engine.render(PresentationTime(0, 1.0, 0))).images
		} finally {
			engine.close()
		}
	}
}
