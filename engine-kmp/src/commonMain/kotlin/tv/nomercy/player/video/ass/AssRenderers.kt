// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import tv.nomercy.libass.Failure
import tv.nomercy.libass.RendererError
import tv.nomercy.player.video.subtitles.AssFrame
import tv.nomercy.player.video.subtitles.AssRenderer

// Identity distinguishes a skipped call from an empty result returned by libass.
// Existing AssRenderer callers still see an unchanged frame.
internal val busyFrame = AssFrame(images = emptyList(), changed = false)

// The factory returns null on failure. Keep the reason until a successful
// initialisation, including on platforms where libass is statically linked.
internal class NativeAvailability {
	@kotlin.concurrent.Volatile
	var error: RendererError? = null
		private set

	fun unavailable(cause: Throwable) {
		error = RendererError(Failure.NATIVE_UNAVAILABLE, cause)
	}

	fun <T : Any> initialized(handle: T?): T? {
		if (handle == null) {
			unavailable(IllegalStateException("ass_library_init failed"))
		} else {
			error = null
		}
		return handle
	}

	fun reason(): String? =
		error?.let { "${it.failure.code} (${it.failure.id}): ${it.cause?.message ?: "libass could not be loaded"}" }
}

// Whether this platform can draw styled subtitles yet, and why not when it
// cannot.
//
// A missing renderer is a fact about a native library on a platform, not a
// programming error, so it is answered rather than thrown. The shape mirrors
// VlcjVideoBackend.isAvailable/whyUnavailable in core for the same reason: a
// caller that can degrade to plain text needs to ask, and a developer staring at
// blank subtitles needs a sentence rather than a stack trace.
//
// It is expect/actual rather than a runtime lookup so that the gaps are visible
// in the source of each platform instead of hidden behind a table.
public expect object AssRenderers {
	// Null when this platform has no libass binding yet — the reason says which
	// platform and what is missing.
	public fun create(context: AssPlatformContext): AssRenderer?

	public fun whyUnavailable(): String?
}

public fun AssRenderers.isAvailable(): Boolean = whyUnavailable() == null

// Whatever the platform needs in order to load a native library and find its
// fonts. Nothing on the desktop and on Apple; an Android Context on Android.
public expect class AssPlatformContext
