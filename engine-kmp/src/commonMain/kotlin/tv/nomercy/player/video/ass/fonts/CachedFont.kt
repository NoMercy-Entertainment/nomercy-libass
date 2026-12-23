// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass.fonts

import tv.nomercy.player.video.subtitles.TtfNameParser

// A font, and every name libass should be told to call it.
//
// Names rather than a name. A face answers to its full name and to its family,
// a style line names whichever the typesetter preferred, and a cache holding
// one of the two silently loses every line that asked for the other.
public data class CachedFont(
	val registerNames: List<String>,
	val bytes: ByteArray,
) {
	/** The best of them, for a caller that can only pass one. */
	public val registerName: String get() = registerNames.first()

	// ByteArray compares by identity, so the generated equals would call two
	// entries holding the same font different — and a cache whose equality lies
	// is a cache that cannot be reasoned about.
	override fun equals(other: Any?): Boolean {
		if (this === other) return true
		if (other !is CachedFont) return false

		return registerNames == other.registerNames && bytes.contentEquals(other.bytes)
	}

	override fun hashCode(): Int = HASH_FACTOR * registerNames.hashCode() + bytes.contentHashCode()
}

// The ASS-declared name first when there is one, then the names the font
// reports about itself.
//
// A script says which family it wants, and that string is what libass will
// look for — so it leads. It no longer REPLACES the font's own names: a
// declaration answers the line that carried it and says nothing about the
// other lines in the same script, which is how one declared name used to
// hide the family every other style asked for.
internal fun canonicalFamilies(
	displayName: String,
	bytes: ByteArray,
	assName: String?,
): List<String> {
	val declared: String? = assName?.takeIf { it.isNotBlank() }
	val fallback: String = TtfNameParser.fallbackNameFor(displayName)
	val reported: List<String> = TtfNameParser.extractFontNames(bytes, fallback)

	// The filename is a last resort, not an alias. It is what the parser
	// hands back when the bytes carry no name table at all, and registering
	// a face under it as WELL as under a declared name means two files
	// declaring one family register four names — three of which resolve to
	// nothing.
	val real: List<String> = if (reported == listOf(fallback)) emptyList() else reported

	return (listOfNotNull(declared) + real).distinct().ifEmpty { listOf(fallback) }
}

private const val HASH_FACTOR = 31
