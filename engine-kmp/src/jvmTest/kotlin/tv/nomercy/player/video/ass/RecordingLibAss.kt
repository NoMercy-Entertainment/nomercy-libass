// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import com.sun.jna.Pointer
import kotlin.test.assertNotNull

internal class RecordingLibAss(
	private val lib: LibAss,
) : LibAss by lib {
	val history = mutableListOf<String>()
	val fonts = mutableListOf<String>()
	var captureOnly = false
	var beforeRender: ((Long, Boolean) -> Unit)? = null

	override fun assRenderFrame(
		renderer: Pointer,
		track: Pointer,
		now: Long,
		detectChange: IntArray?,
	): Pointer? {
		beforeRender?.invoke(now, detectChange == null)
		return lib.assRenderFrame(renderer, track, now, detectChange)
	}

	override fun assAddFont(
		library: Pointer,
		name: String,
		data: ByteArray,
		dataSize: Int,
	) {
		fonts.add(name)
		if (!captureOnly) lib.assAddFont(library, name, data, dataSize)
	}

	override fun assReadMemory(
		library: Pointer,
		buf: ByteArray,
		bufSize: SizeT,
		codepage: String?,
	): Pointer? {
		history += PARSE_TRACK
		return lib.assReadMemory(library, buf, bufSize, codepage)
	}

	override fun assRendererInit(library: Pointer): Pointer? {
		history += "init"
		return lib.assRendererInit(library)
	}

	override fun assRendererDone(renderer: Pointer) {
		history += "stop"
		lib.assRendererDone(renderer)
	}

	override fun assFreeTrack(track: Pointer) {
		history += "free"
		lib.assFreeTrack(track)
	}

	override fun assClearFonts(library: Pointer) {
		history += "clear"
		lib.assClearFonts(library)
	}
}

internal fun RecordingLibAss.createRenderer() = NativeAssRenderer(this, assertNotNull(assLibraryInit()), 1000, 8)

internal fun recordingBinding(): RecordingLibAss? {
	if (!LibassRequirement.isRequired() && AssRenderers.whyUnavailable() != null) return null
	return RecordingLibAss(LibAss.load("nomercy_ass"))
}

internal fun testFaceBytes(name: String): ByteArray =
	assertNotNull(RecordingLibAss::class.java.getResourceAsStream("TestFace$name.ttf")).use { it.readBytes() }

internal const val SERIF_FAMILY = "DejaVu Serif"
internal const val SANS_FAMILY = "DejaVu Sans"
internal const val SERIF_FACE = "Serif"
internal const val SANS_FACE = "Sans"
internal const val PARSE_TRACK = "parse"
