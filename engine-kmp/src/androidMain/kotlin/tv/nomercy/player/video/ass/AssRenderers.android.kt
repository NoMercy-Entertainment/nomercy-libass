// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import android.app.ActivityManager
import android.content.Context
import tv.nomercy.player.video.ass.render.MemoryTier
import tv.nomercy.player.video.subtitles.AssRenderer

public actual class AssPlatformContext(
	public val android: Context,
)

// Android and desktop use the same JNA binding and packaged native dependencies.
public actual object AssRenderers {
	private val binding by lazy { AssBinding("ass") }

	public actual fun create(context: AssPlatformContext): AssRenderer? {
		val lib: LibAss = binding.library ?: return null
		val library = binding.availability.initialized(lib.assLibraryInit()) ?: return null

		val tier: MemoryTier = tierFor(context.android)

		return NativeAssRenderer(lib, library, tier.glyphCacheMax, tier.libassCacheMegabytes)
	}

	public actual fun whyUnavailable(): String? = binding.availability.reason()

	// The heap the system granted this process, which is the only honest input
	// to the budget. A television box and a flagship phone run the same build
	// and cannot afford the same subtitle cache.
	private fun tierFor(context: Context): MemoryTier {
		val manager: ActivityManager? =
			context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager

		return MemoryTier.forHeapMegabytes(manager?.memoryClass ?: 0)
	}
}
