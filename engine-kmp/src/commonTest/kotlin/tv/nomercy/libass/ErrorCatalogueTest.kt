// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import tv.nomercy.libass.NativeAvailability
import tv.nomercy.libass.fonts.RecordingRenderer
import tv.nomercy.libass.skeletonAss
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull

private class Row(
	val code: String,
	val id: Int,
	val severity: String,
	val raise: suspend TestScope.() -> Failure?,
)

/** ENGINE_CRASHED has no row here: only the web engine runs libass in a worker that can crash. */
@OptIn(ExperimentalCoroutinesApi::class)
class ErrorCatalogueTest {
	private val local = TrackInput("local", TrackSource.Text(skeletonAss()))

	private val rows =
		listOf(
			Row("libass:font/missing", 7100, "warning") { fontFailure { error("404") } },
			Row("libass:font/late", 7101, "warning") { late() },
			Row("libass:font/unreadable", 7102, "warning") { fontFailure { byteArrayOf(1) } },
			Row("libass:font/manifest-invalid", 7103, "warning") { manifest() },
			Row("libass:track/invalid", 7104, "error") { invalid() },
			Row("libass:track/superseded", 7105, "info") { superseded() },
			Row("libass:track/aborted", 7106, "info") { aborted() },
			Row("libass:engine/closed", 7107, "warning") { closed() },
			Row("libass:engine/out-of-memory", 7109, "error") { outOfMemory() },
			Row("libass:native/unavailable", 7110, "fatal") { unavailable() },
			Row("libass:surface/too-small", 7111, "info") { tooSmall() },
			Row("libass:track/event-invalid", 7113, "error") { badEvent() },
			Row("libass:track/not-open", 7114, "warning") { notOpen() },
		)

	@Test
	fun everyCodeIsRaisedWithItsIdAndSeverity() =
		runTest {
			for (row in rows) {
				val failure = assertNotNull(row.raise(this), row.code)
				assertEquals(Triple(row.code, row.id, row.severity), Triple(failure.code, failure.id, failure.severity))
			}
		}

	private suspend fun reported(
		engine: LibassEngine,
		act: suspend (LibassEngine) -> Unit,
	): Failure? {
		val failures = mutableListOf<Failure>()
		engine.on { failures += it.failure }
		runCatching { act(engine) }
		engine.close()
		return failures.firstOrNull()
	}

	private suspend fun thrown(
		engine: LibassEngine,
		act: suspend (LibassEngine) -> Unit,
	): Failure? {
		val cause = runCatching { act(engine) }.exceptionOrNull()
		engine.close()
		return (cause as? RendererError)?.failure
	}

	private fun offline() = LibassEngine(RecordingRenderer()) { _, _ -> error("Unexpected fetch") }

	private suspend fun badEvent(): Failure? =
		thrown(offline()) {
			val header = "[V4+ Styles]\nStyle: Default\n[Events]\nFormat: Layer, Start, End, Text\n"
			it.loadTrack(local.copy(source = TrackSource.Header(header)))
			it.addEvents(listOf(TrackEvent(0, 0, 0, "0,")))
		}

	private suspend fun notOpen(): Failure? = thrown(offline()) { it.clearEvents() }

	private suspend fun fontFailure(font: () -> ByteArray): Failure? =
		reported(LibassEngine(RecordingRenderer()) { _, _ -> font() }) {
			it.loadTrack(local.copy(fonts = FontSources(urls = listOf("face.ttf"))))
		}

	private suspend fun manifest(): Failure? =
		reported(LibassEngine(RecordingRenderer()) { _, _ -> "not json".encodeToByteArray() }) {
			it.loadTrack(local.copy(fonts = FontSources("fonts.json")))
		}

	private fun stalled() = LibassEngine(RecordingRenderer()) { _, _ -> awaitCancellation() }

	private suspend fun TestScope.late(): Failure? =
		reported(stalled()) { engine ->
			val load = async { engine.loadTrack(local.copy(fonts = FontSources(urls = listOf("a.ttf")))) }
			testScheduler.advanceTimeBy(Defaults.MAX_FONT_WAIT_MS.toLong())
			testScheduler.runCurrent()
			load.cancel()
		}

	private suspend fun invalid(): Failure? =
		thrown(offline()) { it.loadTrack(local.copy(source = TrackSource.Text("plain text"))) }

	private suspend fun TestScope.superseded(): Failure? {
		val engine = stalled()
		val old = async { thrownBy { engine.loadTrack(TrackInput("cue", TrackSource.Url("cue.ass"))) } }
		testScheduler.runCurrent()
		engine.loadTrack(local)
		val failure = old.await()
		engine.close()
		return failure
	}

	private suspend fun thrownBy(act: suspend () -> Unit): Failure? =
		(runCatching { act() }.exceptionOrNull() as? RendererError)?.failure

	private suspend fun TestScope.aborted(): Failure? =
		reported(stalled()) { engine ->
			val load = async { engine.loadTrack(TrackInput("cue", TrackSource.Url("cue.ass"))) }
			testScheduler.runCurrent()
			load.cancelAndJoin()
		}

	private suspend fun closed(): Failure? =
		thrown(offline()) {
			it.close()
			it.loadTrack(local)
		}

	private suspend fun outOfMemory(): Failure? {
		val limits = LibassEngineOptions(GovernorOptions(maxFrameMaskBytes = 1))
		val engine = LibassEngine(SizedMasks(), options = limits) { _, _ -> error("Unexpected fetch") }
		return drawn(engine, Size(100, 100))
	}

	private suspend fun drawn(
		engine: LibassEngine,
		size: Size,
	): Failure? {
		engine.setSurface(Surface(size, 1.0, size, size))
		return reported(engine) {
			it.loadTrack(local)
			it.render(PresentationTime(2000, 0.0, 0))
		}
	}

	private fun unavailable(): Failure? {
		val availability = NativeAvailability()
		availability.initialized<String>(null)
		return availability.error?.failure
	}

	private suspend fun tooSmall(): Failure? = drawn(offline(), Size(8, 8))
}
