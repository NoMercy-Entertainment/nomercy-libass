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
import kotlin.test.assertSame

class PlayResGuardTest {
	@Test
	fun aUsualPictureSizeKeepsTheSameBytes() {
		val script = "[Script Info]\nPlayResX: 1920\r\n  PlayResY:100\nTitle: PlayResX: 3".encodeToByteArray()

		assertSame(script, script.withoutTinyPlayRes())
	}

	@Test
	fun aTinyPictureSizeReadsAsNotGiven() {
		assertEquals("PlayResX: 0\nPlayResY: 00", guarded("PlayResX: 3\nPlayResY: 99"))
	}

	@Test
	fun garbageAfterATinyNumberGoesWithIt() {
		assertEquals("PlayResX: 0000000 x", guarded("PlayResX: 3ginL,0 x"))
	}

	@Test
	fun aSignOrLeadingZeroDoesNotHideATinySize() {
		assertEquals("PlayResX: 0000\r\n\tPlayResY:  0000", guarded("PlayResX: -500\r\n\tPlayResY:  0003"))
	}

	@Test
	fun aByteOrderMarkDoesNotHideATinySize() {
		assertEquals("\uFEFFPlayResX: 0", guarded("\uFEFFPlayResX: 3"))
	}

	private fun guarded(script: String): String =
		script.encodeToByteArray().withoutTinyPlayRes().decodeToString()
}
