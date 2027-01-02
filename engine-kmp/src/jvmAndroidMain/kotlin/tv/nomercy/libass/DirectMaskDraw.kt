// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import com.sun.jna.Pointer

/** Transfer masks while holding the native lock for their entire lifetime. */
internal class DirectMaskDraw(
	private val session: NativeAssSession,
	private val previews: NativeAssPreview,
) {
	var lastGrouped = false
		private set

	fun draw(
		id: Any,
		ms: Long,
		cache: DirectMaskBudget? = null,
		replaceGroups: ((LongArray) -> Unit)? = null,
		queue: MaskReadAhead? = null,
		repaint: Boolean = false,
		replace: (Long) -> Unit,
	): Boolean {
		return lockedDraw(id, ms, repaint) {
			val sameOwner = prepareOwner(id, queue)
			val same = sameOwner && !repaint
			cache?.observe(ms, same)
			lastGrouped = false
			val monitor = monitorMotion(cache, queue, sameOwner)
			val limit = budget(id, ms, monitor, cache)
			val plan = groups(ms, limit, cache, replaceGroups)
			if (plan == null) session.groups.release()
			if (sameOwner && reuse(ms, same, queue)) return true
			withFrame(limit, replace) { target ->
				if (!drawLayers(plan, ms, replaceGroups)) {
					val expand = drawImage(ms, id.takeIf { monitor }, same, replace)
					applyPressure(target, cache, expand)
				}
				session.lastTime = ms
				session.directOwner = id
			}
		}
	}

	// Consume the native image before a budget change can invalidate it.
	private fun applyPressure(
		target: Pointer,
		cache: DirectMaskBudget?,
		expand: Boolean,
	) {
		if (expand) session.setBudget(target, checkNotNull(cache).peakMiB)
	}

	private fun prepareOwner(
		id: Any,
		queue: MaskReadAhead?,
	): Boolean {
		if (!session.released) session.receiveFonts(direct = true)
		val sameOwner = !session.fontsDirty && id === session.directOwner
		if (!sameOwner) queue?.discardPending()
		return sameOwner
	}

	private inline fun lockedDraw(
		id: Any,
		ms: Long,
		repaint: Boolean,
		draw: () -> Unit,
	): Boolean {
		if (!session.lock.tryLock()) {
			if (previews.keepStill(id, ms, repaint)) return true
			if (!session.lock.tryLock()) {
				session.dropped.incrementAndGet()
				return false
			}
		}
		try {
			draw()
			return true
		} finally {
			session.lock.unlock()
		}
	}

	private fun monitorMotion(
		cache: DirectMaskBudget?,
		queue: MaskReadAhead?,
		sameOwner: Boolean,
	): Boolean =
		sameOwner &&
			cache?.adaptive == true &&
			session.bitmapCacheMegabytes == TV_CACHE_MIB &&
			!session.parallelMasks &&
			queue != null

	private fun budget(
		id: Any,
		ms: Long,
		monitor: Boolean,
		cache: DirectMaskBudget?,
	): Int {
		val base = session.bitmapCacheMegabytes
		return if (session.pressure.keepPeak(id, ms, monitor)) checkNotNull(cache).peakMiB else cache?.limit(base, ms) ?: base
	}

	private fun groups(
		ms: Long,
		limit: Int,
		cache: DirectMaskBudget?,
		replaceGroups: ((LongArray) -> Unit)?,
	): AssDrawingGroups? {
		val enabled = replaceGroups != null && cache?.adaptive == true
		val enoughSpace = limit == GROUP_CACHE_MIB && session.geometry.fullHd
		if (!enabled || !enoughSpace) return null
		return session.groups.plan?.takeIf { it.near(ms) }
	}

	private fun reuse(
		ms: Long,
		same: Boolean,
		queue: MaskReadAhead?,
	): Boolean {
		val spans = session.source.spans ?: return false
		if (same && spans.sameStill(session.lastTime, ms)) return true
		val restored = queue?.restoreStill(spans, ms) == true
		if (restored) {
			// A stored still has no native comparison baseline.
			session.comparisonAhead = false
			session.restoredStill = true
			session.lastTime = ms
		}
		return restored
	}

	private inline fun withFrame(
		limit: Int,
		replace: (Long) -> Unit,
		draw: (Pointer) -> Unit,
	) {
		session.directOwner = null
		session.lastStill = null
		session.imageReader.clear()
		val target = if (session.released) null else session.activeRenderer()
		val loaded = if (target == null) null else session.source.active()
		if (target == null || loaded == null) {
			replace(0L)
			return
		}
		session.setBudget(target, limit)
		draw(target)
	}

	private fun drawLayers(
		plan: AssDrawingGroups?,
		ms: Long,
		replaceGroups: ((LongArray) -> Unit)?,
	): Boolean {
		if (plan == null || !plan.contains(ms)) return false
		val heads = session.groups.draw(plan, ms) ?: return false
		checkNotNull(replaceGroups)(heads)
		lastGrouped = true
		// The single renderer still compares with the image before this interval.
		session.comparisonAhead = true
		return true
	}

	private fun drawImage(
		ms: Long,
		monitor: Any?,
		same: Boolean,
		replace: (Long) -> Unit,
	): Boolean {
		val target = checkNotNull(session.renderer)
		val loaded = checkNotNull(session.source.pointer)
		val changed = IntArray(1)
		val start = if (monitor != null) session.nanoTime() else 0L
		val head = session.lib.assRenderFrame(target, loaded, ms, changed)
		val elapsed = if (monitor != null) session.nanoTime() - start else 0L
		val expand = session.pressure.observe(monitor, ms, elapsed, changed[0] != 0)
		val ahead = session.comparisonAhead || session.restoredStill
		val force = !same || ahead
		// A draw that stays off screen must not leave its cut for the next picture.
		if (force || changed[0] != 0) replace(Pointer.nativeValue(head)) else session.scripts.takePiecesLeftOut()
		session.restoredStill = false
		session.comparisonAhead = false
		return expand
	}

	private companion object {
		const val GROUP_CACHE_MIB = 15
	}
}
