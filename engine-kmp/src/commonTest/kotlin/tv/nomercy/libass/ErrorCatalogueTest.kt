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
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import tv.nomercy.player.video.ass.NativeAvailability
import tv.nomercy.player.video.ass.fonts.RecordingRenderer
import tv.nomercy.player.video.ass.skeletonAss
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

	private suspend fun fontFailure(font: () -> ByteArray): Failure? =
		reported(LibassEngine(RecordingRenderer()) { _, _ -> font() }) {
			it.loadTrack(local.copy(fonts = FontSources(urls = listOf("face.ttf"))))
		}

	private suspend fun manifest(): Failure? =
		reported(LibassEngine(RecordingRenderer()) { _, _ -> "not json".encodeToByteArray() }) {
			it.loadTrack(local.copy(fonts = FontSources("fonts.json")))
		}

	private suspend fun TestScope.late(): Failure? {
		val engine = LibassEngine(RecordingRenderer()) { _, _ -> awaitCancellation() }
		val failures = mutableListOf<Failure>()
		engine.on { failures += it.failure }
		val load = async { runCatching { engine.loadTrack(local.copy(fonts = FontSources(urls = listOf("a.ttf")))) } }
		testScheduler.advanceTimeBy(Defaults.MAX_FONT_WAIT_MS.toLong())
		testScheduler.runCurrent()
		val first = failures.firstOrNull()
		load.cancel()
		engine.close()
		return first
	}

	private suspend fun invalid(): Failure? =
		thrown(offline()) { it.loadTrack(local.copy(source = TrackSource.Text("plain text"))) }

	private suspend fun TestScope.superseded(): Failure? {
		val engine = LibassEngine(RecordingRenderer()) { _, _ -> awaitCancellation() }
		val old = async { thrownBy { engine.loadTrack(TrackInput("cue", TrackSource.Url("cue.ass"))) } }
		testScheduler.runCurrent()
		engine.loadTrack(local)
		val failure = old.await()
		engine.close()
		return failure
	}

	private suspend fun thrownBy(act: suspend () -> Unit): Failure? =
		(runCatching { act() }.exceptionOrNull() as? RendererError)?.failure

	private suspend fun TestScope.aborted(): Failure? {
		val engine = LibassEngine(RecordingRenderer()) { _, _ -> awaitCancellation() }
		val failures = mutableListOf<Failure>()
		engine.on { failures += it.failure }
		val load = async { engine.loadTrack(TrackInput("cue", TrackSource.Url("cue.ass"))) }
		testScheduler.runCurrent()
		load.cancel()
		load.join()
		engine.close()
		return failures.firstOrNull()
	}

	private suspend fun closed(): Failure? =
		thrown(offline()) {
			it.close()
			it.loadTrack(local)
		}

	private suspend fun outOfMemory(): Failure? {
		val limits = LibassEngineOptions(GovernorOptions(maxFrameMaskBytes = 1))
		val engine = LibassEngine(SizedMasks(), options = limits) { _, _ -> error("Unexpected fetch") }
		val size = Size(100, 100)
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

	private suspend fun tooSmall(): Failure? {
		val engine = offline()
		val size = Size(8, 8)
		engine.setSurface(Surface(size, 1.0, size, size))
		return reported(engine) {
			it.loadTrack(local)
			it.render(PresentationTime(2000, 0.0, 0))
		}
	}
}
