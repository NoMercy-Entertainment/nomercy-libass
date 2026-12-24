// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import com.sun.jna.Pointer
import tv.nomercy.player.video.ass.render.RenderGeometry
import tv.nomercy.player.video.subtitles.AssSize

internal class NativeAssGeometry(
	private val lib: LibAss,
) {
	var width = 0
		private set
	var height = 0
		private set
	val fullHd: Boolean get() = width == FULL_HD_WIDTH && height == FULL_HD_HEIGHT

	// Zero until a host or a track says otherwise, and zero means "the frame",
	// which is libass's own default rather than a guess of ours.
	private var storageWidth: Int = 0
	private var storageHeight: Int = 0
	private var hostStorage: Boolean = false
	private var fontScale: Double = 1.0
	var picture: AssSize = AssSize(0, 0)

	fun prime(header: String) {
		if (hostStorage) return
		val primed =
			RenderGeometry.primeStorageFromScript(
				playRes(header, "PlayResX:"),
				playRes(header, "PlayResY:"),
			)
		storageWidth = primed?.first ?: 0
		storageHeight = primed?.second ?: 0
	}

	fun storage(): AssSize? = if (hasStorage()) AssSize(storageWidth, storageHeight) else null

	private fun hasStorage(): Boolean = storageWidth > 0 && storageHeight > 0

	fun storage(
		width: Int,
		height: Int,
	) {
		hostStorage = width > 0 && height > 0
		storageWidth = width.coerceAtLeast(0)
		storageHeight = height.coerceAtLeast(0)
	}

	fun scale(value: Double) {
		fontScale = value
	}

	fun frame(
		width: Int,
		height: Int,
	) {
		this.width = width.coerceAtLeast(1)
		this.height = height.coerceAtLeast(1)
	}

	// The header only. The full parse walks thirteen thousand events on a track
	// like this one, and this runs on the thread that is about to draw a frame.
	private fun playRes(
		header: String,
		key: String,
	): Int =
		header
			.lineSequence()
			.take(HEADER_LINES)
			.firstOrNull { it.trimStart().startsWith(key, ignoreCase = true) }
			?.substringAfter(':')
			?.trim()
			?.toIntOrNull() ?: 0

	fun applySize(target: Pointer) {
		if (width == 0 || height == 0) return
		val storedWidth: Int = if (storageWidth > 0) storageWidth else width
		val storedHeight: Int = if (storageHeight > 0) storageHeight else height
		lib.assSetStorageSize(target, storedWidth, storedHeight)
		lib.assSetFrameSize(target, width, height)
		applyCrop(target)
	}

	// Negative margins tell libass how much of the picture lies outside the frame.
	private fun applyCrop(target: Pointer) {
		val vertical = RenderGeometry.cropMargin(height, picture.height)
		val horizontal = RenderGeometry.cropMargin(width, picture.width)
		lib.assSetMargins(target, top = vertical, left = horizontal)
		lib.assSetUseMargins(target, if (vertical < 0 || horizontal < 0) 1 else 0)
	}

	fun applyFontScale(target: Pointer) {
		lib.assSetSelectiveStyleOverrideEnabled(target, OVERRIDE_SELECTIVE_FONT_SCALE)
		lib.assSetFontScale(target, fontScale)
	}

	private companion object {
		const val HEADER_LINES = 200
		const val FULL_HD_WIDTH = 1920
		const val FULL_HD_HEIGHT = 1080
	}
}
