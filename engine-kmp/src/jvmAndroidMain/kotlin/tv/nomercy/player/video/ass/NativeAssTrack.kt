// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import com.sun.jna.Pointer

/** Own the native track and the one UTF-8 array needed when fonts reset. */
internal class NativeAssTrack(
	private val lib: LibAss,
	private val library: Pointer,
) {
	private var bytes: ByteArray? = null
	val present: Boolean get() = bytes != null
	var spans: StaticAssSpans? = null
		private set
	var pointer: Pointer? = null
		private set

	// Register only after parsing succeeds, so a failed load cannot be
	// retried by every render or retain a large rejected script.
	fun load(content: ByteArray): Boolean {
		val index = StaticAssSpans.index(content)
		pointer = parse(content) ?: return false
		bytes = content
		spans = index
		return true
	}

	fun active(): Pointer? {
		pointer?.let { return it }
		val content = bytes ?: return null
		// Font replacement releases the native track but keeps its bytes.
		// A refused or interrupted reparse must forget those bytes too.
		try {
			pointer = parse(content)
		} finally {
			if (pointer == null) forget()
		}
		return pointer
	}

	private fun parse(content: ByteArray): Pointer? =
		runCatching {
			lib.assReadMemory(library, content, SizeT(content.size), null)
		}.getOrElse { failure ->
			// A JNA argument failure rejects this track. VM errors, in
			// particular OOM, must reach the engine's failure handler.
			if (failure is Error) throw failure
			null
		}

	fun dispose() {
		pointer?.let { lib.assFreeTrack(it) }
		pointer = null
	}

	fun forget() {
		dispose()
		bytes = null
		spans = null
	}
}
