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
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class SubtitleColorTest {
	@Test
	fun scriptInfoOnly() {
		assertTrue(Boundaries("[Script Info]\nTitle: Example").tv601)
		assertTrue(Boundaries("\uFEFF[Script Info]\nycbcr matrix: tv.601  ").tv601)
		for (matrix in listOf("None", "TV.709", "PC.601", "unknown")) {
			val script = "[Script Info]\nYCbCr Matrix: $matrix\n[Events]\nYCbCr Matrix: TV.601"
			assertFalse(Boundaries(script).tv601)
		}
	}

	@Test
	fun straightRgbPreservesTransparency() {
		assertEquals(0x397ec580, tv601To709(0x4080c080))
		assertEquals(0x000000ff, tv601To709(0x000000ff))
		assertEquals(-1, tv601To709(-1))
	}
}
