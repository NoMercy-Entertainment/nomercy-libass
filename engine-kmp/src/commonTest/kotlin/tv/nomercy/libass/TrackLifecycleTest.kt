// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import tv.nomercy.player.video.ass.fonts.RecordingRenderer
import tv.nomercy.player.video.ass.skeletonAss
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertSame
import kotlin.test.assertTrue

class TrackLifecycleTest {
	private val local = TrackInput("local", TrackSource.Text(skeletonAss()))
	private val remote = TrackInput("remote", TrackSource.Url("cue.ass"), FontSources("fonts.json"))
	private val active = mutableSetOf<String>()
	private val engine =
		LibassEngine(RecordingRenderer()) { url, _ ->
			active.add(url)
			try {
				awaitCancellation()
			} finally {
				active.remove(url)
			}
		}

	@Test
	fun replacementCancelsBothDownloadsWithoutCancellingTheCaller() =
		runTest {
			try {
				val old = async { assertFailsWith<RendererError> { engine.loadTrack(remote) } }
				testScheduler.runCurrent()
				assertEquals(setOf("cue.ass", "fonts.json"), active)
				val selected = engine.loadTrack(local)
				testScheduler.runCurrent()
				assertTrue(active.isEmpty())
				assertEquals(Failure.TRACK_SUPERSEDED, old.await().failure)
				assertEquals(selected.token, engine.stats().token)
				assertEquals(RendererState.Ready, engine.state())
			} finally {
				engine.close()
			}
		}

	@Test
	fun clearStopsFontFetchAndASecondClearDoesNothing() =
		runTest {
			try {
				val track = local.copy(fonts = FontSources(urls = listOf("face.ttf")))
				repeat(200) {
					val old = async { assertFailsWith<RendererError> { engine.loadTrack(track) } }
					testScheduler.runCurrent()
					assertEquals(setOf("face.ttf"), active)
					engine.clearTrack()
					testScheduler.runCurrent()
					assertTrue(active.isEmpty())
					assertEquals(Failure.TRACK_SUPERSEDED, old.await().failure)
					val cleared = engine.stats()
					engine.clearTrack()
					assertEquals(cleared, engine.stats())
					assertEquals(RendererState.Idle, engine.state())
				}
			} finally {
				engine.close()
			}
		}

	@Test
	fun closeStopsIndependentFontInspections() =
		runTest {
			val inspection = async { assertFailsWith<CancellationException> { engine.fontsFor(remote) } }
			testScheduler.runCurrent()
			assertEquals(setOf("cue.ass", "fonts.json"), active)
			engine.close()
			testScheduler.runCurrent()
			assertTrue(active.isEmpty())
			inspection.await()
			assertEquals(RendererState.Closed, engine.state())
		}

	@Test
	fun callerCancellationStillWinsWhenReplacementStartsBeforeCleanup() =
		runTest {
			val observed = CompletableDeferred<Throwable?>()
			try {
				val caller =
					launch {
						observed.complete(runCatching { engine.loadTrack(remote) }.exceptionOrNull())
					}
				testScheduler.runCurrent()
				caller.cancel()
				val selected = engine.loadTrack(local)
				caller.join()
				assertIs<CancellationException>(observed.await())
				assertEquals(selected.token, engine.stats().token)
				assertEquals(RendererState.Ready, engine.state())
			} finally {
				engine.close()
			}
		}

	@Test
	fun cancelledCallerLeavesTheExistingSelectionIntact() =
		runTest {
			try {
				engine.loadTrack(local)
				val selected = engine.stats()
				val cancelled =
					async {
						currentCoroutineContext().cancel()
						engine.loadTrack(remote)
					}
				assertFailsWith<CancellationException> { cancelled.await() }
				assertEquals(selected, engine.stats())
				assertEquals(RendererState.Ready, engine.state())
			} finally {
				engine.close()
			}
		}

	@Test
	fun invalidReplacementReportsOneErrorAndClearsTheOldTrack() =
		runTest {
			val errors = mutableListOf<RendererError>()
			engine.on { errors += it }
			try {
				engine.loadTrack(local)
				val invalid = local.copy(source = TrackSource.Text("plain text"))
				val error = assertFailsWith<RendererError> { engine.loadTrack(invalid) }
				assertSame(error, errors.single())
				assertEquals(Failure.TRACK_INVALID, error.failure)
				assertEquals("error", error.failure.severity)
				assertEquals(RendererState.Failed, engine.state())
				assertIs<RenderedFrame.Empty>(engine.render(PresentationTime(1000, 0.0, 0)))
				engine.loadTrack(local)
				assertEquals(RendererState.Ready, engine.state())
				assertEquals(1, errors.size)
			} finally {
				engine.close()
			}
		}

	@Test
	fun activeCallerAbortReportsOnceAndStopsBothDownloads() =
		runTest {
			val errors = mutableListOf<RendererError>()
			engine.on { errors += it }
			try {
				val caller = async { engine.loadTrack(remote) }
				testScheduler.runCurrent()
				assertEquals(setOf("cue.ass", "fonts.json"), active)
				caller.cancel()
				assertFailsWith<CancellationException> { caller.await() }
				caller.join()
				assertTrue(active.isEmpty())
				val error = errors.single()
				assertEquals(Failure.TRACK_ABORTED, error.failure)
				assertEquals("info", error.failure.severity)
				assertIs<CancellationException>(error.cause)
				assertEquals(RendererState.Idle, engine.state())
				engine.loadTrack(local)
				assertEquals(RendererState.Ready, engine.state())
				assertEquals(1, errors.size)
			} finally {
				engine.close()
			}
		}

	@Test
	fun repeatedClearAndSettersAfterClosePreserveTheGeneration() =
		runTest {
			engine.loadTrack(local)
			engine.clearTrack()
			val cleared = engine.stats()
			engine.clearTrack()
			assertEquals(cleared, engine.stats())
			engine.close()
			val closed = engine.stats()
			val size = Size(320, 180)
			engine.setSurface(Surface(size, 1.0, size, size))
			engine.setFontScale(1.25)
			engine.setTargetFps(30.0)
			engine.setPlan(listOf(PlannedRange(1, 100)))
			engine.clearTrack()
			engine.close()
			assertEquals(closed, engine.stats())
			assertIs<RenderedFrame.Empty>(engine.render(PresentationTime(1000, 1.0, 0)))
		}
}
