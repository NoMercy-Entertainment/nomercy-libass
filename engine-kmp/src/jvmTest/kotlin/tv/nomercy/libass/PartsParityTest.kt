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

private val cases =
	listOf(
		"clip",
		"fade",
		"fallback-size",
		"handover",
		"karaoke",
		"move",
		"rotation",
		"static",
		"static2",
		"static3",
		"static4",
		"static5",
		"static6",
		"transform",
	)

class PartsParityTest {
	private fun script(name: String): String =
		checkNotNull(javaClass.getResourceAsStream("/$name.ass")).use { it.readBytes().decodeToString() }

	private fun engine(): LibassEngine? =
		newTestRenderer()?.let { LibassEngine(it) { _, _ -> error("Unexpected fetch") } }

	@Test
	fun everyCaseDrawsTheSameInParts() =
		runTest {
			var equal = 0
			for (name in cases) {
				val whole = engine() ?: return@runTest
				val parts = engine() ?: return@runTest
				checkParts(whole, parts, name, script(name))
				equal++
				whole.close()
				parts.close()
			}
			println("parts equal whole: $equal of ${cases.size} cases")
		}
}
