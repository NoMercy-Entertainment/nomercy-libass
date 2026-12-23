// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import tv.nomercy.libass.Failure
import tv.nomercy.libass.FontBatch
import tv.nomercy.libass.FontPayloads
import tv.nomercy.player.video.subtitles.fontPayloadLength
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class FontPayloadsTest {
	private val face = fontWithNames("Arial Unicode MS", "Arial Unicode MS Family")

	@Test
	fun trailingZeroPaddingDoesNotCreateAnotherFaceInEitherOrder() {
		val padded = face.copyOf(face.size + EXTRA_BYTES)
		for ((first, second) in listOf(face to padded, padded to face)) {
			val seen = FontPayloads()
			assertNotNull(seen.candidate(first)).accept()
			assertNull(seen.candidate(second))
			assertNull(seen.candidate(first.copyOf()))
		}
	}

	@Test
	fun aChangedTableOrNonzeroTrailerIsNotADuplicate() {
		val seen = FontPayloads()
		assertNotNull(seen.candidate(face)).accept()
		val variant = face.copyOf().apply { this[lastIndex] = 0 }
		assertNotNull(seen.candidate(variant))
		assertNotNull(seen.candidate(face + byteArrayOf(1, 0)))
	}

	@Test
	fun truncatedAndUnknownFilesRetainEveryByte() {
		for (size in face.indices) {
			assertEquals(size, face.copyOf(size).fontPayloadLength())
		}
		val collection = "ttcf".encodeToByteArray() + face + ByteArray(EXTRA_BYTES)
		assertEquals(collection.size, collection.fontPayloadLength())
	}

	@Test
	fun rejectingOneOversizedFileDoesNotUseTheRemainingBudget() {
		val warnings = mutableListOf<Failure>()
		val batch = FontBatch({ true }, { warnings += it.failure }, { _, _ -> }, null, face.size)
		assertFalse(batch.accept("large.ttf", face.copyOf(face.size + 1)))
		assertEquals(listOf(Failure.FONT_UNREADABLE), warnings)
		assertTrue(batch.accept("regular.ttf", face))
		assertFalse(batch.accept("second.ttf", fontWithNames("Second", "Second")))
		assertEquals(Failure.ENGINE_OUT_OF_MEMORY, warnings.last())
		assertEquals(listOf("regular.ttf"), batch.attached)
	}

	private companion object {
		const val EXTRA_BYTES = 8
	}
}
