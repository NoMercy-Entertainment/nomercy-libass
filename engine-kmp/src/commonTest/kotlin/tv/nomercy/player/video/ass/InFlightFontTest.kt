// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import tv.nomercy.libass.Defaults
import tv.nomercy.libass.Failure
import tv.nomercy.libass.FontSources
import tv.nomercy.libass.LibassEngine
import tv.nomercy.libass.RendererError
import tv.nomercy.libass.RendererState
import tv.nomercy.libass.TrackInput
import tv.nomercy.libass.TrackSource
import tv.nomercy.player.video.ass.fonts.RecordingRenderer
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class InFlightFontTest {
	private val warnings = mutableListOf<Failure>()
	private val local = TrackInput("id", TrackSource.Text(skeletonAss()))
	private val slow = local.copy(fonts = FontSources(urls = listOf("slow.ttf")))
	private val waitMs = Defaults.MAX_FONT_WAIT_MS.toLong()
	private val face = fontWithNames("Family", "Family")

	@Test
	@OptIn(ExperimentalCoroutinesApi::class)
	fun oneWarningWhileTheScriptStaysReadyAndTheFontCanStillArrive() =
		runTest {
			val font = CompletableDeferred<ByteArray>()
			val renderer = RecordingRenderer()
			val engine = LibassEngine(renderer) { _, _ -> font.await() }
			engine.on { warnings += it.failure }
			try {
				val load = async { engine.loadTrack(slow) }
				testScheduler.advanceTimeBy(waitMs)
				assertEquals(RendererState.Ready, engine.state())
				assertTrue(warnings.isEmpty())
				testScheduler.runCurrent()
				assertEquals(listOf(Failure.FONT_LATE), warnings)
				testScheduler.advanceTimeBy(waitMs * 2)
				assertEquals(RendererState.Ready, engine.state())
				font.complete(face)
				assertEquals(1, load.await().fontsNow)
				assertEquals(listOf("Family"), renderer.added)
				assertEquals(listOf(Failure.FONT_LATE), warnings)
			} finally {
				engine.close()
			}
		}

	@Test
	@OptIn(ExperimentalCoroutinesApi::class)
	fun aReplacementCancelsTheOldWarning() =
		runTest {
			val font = CompletableDeferred<ByteArray>()
			val engine = LibassEngine(RecordingRenderer()) { _, _ -> font.await() }
			engine.on { warnings += it.failure }
			try {
				val old = async { assertFailsWith<RendererError> { engine.loadTrack(slow) } }
				testScheduler.advanceTimeBy(waitMs - 1)
				engine.loadTrack(local)
				assertEquals(Failure.TRACK_SUPERSEDED, old.await().failure)
				testScheduler.advanceTimeBy(waitMs)
				assertEquals(listOf(Failure.TRACK_SUPERSEDED), warnings)
			} finally {
				engine.close()
			}
		}

	@Test
	fun lateFontsSurviveBothFetchesAndOnlyBelongToTheirOwnTrack() =
		runTest {
			val sink = RecordingRenderer()
			val script = CompletableDeferred<ByteArray>()
			val font = CompletableDeferred<ByteArray>()
			val engine = LibassEngine(sink) { url, _ -> if (url == "cue") script.await() else font.await() }
			val track = TrackInput("cue", TrackSource.Url("cue"), FontSources(urls = listOf("third.ttf")))
			val load = async { engine.loadTrack(track) }
			testScheduler.runCurrent()
			engine.addFontLate("first.ttf", byteArrayOf(1))
			script.complete(skeletonAss().encodeToByteArray())
			testScheduler.runCurrent()
			assertEquals(1, sink.parses)
			assertEquals(listOf("first"), sink.added)
			engine.addFontLate("second.ttf", byteArrayOf(2))
			font.complete(fontWithNames("Third", "Third"))
			assertEquals(3, load.await().fontsNow)
			assertEquals(listOf("first.ttf", "second.ttf", "third.ttf"), engine.loadedFonts)
			assertEquals(3, engine.stats().fonts)
			assertEquals(3, sink.added.size)
			assertEquals(1, sink.parses)
			engine.loadTrack(TrackInput("next", TrackSource.Text(skeletonAss())))
			assertTrue(sink.added.isEmpty())
			assertTrue(engine.loadedFonts.isEmpty())
			engine.close()
		}

	@Test
	fun rejectedSubtitleReleasesFontsRegisteredDuringDownload() =
		runTest {
			val sink = RecordingRenderer()
			val script = CompletableDeferred<ByteArray>()
			val engine = LibassEngine(sink) { _, _ -> script.await() }
			val load =
				async {
					assertFailsWith<RendererError> { engine.loadTrack(TrackInput("cue", TrackSource.Url("cue"))) }
				}
			testScheduler.runCurrent()
			engine.addFontLate("first.ttf", byteArrayOf(1))
			assertEquals(1, sink.added.size)
			script.complete("invalid".encodeToByteArray())
			load.await()
			assertTrue(sink.added.isEmpty())
			assertTrue(engine.loadedFonts.isEmpty())
			assertEquals(0, engine.stats().fonts)
			assertEquals(0, sink.parses)
			engine.close()
		}
}
