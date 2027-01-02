// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

/** The limits of contract/governor.json that this engine reads. */
public data class GovernorOptions(
	val stepUpWindowMs: Int = Defaults.STEP_UP_WINDOW_MS,
	val reducedSizePercent: Int = Defaults.REDUCED_SIZE_PERCENT,
	val minimumSizePercent: Int = Defaults.MINIMUM_SIZE_PERCENT,
	val minSurfacePx: Int = Defaults.MIN_SURFACE_PX,
	val maxFontBytes: Int = Defaults.MAX_FONT_BYTES,
	val maxFrameMaskBytes: Int = Defaults.MAX_FRAME_MASK_BYTES,
	val blockingWindowMs: Int = Defaults.BLOCKING_WINDOW_MS,
	val prefetchLeadMs: Int = Defaults.PREFETCH_LEAD_MS,
	val maxFontWaitMs: Int = Defaults.MAX_FONT_WAIT_MS,
	val scheduleToleranceMs: Int = Defaults.SCHEDULE_TOLERANCE_MS,
)

/** A value set here wins over the same value in [GovernorOptions]. */
public data class FontTimingOptions(
	val blockingWindowMs: Int? = null,
	val prefetchLeadMs: Int? = null,
	val maxFontWaitMs: Int? = null,
)

public data class LibassEngineOptions(
	val governor: GovernorOptions = GovernorOptions(),
	val fontTiming: FontTimingOptions = FontTimingOptions(),
	/** The name a file is stored under, for signed addresses. Left out: the address itself. */
	val cacheKey: ((String) -> String)? = null,
	/** Font addresses loaded with every track. Left out: the built-in face only. */
	val fallbackFonts: List<String> = emptyList(),
)

internal fun LibassEngineOptions.limits(): GovernorOptions =
	governor.copy(
		blockingWindowMs = fontTiming.blockingWindowMs ?: governor.blockingWindowMs,
		prefetchLeadMs = fontTiming.prefetchLeadMs ?: governor.prefetchLeadMs,
		maxFontWaitMs = fontTiming.maxFontWaitMs ?: governor.maxFontWaitMs,
	)
