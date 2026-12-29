// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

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

	// Set for a track in parts: [bytes] is then its header, and these are its lines.
	private var held: HeldEvents? = null

	// Register only after parsing succeeds, so a failed load cannot be
	// retried by every render or retain a large rejected script.
	fun load(content: ByteArray): Boolean {
		held = null
		val index = StaticAssSpans.index(content)
		pointer = parse(content) ?: return false
		bytes = content
		spans = index
		return true
	}

	// No spans: they index a whole script, and these lines change.
	fun open(header: ByteArray): Boolean {
		held = HeldEvents()
		spans = null
		pointer = parse(header) ?: return false
		bytes = header
		return true
	}

	fun add(events: List<TrackEvent>) {
		val target = active() ?: return
		held?.add(events)
		for (event in events) feed(target, event)
	}

	fun dropBefore(positionMs: Long) {
		val target = active() ?: return
		lib.assPruneEvents(target, positionMs)
		held?.dropBefore(positionMs)
	}

	fun flush() {
		val target = active() ?: return
		lib.assFlushEvents(target)
		held?.clear()
	}

	private fun feed(
		target: Pointer,
		event: TrackEvent,
	) {
		val data = event.data.encodeToByteArray()
		lib.assProcessChunk(target, data, data.size, event.startMs, event.durationMs)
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

	// A new header track with every held line, as it was before the font reset.
	private fun reopen(
		header: ByteArray,
		lines: HeldEvents,
	): Pointer? {
		val target = lib.assNewTrack(library) ?: return null
		lib.assProcessCodecPrivate(target, header, header.size)
		for (event in lines.all) feed(target, event)
		return target
	}

	private fun parse(content: ByteArray): Pointer? =
		runCatching {
			val lines = held
			if (lines == null) {
				lib.assReadMemory(library, content, SizeT(content.size), null)
			} else {
				reopen(content, lines)
			}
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
		held = null
	}
}
