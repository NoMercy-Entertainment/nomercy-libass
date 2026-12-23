// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import tv.nomercy.player.video.subtitles.AssRenderer

public actual class AssPlatformContext

public actual object AssRenderers {
	private const val GLYPH_LIMIT = 6000
	private const val BITMAP_CACHE_MIB = 32
	private val binding: Result<LibAss> by lazy {
		runCatching { LibAss.load("nomercy_ass") }
	}
	private var failure: String? = null

	public actual fun create(context: AssPlatformContext): AssRenderer? {
		val lib = binding.getOrNull() ?: return null
		val handle =
			lib.assLibraryInit() ?: run {
				failure = "ass_library_init failed"
				return null
			}
		failure = null
		return NativeAssRenderer(lib, handle, GLYPH_LIMIT, BITMAP_CACHE_MIB)
	}

	public actual fun whyUnavailable(): String? = binding.exceptionOrNull()?.message ?: failure
}
