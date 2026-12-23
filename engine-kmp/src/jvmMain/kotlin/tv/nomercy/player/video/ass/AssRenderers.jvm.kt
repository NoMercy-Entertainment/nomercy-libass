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
	private val binding by lazy { AssBinding("nomercy_ass") }

	public actual fun create(context: AssPlatformContext): AssRenderer? {
		val lib = binding.library ?: return null
		val handle = binding.availability.initialized(lib.assLibraryInit()) ?: return null
		return NativeAssRenderer(lib, handle, GLYPH_LIMIT, BITMAP_CACHE_MIB)
	}

	public actual fun whyUnavailable(): String? = binding.availability.reason()
}
