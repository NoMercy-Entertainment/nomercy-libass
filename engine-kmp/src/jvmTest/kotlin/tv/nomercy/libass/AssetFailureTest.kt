// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertSame

class AssetFailureTest {
	private val font = listOf(AssetRef("missing.ttf", AssetKind.Font))
	private val errors = mutableListOf<RendererError>()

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
