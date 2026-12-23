// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import com.sun.jna.Pointer

/** Read at most one speculative mask without waiting for a track load or real draw. */
internal class NativeMaskReader(
	private val session: NativeAssSession,
) {
	private fun canReadAhead(
		id: Any,
		ms: Long,
	): Boolean =
		!session.parallelMasks &&
			session.acceptsMasks(id) &&
			session.tvSurface &&
			(session.source.spans?.nearBurst(ms) == true || session.pressure.covers(id, ms))

	fun shouldStartAhead(
		id: Any,
		ms: Long,
	): Boolean {
		if (!canReadAhead(id, ms)) return false
		val moving = session.source.spans?.sameStill(ms, ms) == false
		return moving || session.pressure.covers(id, ms)
	}

	fun copyAhead(
		id: Any,
		ms: Long,
		change: IntArray,
		copy: (Long) -> Int,
	): Int {
		if (!session.lock.tryLock()) return -1
		try {
			val target = session.renderer
			val loaded = session.source.pointer
			val ready = target != null && loaded != null
			if (!ready || !canReadAhead(id, ms)) return -1
			session.comparisonAhead = true
			val image = session.lib.assRenderFrame(target, loaded, ms, change)
			return copy(Pointer.nativeValue(image))
		} finally {
			session.lock.unlock()
		}
	}
}
