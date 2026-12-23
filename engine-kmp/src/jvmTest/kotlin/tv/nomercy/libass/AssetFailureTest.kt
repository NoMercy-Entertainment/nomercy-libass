// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import tv.nomercy.player.video.ass.skeletonAss
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertSame
import kotlin.test.assertTrue

class AssetFailureTest {
	private val font = listOf(AssetRef("missing.ttf", AssetKind.Font))
	private val errors = mutableListOf<RendererError>()

	@Test
	fun anUnusedManifestCannotDelayAFontlessTrack() =
		runTest {
			var started = false
			var finished = false
			val assets =
				Assets({ _, _ ->
					started = true
					delay(Defaults.MAX_FONT_WAIT_MS.toLong())
					finished = true
					"[]".encodeToByteArray()
				}) { errors += it }
			val script = TrackSource.Text("[Script Info]\n[Events]")
			val track = TrackInput("id", script, FontSources("fonts.json"))
			assertTrue(assets.resolve(track).refs.isEmpty())
			assertTrue(started)
			assertFalse(finished)
			assertTrue(errors.isEmpty())
		}

	@Test
	fun anEmptyArrayIsValidButAnUnknownManifestReportsOneWarning() =
		runTest {
			var json = "[\n  ]"
			val assets = Assets({ _, _ -> json.encodeToByteArray() }) { errors += it }
			val track = TrackInput("id", TrackSource.Text(skeletonAss()), FontSources("fonts.json"))
			assertTrue(assets.resolve(track).refs.isEmpty())
			assertTrue(errors.isEmpty())
			json = """{"unknown":true}"""
			assertTrue(assets.resolve(track).refs.isEmpty())
			assertEquals(Failure.FONT_MANIFEST_INVALID, errors.single().failure)
		}

	@Test
	fun missingFontReportsOriginalCauseAndKeepsFallbackAvailable() =
		runTest {
			val cause = IllegalStateException()
			val assets = Assets({ _, _ -> throw cause }) { errors += it }
			val loaded = assets.load(font) { true }
			assertEquals(emptyList(), loaded)
			assertEquals(Failure.FONT_MISSING, errors.single().failure)
			assertSame(cause, errors.single().cause)
		}

	@Test
	fun fetchPreservesAReportedRendererFailure() =
		runTest {
			val cause = RendererError(Failure.FONT_UNREADABLE)
			val assets = Assets({ _, _ -> throw cause }) { errors += it }
			assets.load(font) { true }
			assertSame(cause, errors.single())
		}

	@Test
	fun cancellingAFontFetchDoesNotReportAMissingFont() =
		runTest {
			val assets = Assets({ _, _ -> throw CancellationException() }) { errors += it }
			assertFailsWith<CancellationException> { assets.load(font) { true } }
			assertEquals(emptyList(), errors)
		}

	@Test
	fun exhaustedMemoryReachesTheTrackErrorHandler() =
		runTest {
			val assets = Assets({ _, _ -> throw OutOfMemoryError() }) { errors += it }
			assertFailsWith<OutOfMemoryError> { assets.load(font) { true } }
			assertEquals(emptyList(), errors)
		}
}
