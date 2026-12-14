// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import tv.nomercy.player.video.subtitles.AssRenderer
import com.sun.jna.Native
public actual class AssPlatformContext

public actual object AssRenderers {
    private val binding: Result<LibAss> by lazy {
        runCatching { Native.load("nomercy_ass", LibAss::class.java) }
    }
    private var failure: String? = null

    public actual fun create(context: AssPlatformContext): AssRenderer? {
        val lib = binding.getOrNull() ?: return null
        val handle = lib.ass_library_init() ?: run {
            failure = "ass_library_init failed"
            return null
        }
        failure = null
        return NativeAssRenderer(lib, handle, 6000, 32)
    }

    public actual fun whyUnavailable(): String? = binding.exceptionOrNull()?.message ?: failure
}
