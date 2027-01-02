// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import tv.nomercy.libass.fontWithNames
import tv.nomercy.libass.fonts.RecordingRenderer
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class FontOrderTest {
	private val script =
		"""
		[Script Info]
		ScriptType: v4.00+
		[V4+ Styles]
		Style: Opening,Intro,28
		Style: Line,Dialogue,28
		Style: Sign,Signs,28
		Style: Ending,Credits,28
		[Events]
		Format: Style, End, Start, Text
		Dialogue: Opening,0:00:05.00,0:00:00.00,Opening
		Dialogue: Line,0:00:20.00,0:00:10.00,Hi, there
		Dialogue: Line,0:01:02.00,0:01:00.00,{\rSign}Shop{\fnScript}Hours
		Dialogue: Ending,0:03:04.00,0:03:00.00,Ending
		""".trimIndent()
	private val input = TrackInput("id", TrackSource.Text(script), FontSources("/fonts.json"))
	private val calls = mutableListOf<String>()
	private val gate = CompletableDeferred<Unit>()
	private val faces = listOf("Credits", "Script", "Signs", "Dialogue", "Intro")
	private val intro = List(fontConcurrency()) { "Intro$it" }

	private fun engine(files: List<String> = faces): LibassEngine =
		LibassEngine(RecordingRenderer()) { url, _ ->
			if (url == "/fonts.json") {
				val manifest =
					files.joinToString(",", "[", "]") { file ->
						val family = file.trimEnd { it.isDigit() }.lowercase()
						"""{"file":"$file.ttf","family":["$family"]}"""
					}
				manifest.encodeToByteArray()
			} else {
				val file = url.substringAfterLast('/').substringBefore('.')
				calls += file
				if (file in intro) gate.await()
				fontWithNames(file, file)
			}
		}

	@Test
	fun directFilesDownloadInFirstUseOrderAndSkipUnusedFaces() =
		runTest {
			val files = faces + "Unused"
			val engine = engine(files)
			try {
				val sources = FontSources("/fonts.json", files.map { "/$it.ttf" })
				// SUBS-23: the ending is three minutes away, so its font waits.
				assertEquals(faces.size - 1, engine.loadTrack(input.copy(fonts = sources)).fontsNow)
				assertEquals(listOf("Intro", "Dialogue", "Script", "Signs"), calls)
			} finally {
				engine.close()
			}
		}

	@Test
	fun aDirectFileTheManifestDoesNotListLoadsAfterTheFirstCuesAndBeforeLaterOnes() =
		runTest {
			val engine = engine()
			try {
				val sources = FontSources("/fonts.json", listOf("/Unlisted.ttf"))
				engine.loadTrack(input.copy(fonts = sources))
				assertEquals("Intro", calls.first())
				assertTrue(calls.indexOf("Unlisted") in 0..<calls.indexOf("Script"), "$calls")
			} finally {
				engine.close()
			}
		}

	@Test
	fun priorityUsesBothWindowsAndReconsidersASeekIntoTheSkip() {
		val position = FontPosition()
		val now = Defaults.BLOCKING_WINDOW_MS.toLong()
		val soon = Defaults.PREFETCH_LEAD_MS.toLong()
		assertEquals(-1L, position.priority(now, now + 1))
		assertEquals(now + 1, position.priority(now + 1, now + 2))
		assertEquals(soon - 1, position.priority(soon - 1, soon))
		assertEquals(Long.MAX_VALUE, position.priority(soon, soon + 1))
		position.plan = listOf(PlannedRange(100, 500))
		assertEquals(Long.MAX_VALUE, position.priority(200, 500))
		position.at = 300
		assertEquals(Long.MIN_VALUE, position.priority(200, 500))
		position.at = 500
		assertEquals(Long.MAX_VALUE, position.priority(200, 500))
	}

	@Test
	fun skipDefersOnlyTheOpeningAndKeepsFirstUseOrder() =
		runTest {
			val engine = engine()
			try {
				engine.setPlan(listOf(PlannedRange(1, 6000)))
				engine.loadTrack(input.copy(source = TrackSource.Text(script.replace("0:00:00.00", "0:00:01.00"))))
				// SUBS-23: a skipped opening and a late ending both wait.
				assertEquals(listOf("Dialogue", "Script", "Signs"), calls)
			} finally {
				engine.close()
			}
		}

	@Test
	fun aLateFontIsAskedForOnlyOnceARenderComesWithinItsWindow() =
		runTest {
			val engine = engine()
			try {
				engine.loadTrack(input)
				engine.render(PresentationTime(59_000, 0.0, 1))
				testScheduler.runCurrent()
				assertEquals(listOf("Intro", "Dialogue", "Script", "Signs"), calls)
				engine.render(PresentationTime(61_000, 0.0, 1))
				testScheduler.runCurrent()
				assertEquals("Credits", calls.last())
				assertEquals(faces.size, calls.size)
				assertTrue("credits.ttf" in engine.stats().fontFiles, "${engine.stats().fontFiles}")
			} finally {
				engine.close()
			}
		}

	@Test
	fun aSignedAddressIsReadOnceUntilTheMemoryIsCleared() =
		runTest {
			val options = LibassEngineOptions(cacheKey = { it.substringBefore('?') })
			val engine =
				LibassEngine(RecordingRenderer(), options = options) { url, _ ->
					calls += url
					fontWithNames("Intro", "Intro")
				}

			suspend fun load(token: String) =
				engine.loadTrack(input.copy(fonts = FontSources(urls = listOf("/Intro.ttf?token=$token"))))
			try {
				load("a")
				load("b")
				assertEquals(listOf("/Intro.ttf?token=a"), calls)
				engine.clearMemory()
				load("c")
				assertEquals(listOf("/Intro.ttf?token=a", "/Intro.ttf?token=c"), calls)
			} finally {
				engine.close()
			}
		}

	@Test
	fun seekDuringDownloadsPrioritizesTheActiveCueWithoutRefetching() =
		runTest {
			val engine = engine(intro + faces.dropLast(1))
			try {
				val loading = async { engine.loadTrack(input) }
				testScheduler.runCurrent()
				assertEquals(RendererState.Ready, engine.state())
				assertEquals(intro, calls)
				engine.render(PresentationTime(60_500, 0.0, 1))
				gate.complete(Unit)
				loading.await()
				assertEquals(intro + listOf("Script", "Signs", "Dialogue", "Credits"), calls)
			} finally {
				engine.close()
			}
		}
}
