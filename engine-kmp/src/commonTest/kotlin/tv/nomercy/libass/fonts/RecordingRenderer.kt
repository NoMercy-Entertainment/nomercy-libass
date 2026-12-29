// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass.fonts

import tv.nomercy.libass.AssFrame
import tv.nomercy.libass.AssRenderer
import tv.nomercy.libass.AssSize
import tv.nomercy.libass.EventTrackRenderer
import tv.nomercy.libass.TrackEvent

// A renderer that remembers what it was told instead of drawing.
//
// The native calls are the part that needs a device; which families reach them,
// and how many times, is the part that decides whether subtitles come out in
// the right typeface.
internal class RecordingRenderer :
	AssRenderer,
	EventTrackRenderer {
	override fun loadHeader(header: ByteArray) = loadTrack(header.decodeToString())

	override fun addEvents(events: List<TrackEvent>) = Unit

	override fun dropEventsBefore(positionMs: Long) = Unit

	override fun clearEvents() = Unit

	val added: MutableList<String> = mutableListOf()
	var parses = 0
		private set

	override fun addFont(
		name: String,
		data: ByteArray,
	) {
		added += name
	}

	override fun clearFonts() = added.clear()

	override fun loadTrack(assContent: String) {
		if (assContent.isNotEmpty()) parses++
	}

	override fun storageSize(
		width: Int,
		height: Int,
	) = Unit

	override fun storageSize(): AssSize? = null

	override fun frameSize(
		width: Int,
		height: Int,
	) = Unit

	override fun render(timeMillis: Long): AssFrame? = null

	override fun release() = Unit
}

// Not a real font. These tests are about the cache's bookkeeping — content
// addressing, de-duplication, eviction, recovery — and the name parser has
// its own gate against real fonts next door.
internal fun fontCacheBytes(
	seed: Int,
	size: Int = 64,
): ByteArray = ByteArray(size) { (seed + it).toByte() }
