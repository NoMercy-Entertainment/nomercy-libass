// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlin.math.roundToInt
import kotlin.time.TimeSource

private const val FULL = 100

/** Only the raster changes under pressure. Storage geometry and the ASS font scale stay fixed. */
internal class MaskBudget(
	val limit: Int = Defaults.MAX_FRAME_MASK_BYTES,
	private val clock: TimeSource = TimeSource.Monotonic,
	private val limits: GovernorOptions = GovernorOptions(),
) {
	private var token = -1L
	private var percent = FULL
	private var changed = clock.markNow()
	private var full = Size(0, 0)

	var raster: Size? = null
		private set

	fun configure(
		current: Long,
		size: Size,
	) {
		if (current != token) {
			token = current
			percent = FULL
		}
		full = size
		raster = scaled()
	}

	private fun scaled(): Size? {
		if (percent == FULL) return null
		val factor = percent.toDouble() / FULL
		return Size((full.width * factor).roundToInt(), (full.height * factor).roundToInt())
	}

	fun reduce(): Boolean {
		if (percent <= limits.minimumSizePercent) return false
		percent = if (percent == FULL) limits.reducedSizePercent else limits.minimumSizePercent
		changed = clock.markNow()
		raster = scaled()
		return true
	}

	fun recover(allowed: Boolean = true): Size? {
		if (!allowed || percent == FULL) return null
		if (changed.elapsedNow().inWholeMilliseconds < limits.stepUpWindowMs) return null
		percent = if (percent == limits.minimumSizePercent) limits.reducedSizePercent else FULL
		changed = clock.markNow()
		raster = scaled()
		return raster ?: full
	}
}

/** The cropped picture in the pixels of a raster, which can be smaller than the screen. */
internal fun Surface.pictureAt(raster: Size): Size? =
	picture?.let {
		Size(
			(it.width.toDouble() * raster.width / videoRect.width).roundToInt(),
			(it.height.toDouble() * raster.height / videoRect.height).roundToInt(),
		)
	}

internal fun Surface.maskSize(minimumPx: Int): Size? {
	val width = videoRect.width * density
	val height = videoRect.height * density
	if (width <= 0 || height <= 0) return null
	val ratio = minOf(1.0, screen.width / width, screen.height / height)
	val w = (width * ratio).roundToInt()
	val h = (height * ratio).roundToInt()
	return if (minOf(w, h) < minimumPx) null else Size(w, h)
}
