// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import com.sun.jna.Pointer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

private const val WAIT_SECONDS = 10L
private const val ANSWER_SECONDS = 2L
private const val SCRIPT =
	"[Script Info]\nPlayResX: 1920\n[Events]\nDialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,line"

class TrackSwitchDoesNotBlockRenderTest {
	private val entered = CountDownLatch(1)
	private val letGo = CountDownLatch(1)
	private val armed = AtomicBoolean(false)

	@Test
	fun switch01ARenderDuringTheTrackParseIsTurnedAwayAtOnce() = assertTurnedAway("assReadMemory") { it.loadTrack(SCRIPT) }

	@Test
	fun switch02ARenderDuringAFontAddIsTurnedAwayAtOnce() =
		assertTurnedAway("assAddFont") { it.addFont("f", ByteArray(1)) }

	@Test
	fun switch03ARenderDuringTheFontClearIsTurnedAwayAtOnce() = assertTurnedAway("assClearFonts") { it.clearFonts() }

	private fun assertTurnedAway(
		slowCall: String,
		switchWork: (NativeAssRenderer) -> Unit,
	) {
		val renderer = NativeAssRenderer(slowLib(slowCall), Pointer(1L), glyphMax = 1, bitmapCacheMegabytes = 1)
		renderer.frameSize(1920, 1080)
		// Without a track in place render has nothing to draw.
		renderer.loadTrack(SCRIPT)
		renderer.render(0L)
		armed.set(true)

		val pool = Executors.newFixedThreadPool(2)
		try {
			val switching = pool.submit { switchWork(renderer) }
			assertTrue(entered.await(WAIT_SECONDS, TimeUnit.SECONDS), "the switch never reached $slowCall")
			assertRenderTurnedAway(renderer, pool)
			letGo.countDown()
			switching.get(WAIT_SECONDS, TimeUnit.SECONDS)
		} finally {
			letGo.countDown()
			pool.shutdownNow()
			renderer.release()
		}
	}

	// A render that waits for the switch cannot answer within the bound.
	private fun assertRenderTurnedAway(
		renderer: NativeAssRenderer,
		pool: ExecutorService,
	) {
		val before = renderer.droppedRenders()
		val answer = pool.submit<AssFrame?> { renderer.render(1L) }.get(ANSWER_SECONDS, TimeUnit.SECONDS)
		assertFalse(checkNotNull(answer).changed, "a turned-away frame claimed a change")
		assertEquals(before + 1, renderer.droppedRenders(), "the turned-away frame was not counted")
	}

	private fun slowLib(slowCall: String): LibAss =
		standInLibAss { call, _ ->
			if (call == slowCall && armed.get()) {
				entered.countDown()
				letGo.await(WAIT_SECONDS, TimeUnit.SECONDS)
			}
		}
}
