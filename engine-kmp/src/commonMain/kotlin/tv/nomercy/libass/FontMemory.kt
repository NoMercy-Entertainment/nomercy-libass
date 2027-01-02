// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

/** Font bytes kept between tracks when there is no disk cache; the oldest goes first. */
internal class FontMemory(
	private val maxBytes: Int,
) {
	private val fonts = linkedMapOf<String, ByteArray>()
	private var size = 0

	operator fun get(key: String): ByteArray? = fonts[key]

	operator fun set(
		key: String,
		data: ByteArray,
	) {
		size -= fonts.remove(key)?.size ?: 0
		while (size > maxBytes - data.size) {
			val oldest = fonts.keys.first()
			size -= checkNotNull(fonts.remove(oldest)).size
		}
		fonts[key] = data
		size += data.size
	}

	fun clear() {
		fonts.clear()
		size = 0
	}
}
