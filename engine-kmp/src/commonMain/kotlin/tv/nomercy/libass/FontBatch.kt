// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import tv.nomercy.player.video.subtitles.TtfNameParser

/** Per-track state shared by fetches confined to the engine dispatcher. */
internal class FontBatch(
	private val active: () -> Boolean,
	private val report: (RendererError) -> Unit,
	private val attach: (String, ByteArray) -> Unit,
	private val remember: ((String, ByteArray) -> Unit)?,
	private val maxBytes: Int = Defaults.MAX_FONT_BYTES,
) {
	private val seen = FontPayloads()
	private var remaining = maxBytes
	val result = mutableListOf<Pair<String, ByteArray>>()
	val attached = mutableListOf<String>()

	fun checkActive() {
		if (!active()) throw RendererError(Failure.TRACK_SUPERSEDED)
	}

	fun accept(
		url: String,
		bytes: ByteArray,
	): Boolean {
		checkActive()
		val candidate = candidate(bytes) ?: return false
		val name = validate(bytes) ?: return false
		remember?.invoke(url, bytes)
		checkActive()
		candidate.accept()
		remaining -= bytes.size
		attached +=
			url
				.substringBefore('?')
				.substringBefore('#')
				.substringAfterLast('/')
				.lowercase()
		result += name to bytes
		attach(name, bytes)
		return true
	}

	private fun candidate(bytes: ByteArray): FontPayloads.Candidate? {
		if (bytes.size <= maxBytes) return seen.candidate(bytes)
		report(RendererError(Failure.FONT_UNREADABLE))
		return null
	}

	private fun validate(bytes: ByteArray): String? {
		if (bytes.size > remaining) {
			report(RendererError(Failure.ENGINE_OUT_OF_MEMORY))
			return null
		}
		val name = TtfNameParser.extractFontNames(bytes, "").firstOrNull { it.isNotBlank() }
		if (name == null) report(RendererError(Failure.FONT_UNREADABLE))
		return name
	}
}
