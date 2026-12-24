// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.subtitles

private val ENCODED_BYTES = Regex("(?:%[0-9A-Fa-f]{2})+")
private const val HEX = 16

// The server encodes direct addresses, not the names inside the manifest. Letter case can differ too.
internal fun fontFileKey(url: String): String =
	url
		.substringBefore('?')
		.substringBefore('#')
		.replace(ENCODED_BYTES) { it.value.percentDecoded() }
		.lowercase()

private fun String.percentDecoded(): String =
	split('%')
		.drop(1)
		.map { it.toInt(HEX).toByte() }
		.toByteArray()
		.decodeToString()
