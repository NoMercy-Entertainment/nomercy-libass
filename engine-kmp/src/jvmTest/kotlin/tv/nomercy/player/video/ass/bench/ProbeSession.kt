// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass.bench

import com.sun.jna.Pointer
import tv.nomercy.player.video.ass.FONT_PROVIDER_NONE
import tv.nomercy.player.video.ass.LibAss
import tv.nomercy.player.video.ass.SizeT
import java.io.File

/** One isolated native render per probe, including cleanup on failed inputs. */
internal class ProbeSession(
	val lib: LibAss,
	val renderer: Pointer,
	val track: Pointer,
)

internal fun LibAss.withProbe(
	fonts: File,
	script: ByteArray,
	run: (ProbeSession) -> Unit,
) {
	val library = assLibraryInit() ?: error("ass_library_init")
	try {
		for (font in fonts.listFiles()?.sorted().orEmpty()) {
			val data = font.readBytes()
			assAddFont(library, font.name, data, data.size)
		}
		withRenderer(library, script, run)
	} finally {
		assLibraryDone(library)
	}
}

private fun LibAss.withRenderer(
	library: Pointer,
	script: ByteArray,
	run: (ProbeSession) -> Unit,
) {
	val renderer = assRendererInit(library) ?: error("ass_renderer_init")
	try {
		assSetFonts(renderer, null, "sans-serif", FONT_PROVIDER_NONE, null, 1)
		val track = assReadMemory(library, script, SizeT(script.size), null) ?: error("ass_read_memory")
		try {
			run(ProbeSession(this, renderer, track))
		} finally {
			assFreeTrack(track)
		}
	} finally {
		assRendererDone(renderer)
	}
}
