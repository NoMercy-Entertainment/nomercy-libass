// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import tv.nomercy.player.video.subtitles.fontPayloadLength

// Track the accepted bytes without copying them. Family names are not unique
// across variants, weights, or versions of a font.
internal class FontPayloads {
	private val seen = mutableMapOf<Int, MutableList<ByteArray>>()

	fun candidate(bytes: ByteArray): Candidate? {
		val length = bytes.fontPayloadLength()
		if (seen[length]?.any { it.samePayload(bytes, length) } == true) return null
		return Candidate(bytes, length)
	}

	// Keep references only after validation and the track's memory checks.
	inner class Candidate(
		private val bytes: ByteArray,
		private val length: Int,
	) {
		fun accept() {
			seen.getOrPut(length) { mutableListOf() }.add(bytes)
		}
	}

	private fun ByteArray.samePayload(
		other: ByteArray,
		length: Int,
	): Boolean =
		if (size == other.size) {
			contentEquals(other)
		} else {
			(0 until length).all { this[it] == other[it] }
		}
}
