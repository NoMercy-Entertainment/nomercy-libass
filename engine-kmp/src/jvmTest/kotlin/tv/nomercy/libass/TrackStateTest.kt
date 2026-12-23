// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class TrackStateTest {
	private val cue = TrackInput("cue", TrackSource.Text(fixture("timing/short-lines.ass")))
	private val time = PresentationTime(30, 1.0, 0)

	@Test
	fun sharedCallOrderWithNativeMasks() =
		runTest {
			val engine = renderer()
			try {
				val expected = Json.parseToJsonElement(fixture("lifecycle/track-state.json"))
				assertEquals(expected, engine.observe())
			} finally {
				engine.close()
			}
		}

	private suspend fun LibassEngine.observe() =
		buildJsonObject {
			put("beforeLoad", kind())
			loadTrack(cue)
			put("beforeSurface", kind())
			clearTrack()
			val cleared = stats()
			clearTrack()
			put("clearIdempotent", stats() == cleared)
			put("afterClear", kind())
			setSurface(Surface(screen, 1.0, screen, screen))
			loadTrack(cue)
			put("afterSurfaceAndLoad", kind())
			var notices = 0
			onDiagnostic = { notices++ }
			put("uncappedDraws", invalidRates())
			put("invalidRateNotices", notices)
			checkResume(this)
			val invalid = cue.copy(source = TrackSource.Text("plain text"))
			val error = assertFailsWith<RendererError> { loadTrack(invalid) }
			put("replacementError", error.failure.id)
			put("afterReplacementFailure", kind())
			loadTrack(cue)
			put("afterRecovery", kind())
			close()
			close()
			put("afterClose", kind())
			put("closedError", assertFailsWith<RendererError> { loadTrack(cue) }.failure.id)
		}

	private suspend fun LibassEngine.invalidRates(): Long {
		val before = stats().frames
		for (fps in listOf(0.0, -1.0)) {
			setTargetFps(1.0)
			setTargetFps(fps)
			render(time)
			render(time.copy(mediaTimeMs = 31))
		}
		return stats().frames - before
	}

	private suspend fun LibassEngine.checkResume(result: JsonObjectBuilder) {
		val paused = time.copy(rate = 0.0)
		val before = stats().frames
		setTargetFps(1.0)
		render(time)
		result.put("pausedRepeat", kind(paused))
		result.put("resumeSameTime", kind())
		render(paused)
		result.put("resumeWithinCap", kind(time.copy(mediaTimeMs = 31)))
		result.put("afterResume", kind(time.copy(mediaTimeMs = 32)))
		result.put("resumeDraws", stats().frames - before)
		setTargetFps()
	}

	private suspend fun LibassEngine.kind(sample: PresentationTime = time): String =
		when (val frame = render(sample)) {
			is RenderedFrame.Empty -> "empty"
			is RenderedFrame.Frame -> if (frame.images.any { it.pixels.any { byte -> byte.toInt() != 0 } }) "frame" else "blank"
			is RenderedFrame.Held -> if (frame.reason == HoldReason.SurfaceTooSmall) "surface-too-small" else "restarting"
			is RenderedFrame.Unchanged -> "unchanged"
		}
}
