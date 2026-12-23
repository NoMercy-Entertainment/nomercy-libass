// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.subtitles

// One entry in the name table, already decided about.
internal class NameRecord(
	val platform: Int,
	val encoding: Int,
	val language: Int,
	val nameId: Int,
	val length: Int,
	val offset: Int,
) {
	// Lower is better; MISSING means this record is not a candidate.
	//
	// Language is part of the test rather than a detail. Arial Bold carries a
	// Catalan Windows record reading "Arial Negreta", and a parser matching on
	// platform and encoding alone registers the font under that — so an English
	// script asking for "Arial Bold" finds nothing while the font sits loaded.
	// Which record within a name ID wins is a platform-and-language question;
	// which ID is wanted is the caller's, because a face is registered under
	// every one of them.
	fun scoreFor(wantedNameId: Int): Int = if (nameId != wantedNameId) MISSING else platformScore()

	private fun platformScore(): Int =
		when {
			platform == PLATFORM_WINDOWS && encoding == ENCODING_WINDOWS_UNICODE && language == LANGUAGE_US_ENGLISH -> 0
			platform == PLATFORM_UNICODE -> 1
			platform == PLATFORM_MAC && encoding == ENCODING_MAC_ROMAN -> 2
			else -> MISSING
		}

	// Windows and Unicode both store UTF-16 big-endian here, which is why a
	// name read as Latin-1 comes out with a null between every letter.
	fun decode(raw: ByteArray): String =
		when (platform) {
			PLATFORM_WINDOWS, PLATFORM_UNICODE -> utf16Be(raw)
			else -> raw.map { (it.toInt() and BYTE_MASK).toChar() }.joinToString("")
		}.replace("\u0000", "").trim()

	private fun utf16Be(raw: ByteArray): String {
		if (raw.size % 2 != 0) return ""

		val builder = StringBuilder(raw.size / 2)
		for (index in raw.indices step 2) {
			val high: Int = raw[index].toInt() and BYTE_MASK
			val low: Int = raw[index + 1].toInt() and BYTE_MASK
			builder.append(((high shl BITS_PER_BYTE) or low).toChar())
		}
		return builder.toString()
	}
}

private const val PLATFORM_UNICODE = 0
private const val PLATFORM_MAC = 1
private const val PLATFORM_WINDOWS = 3

private const val ENCODING_MAC_ROMAN = 0
private const val ENCODING_WINDOWS_UNICODE = 1

// US English. Anything else is a translated name, which is not what a script
// written in English is asking for.
private const val LANGUAGE_US_ENGLISH = 0x0409
