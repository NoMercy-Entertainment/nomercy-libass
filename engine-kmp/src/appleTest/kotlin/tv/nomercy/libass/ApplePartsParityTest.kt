// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.toKString
import kotlinx.coroutines.test.runTest
import okio.FileSystem
import okio.Path.Companion.toPath
import okio.SYSTEM
import platform.posix.getenv
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull

private const val CASE_COUNT = 14

@OptIn(ExperimentalForeignApi::class)
class ApplePartsParityTest {
	// The build script hands the simulator the folder of the shared cases.
	private val folder = assertNotNull(getenv("NOMERCY_LIBASS_CASES")?.toKString()).toPath()

	private fun engine(): LibassEngine =
		LibassEngine(assertNotNull(AssRenderers.create(AssPlatformContext()))) { _, _ -> error("Unexpected fetch") }

	@Test
	fun everyCaseDrawsTheSameInParts() =
		runTest {
			val cases = FileSystem.SYSTEM.list(folder).filter { it.name.endsWith(".ass") }
			for (file in cases) {
				val script = FileSystem.SYSTEM.read(file) { readUtf8() }
				val whole = engine()
				val parts = engine()
				checkParts(whole, parts, file.name, script)
				whole.close()
				parts.close()
			}
			assertEquals(CASE_COUNT, cases.size)
			println("parts equal whole: ${cases.size} of $CASE_COUNT cases")
		}
}
