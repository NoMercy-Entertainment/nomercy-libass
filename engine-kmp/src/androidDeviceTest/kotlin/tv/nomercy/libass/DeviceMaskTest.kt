// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.test.runTest
import tv.nomercy.player.video.ass.newTestRenderer
import kotlin.test.Test
import kotlin.test.assertNotNull
import kotlin.time.Duration.Companion.minutes

class DeviceMaskTest {
	private fun read(name: String): String =
		checkNotNull(DeviceMaskTest::class.java.getResourceAsStream("/$name")).bufferedReader().use { it.readText() }

	@Test
	fun compareWithDesktop() =
		runTest(timeout = 5.minutes) {
			val engine = LibassEngine(assertNotNull(newTestRenderer())) { _, _ -> error("Unexpected fetch") }
			val screen = Size(320, 180)
			engine.setSurface(Surface(screen, 1.0, screen, screen))
			try {
				for (chunk in chunks(::read)) {
					engine.checkChunk(chunk, read(chunk.name + ".ass"))
				}
			} finally {
				engine.close()
			}
		}
}
