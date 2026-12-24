// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import kotlinx.cinterop.CPointer
import kotlinx.cinterop.ExperimentalForeignApi
import libass.ASS_Renderer
import libass.ass_set_font_scale
import libass.ass_set_frame_size
import libass.ass_set_margins
import libass.ass_set_selective_style_override_enabled
import libass.ass_set_storage_size
import libass.ass_set_use_margins
import tv.nomercy.player.video.ass.render.RenderGeometry
import tv.nomercy.player.video.subtitles.AssSize

@OptIn(ExperimentalForeignApi::class)
internal class AppleAssGeometry {
	private var width: Int = 0
	private var height: Int = 0

	// Zero until a host or a track says otherwise, and zero means "the frame",
	// which is libass's own default rather than a guess of ours.
	private var storageWidth: Int = 0
	private var storageHeight: Int = 0
	private var hostStorage: Boolean = false
	var fontScale: Double = 1.0
	var picture: AssSize = AssSize(0, 0)

	fun prime(header: String) {
		// Primed from the script, because one title ships tracks authored in
		// different spaces — No Game No Life's alternative track is 1280x720
		// where its full one is 1920x1080 — and a storage size left on the
		// previous track's value lays the new one out in the wrong coordinates.
		if (!hostStorage) {
			val primed: Pair<Int, Int>? =
				RenderGeometry.primeStorageFromScript(
					playRes(header, "PlayResX:"),
					playRes(header, "PlayResY:"),
				)
			storageWidth = primed?.first ?: 0
			storageHeight = primed?.second ?: 0
		}
	}

	fun storageSize(): AssSize? = if (storageWidth > 0 && storageHeight > 0) AssSize(storageWidth, storageHeight) else null

	fun storageSize(
		width: Int,
		height: Int,
	) {
		// A host that knows the decoded size outranks the script, and keeps
		// outranking it: the next track must not quietly take the answer back.
		hostStorage = width > 0 && height > 0
		storageWidth = width.coerceAtLeast(0)
		storageHeight = height.coerceAtLeast(0)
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

	fun frameSize(
		width: Int,
		height: Int,
	) {
		this.width = width.coerceAtLeast(1)
		this.height = height.coerceAtLeast(1)
	}

	fun applySize(target: CPointer<ASS_Renderer>) {
		if (width == 0 || height == 0) return
		val storedWidth: Int = if (storageWidth > 0) storageWidth else width
		val storedHeight: Int = if (storageHeight > 0) storageHeight else height
		ass_set_storage_size(target, storedWidth, storedHeight)
		ass_set_frame_size(target, width, height)
		applyCrop(target)
	}

	// Negative margins tell libass how much of the picture lies outside the frame.
	private fun applyCrop(target: CPointer<ASS_Renderer>) {
		val vertical = RenderGeometry.cropMargin(height, picture.height)
		val horizontal = RenderGeometry.cropMargin(width, picture.width)
		ass_set_margins(target, vertical, vertical, horizontal, horizontal)
		ass_set_use_margins(target, if (vertical < 0 || horizontal < 0) 1 else 0)
	}

	fun applyFontScale(target: CPointer<ASS_Renderer>) {
		ass_set_selective_style_override_enabled(target, OVERRIDE_SELECTIVE_FONT_SCALE)
		ass_set_font_scale(target, fontScale)
	}
}

// ASS_OVERRIDE_BIT_SELECTIVE_FONT_SCALE: ass_set_font_scale on dialogue only.
private const val OVERRIDE_SELECTIVE_FONT_SCALE: Int = 1 shl 1
private const val HEADER_LINES: Int = 200
